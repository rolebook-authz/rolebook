import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	accessPageIds,
	ACTOR_ASSIGNMENTS,
	createStrictSharing,
	FIXED_IDS,
	observePages,
	type PageHooks,
	PROTOTYPE_ACTOR as actor,
	PROTOTYPE_OWNER as owner,
	PROTOTYPE_TENANT as tenantId,
	WORLD_A_ALLOWED,
	WORLD_A_EXTRA,
	WORLD_B_ALLOWED,
	WORLD_B_EXTRA,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import { getPostgresAdapterAuthority } from "../src/adapter.js";
import {
	createPgExecutor,
	createPostgresLocalIdentityProjection,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type PgPoolConnection,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { readQueryAccessBatchInTransaction } from "../src/reads.js";
import { postgresTestUrl } from "./postgres-gate.js";

// Preserve the two worlds' ordering, with letters in every UUID so uppercase always differs.
function uuid(label: string) {
	return `abcdef01-2345-4678-9abc-${label.slice(1).padStart(12, "0")}`;
}

const first = uuid("r100");
const second = uuid("r101");
const foreign = uuid("r999");
const methods = ["listAccess", "listAccessible"] as const;
type Method = (typeof methods)[number];
type Row = Record<string, unknown>;

// Change only the selected result, below createPgExecutor and on every retry. PostgreSQL
// still runs the entire read on the checked-out SERIALIZABLE READ ONLY connection.
function intercept(pool: Pool, change: (rows: Row[]) => void) {
	return createPgExecutor({
		async connect(): Promise<PgPoolConnection> {
			const client = await pool.connect();
			return {
				on: client.on.bind(client),
				removeListener: client.removeListener.bind(client),
				release: (error) => client.release(error),
				async query(sql, values) {
					const result = await client.query<Row>(sql, values);
					if (result.rows.length > 0) {
						change(result.rows);
						result.rowCount = result.rows.length;
					}
					return result;
				},
			};
		},
	});
}

const server = postgresTestUrl ? describe : describe.skip;

server("PostgreSQL strict page evidence with text tenants and UUID projects", () => {
	const schema = `uuid_page_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	const executor = createPgExecutor(pool);
	const resource: PostgresResourceDescriptor = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		tenantSqlType: "text",
		idColumn: "id",
		resourceSqlType: "uuid",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row) =>
			trustedResource(
				{ type: "project", id: String(row.mapped_id) },
				[{ type: "workspace", id: String(row.workspace_id) }],
				{ public: row.visible === true },
			),
	};
	const projection = createPostgresLocalIdentityProjection({
		table: [schema, "identity_projection"],
	});
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal(input) {
			return (await projection.identity.resolvePrincipalInTransaction({ executor, ...input }))
				.principal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const listingCursorKey = generateListingCursorKey();

	beforeAll(async () => {
		await pool.query(`CREATE SCHEMA ${schema}`);
		// The separate mapping column lets a driver return a wrong snapshot ref with an intact key.
		await pool.query(`CREATE TABLE project (
  workspace_id text NOT NULL, id uuid NOT NULL, version text NOT NULL, visible boolean NOT NULL,
  mapped_id uuid GENERATED ALWAYS AS (id) STORED, PRIMARY KEY (workspace_id, id))`);
		for (const migration of createResourceSharingMigrations(resource))
			await pool.query(migration.sql);
		await pool.query(`CREATE TABLE identity_projection (
  tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL,
  groups jsonb NOT NULL, attributes jsonb NOT NULL, expires_at timestamptz,
  PRIMARY KEY (tenant_id, subject_type, id))`);
	}, 60_000);

	beforeEach(async () => {
		await pool.query("DELETE FROM project");
		await pool.query("DELETE FROM identity_projection");
		await pool.query(
			`INSERT INTO identity_projection VALUES ($1, $2, $3, true, 1, $4, '[]', '{}', NULL)`,
			[tenantId, actor.type, actor.id, JSON.stringify(ACTOR_ASSIGNMENTS)],
		);
	});

	afterAll(async () => {
		try {
			await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool.end();
		}
	}, 60_000);

	function listing(hooks: PageHooks = {}, sql = executor) {
		const adapter = createPostgresSharingAdapter({
			executor: sql,
			resource,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			pageIdentity: { source: identity, resolver: projection.identity },
		});
		const observed = observePages(adapter, hooks);
		const tenant = createStrictSharing({ adapter: observed, identity, listingCursorKey }).forTenant(
			{ tenantId, actor },
		);
		return {
			adapter,
			observed: observed.observed,
			read: (method: Method) =>
				method === "listAccess"
					? tenant.listAccess({ type: "project", limit: 3 })
					: tenant.listAccessible({ type: "project", action: "read", limit: 3 }),
		};
	}

	async function refused(page: Promise<unknown>, reason: AccessListingUnavailableError["reason"]) {
		const outcome = await page.catch((error: unknown) => error);
		expect(outcome).toBeInstanceOf(AccessListingUnavailableError);
		expect(outcome).toMatchObject({ reason });
	}

	async function refuseCorruption(expected: string[], corrupt: (rows: Row[]) => boolean) {
		let enabled = false;
		let injected = false;
		const sql = intercept(pool, (rows) => {
			if (enabled && corrupt(rows)) injected = true;
		});
		const { read } = listing({}, sql);
		for (const method of methods) {
			enabled = false;
			expect(accessPageIds(await read(method))).toEqual(expected);
			enabled = true;
			injected = false;
			await refused(read(method), "snapshot_unavailable");
			expect(injected).toBe(true);
		}
	}

	async function seed(
		ids: string[],
		visible = ids,
		sql: ParameterizedSqlExecutor = executor,
		version = "1",
	) {
		await sql.query(
			`WITH projects AS (
  INSERT INTO project (workspace_id, id, version, visible)
  SELECT $1, id, $2, id = ANY($3::uuid[]) FROM unnest($4::uuid[]) AS u(id)
  RETURNING workspace_id, id
)
INSERT INTO project_rolebook_owner
  (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id)
SELECT workspace_id, id, $5, $6, clock_timestamp(), $5, $6 FROM projects`,
			[tenantId, version, visible, ids, owner.type, owner.id],
		);
	}

	async function member(id: string, role: string, expirySql = "NULL", sql = executor) {
		await sql.query(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, $5, clock_timestamp(), $6, $7, ${expirySql})`,
			[tenantId, id, actor.type, actor.id, role, owner.type, owner.id],
		);
	}

	for (const method of methods) {
		test(`${method} keeps the original world across a committed mid-page swap`, async () => {
			await seed([...FIXED_IDS, WORLD_B_EXTRA].map(uuid), WORLD_B_ALLOWED.map(uuid));
			const batches: (readonly string[])[] = [];
			const { read, observed } = listing({
				async afterCandidateBatch({ batch, candidateIds }) {
					batches.push(candidateIds);
					if (batch !== 1) return;
					await executor.transaction({ isolationLevel: "serializable" }, async (writer) => {
						const added = [uuid(WORLD_A_EXTRA)];
						await seed(added, added, writer);
						await writer.query("DELETE FROM project WHERE workspace_id = $1 AND id = $2", [
							tenantId,
							uuid(WORLD_B_EXTRA),
						]);
					});
				},
			});
			const page = await read(method);
			expect(observed.pages).toBe(1);
			expect(batches[0]).not.toContain(uuid(WORLD_B_EXTRA));
			expect(batches[1]).toContain(uuid(WORLD_B_EXTRA));
			expect(accessPageIds(page)).toEqual(WORLD_B_ALLOWED.map(uuid));
			expect(page.exhausted).toBe(true);
			expect(accessPageIds(await listing().read(method))).toEqual(WORLD_A_ALLOWED.map(uuid));
		}, 60_000);

		test(`${method} hydrates the original project after delete and re-create at the same UUID`, async () => {
			await seed([first]);
			const { read, observed } = listing({
				async afterCandidateBatch() {
					await executor.transaction({ isolationLevel: "serializable" }, async (writer) => {
						await writer.query("DELETE FROM project WHERE workspace_id = $1 AND id = $2", [
							tenantId,
							first,
						]);
						await seed([first], [], writer, "2");
					});
				},
			});
			expect(accessPageIds(await read(method))).toEqual([first]);
			expect(observed.pages).toBe(1);
			const fresh = listing();
			expect(await fresh.read(method)).toEqual({ resources: [], exhausted: true });
			expect(fresh.observed.examined).toEqual([first]);
		}, 60_000);
	}

	test("ineligibility committed during a page applies to the next read, as does an absent identity", async () => {
		await seed([first]);
		const { read, observed } = listing({
			async afterCandidateBatch() {
				await pool.query(
					"UPDATE identity_projection SET eligible = false, revision = 2 WHERE tenant_id = $1 AND id = $2",
					[tenantId, actor.id],
				);
			},
		});
		expect(accessPageIds(await read("listAccess"))).toEqual([first]);
		expect(observed.pages).toBe(1);
		const fresh = listing();
		for (const method of methods)
			expect(await fresh.read(method)).toEqual({ resources: [], exhausted: true });
		await pool.query("DELETE FROM identity_projection WHERE tenant_id = $1 AND id = $2", [
			tenantId,
			actor.id,
		]);
		for (const method of methods)
			expect(await fresh.read(method)).toEqual({ resources: [], exhausted: true });
	}, 60_000);

	test("malformed identity evidence refuses both listings", async () => {
		await seed([first]);
		await pool.query(
			"UPDATE identity_projection SET groups = '{}', revision = 2 WHERE tenant_id = $1 AND id = $2",
			[tenantId, actor.id],
		);
		const { read } = listing();
		for (const method of methods) await refused(read(method), "identity_evidence_missing");
	}, 60_000);

	test("an unmanaged hint is omitted but a membership without an owner invalidates the whole page", async () => {
		await seed([first], []);
		await pool.query(
			"INSERT INTO project (workspace_id, id, version, visible) VALUES ($1, $2, '1', false)",
			[tenantId, second],
		);
		const hints = [first, second].map((id) => ({
			subject: actor,
			role: "project_viewer",
			scope: { resource: { type: "project", id }, appliesTo: "self" },
		}));
		await pool.query(
			"UPDATE identity_projection SET assignments = $1, revision = 2 WHERE tenant_id = $2 AND id = $3",
			[JSON.stringify(hints), tenantId, actor.id],
		);
		const { read, observed } = listing();
		for (const method of methods) {
			expect(accessPageIds(await read(method))).toEqual([first]);
			expect(observed.examined).toEqual([first]);
		}
		await member(second, "viewer");
		for (const method of methods) await refused(read(method), "snapshot_unavailable");
	}, 60_000);

	test("only live memberships grant private access or deny public access", async () => {
		const third = uuid("r102");
		const fourth = uuid("r103");
		await seed([first, second, third, fourth], [third, fourth]);
		const expired = "clock_timestamp() - interval '1 second'";
		const live = "clock_timestamp() + interval '1 minute'";
		await member(first, "editor", expired);
		await member(second, "editor", live);
		await member(third, "blocked", expired);
		await member(fourth, "blocked", live);
		const { read } = listing();
		for (const method of methods) {
			const page = await read(method);
			expect(accessPageIds(page)).toEqual([second, third]);
			expect(page.exhausted).toBe(true);
		}
	}, 60_000);

	for (const role of ["editor", "blocked"] as const) {
		test(`${role} expiry between hydration and the seal forces a fresh decision`, async () => {
			await seed([first, second], role === "blocked" ? [first, second] : [second]);
			await member(
				first,
				role,
				"date_trunc('milliseconds', clock_timestamp()) + interval '700001 microseconds'",
			);
			let waited = false;
			const { read, observed } = listing({
				async afterHydrateBatch() {
					if (waited) return;
					const wait = await pool.query(
						"SELECT pg_sleep_until(expires_at + interval '1 millisecond') FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2",
						[tenantId, first],
					);
					waited = wait.rowCount === 1;
				},
			});
			const page = await read(role === "blocked" ? "listAccess" : "listAccessible");
			expect(waited).toBe(true);
			expect(observed.pages).toBe(2);
			const crossing = await pool.query(
				`SELECT $3::timestamptz < expires_at AND expires_at <= $4::timestamptz AS crossed
FROM project_rolebook_member WHERE tenant_id = $1 AND resource_id = $2`,
				[tenantId, first, ...observed.evaluatedAt],
			);
			expect(crossing.rows).toEqual([{ crossed: true }]);
			expect(accessPageIds(page)).toEqual(role === "blocked" ? [first, second] : [second]);
			expect(page.exhausted).toBe(true);
		}, 60_000);

		test(`${role} hydration distinguishes equality from one microsecond after evaluatedAt`, async () => {
			await seed([first, second]);
			const context = getPostgresAdapterAuthority(listing().adapter);
			await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
				const at = "date_trunc('milliseconds', transaction_timestamp())";
				await member(first, role, at, tx);
				await member(second, role, `${at} + interval '1 microsecond'`, tx);
				const clock = await tx.query<{ at: Date }>(`SELECT ${at} AS at`);
				const evaluatedAt = clock.rows[0]?.at;
				if (!evaluatedAt) throw new Error("Missing database clock");
				const states = await readQueryAccessBatchInTransaction(context, tx, {
					tenantId,
					resourceIds: [first, second],
					principals: [actor],
					evaluatedAt: evaluatedAt.toISOString(),
				});
				expect(states.map((state) => state.memberships.map((item) => item.role))).toEqual([
					[],
					[role],
				]);
				expect(states[1]?.memberships[0]?.expiresAt).toBeUndefined();
			});
		}, 60_000);
	}

	for (const position of ["candidate", "lookahead"] as const) {
		for (const [kind, bad] of [
			["uppercase", (id: string) => id.toUpperCase()],
			["malformed", (id: string) => `${id.slice(0, -1)}x`],
			["non-string", (id: string) => [id]],
		] as const) {
			test(`rejects ${kind} UUID data in the ${position} before hydration`, async () => {
				// The first batch offers 20 IDs and reads one extra to determine exhaustion.
				const ids = [...FIXED_IDS, WORLD_B_EXTRA].map(uuid);
				await seed(ids);
				const index = position === "candidate" ? 1 : 20;
				let hydrated = false;
				await refuseCorruption(ids.slice(0, 3), (rows) => {
					if (rows[0]?.mapped_id !== undefined) hydrated = true;
					const row = rows[index];
					if (
						rows.length === 21 &&
						row &&
						typeof row.resource_id === "string" &&
						Object.keys(row).length === 1
					) {
						row.resource_id = bad(row.resource_id);
						return true;
					}
					return false;
				});
				expect(hydrated).toBe(false);
			}, 60_000);
		}
	}

	for (const table of ["project", "owner", "member"] as const) {
		const key = table === "project" ? "id" : "resource_id";
		const tenant = table === "project" ? "workspace_id" : "tenant_id";
		const marker =
			table === "project" ? "mapped_id" : table === "owner" ? "incarnation_id" : "role";
		const faults: Record<string, (rows: Row[], row: Row) => void> = {
			duplicate: (rows, row) => {
				rows.push({ ...row });
			},
			"foreign tenant": (_rows, row) => {
				row[tenant] = "tenant_b";
			},
			"unrequested UUID": (rows, row) => {
				rows.push({ ...row, [key]: foreign });
			},
		};
		if (table !== "member") {
			faults.missing = (rows, row) => {
				rows.splice(rows.indexOf(row), 1);
			};
		}
		if (table === "project")
			faults.mismapped = (_rows, row) => {
				row.mapped_id = first;
			};
		for (const [name, corrupt] of Object.entries(faults)) {
			test(`${table} hydration with ${name} evidence refuses the entire page`, async () => {
				await seed([first, second]);
				if (table === "member") await member(second, "editor");
				await refuseCorruption([first, second], (rows) => {
					const target = rows.find((row) => row[key] === second && Object.hasOwn(row, marker));
					if (!target) return false;
					corrupt(rows, target);
					return true;
				});
			}, 60_000);
		}
	}
});
