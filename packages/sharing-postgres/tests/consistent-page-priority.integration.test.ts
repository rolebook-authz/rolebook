import { afterAll, describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { generateListingCursorKey, type TenantIdentityAdapter } from "@rolebook/sharing";
import { Pool } from "pg";
import {
	createStrictSharing,
	PROTOTYPE_ACTOR,
	PROTOTYPE_OWNER,
	PROTOTYPE_TENANT,
} from "../../sharing-testkit/prototypes/access-page-consistency/harness.js";
import {
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type PostgresResourceDescriptor,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

/*
 * ROLEBOOK-33 PostgreSQL strict pages on a real PostgreSQL 18 server: expiry is judged by the
 * database clock only (an adapter `clock` never applies), and a failure of the page's own
 * database work — acquiring a connection, a statement — is the typed `snapshot_unavailable`,
 * never a raw driver error.
 */

const KEY = generateListingCursorKey();
const pools: Pool[] = [];
const schemas: string[] = [];
afterAll(async () => {
	try {
		if (schemas.length > 0 && pools[0])
			await pools[0].query(`DROP SCHEMA IF EXISTS ${schemas.join(", ")} CASCADE`);
	} finally {
		await Promise.all(pools.splice(0).map((pool) => pool.end()));
	}
}, 120_000);

/** Bracketed evidence for an identity that never changes during these tests. */
const identity: TenantIdentityAdapter = {
	async resolvePrincipal(input) {
		return {
			eligible: true,
			subject: input.subject,
			tenantScope: { type: "workspace", id: input.tenantId },
			assignments: [],
		};
	},
	async resolvePagePrincipal(input) {
		return {
			principal: {
				eligible: true,
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			},
			expiryDependencies: [],
			epoch: "fixed-test-identity",
			revision: "1",
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

function descriptor(schema: string): PostgresResourceDescriptor {
	return {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource(
				{ type: "project", id: String(row.id) },
				[{ type: "workspace", id: String(row.workspace_id) }],
				{},
			),
	};
}

async function prepare(clock?: { now(): Date }) {
	const schema = `rb33p_${crypto.randomUUID().replaceAll("-", "")}`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 4,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${schema}`,
	});
	pools.push(pool);
	schemas.push(schema);
	const executor = createPgExecutor(pool);
	await executor.query(`CREATE SCHEMA ${schema}`);
	const resource = descriptor(schema);
	await executor.query(
		`CREATE TABLE "${schema}".project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))`,
	);
	for (const migration of createResourceSharingMigrations(resource))
		await pool.query(migration.sql);
	const adapter = createPostgresSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
		// Every subject is eligible at all times: complete evidence with no time dependency.
		readEligibleSubjects: async () => ({ eligible: true, expiryDependencies: [] }),
		...(clock === undefined ? {} : { clock }),
	});
	async function seed(id: string, expiresAt: Date | null): Promise<void> {
		await executor.query(
			`INSERT INTO "${schema}".project (workspace_id, id, version) VALUES ($1, $2, '1')`,
			[PROTOTYPE_TENANT, id],
		);
		const initialized = await adapter.initializeResource({
			tenantId: PROTOTYPE_TENANT,
			resourceId: id,
			owner: PROTOTYPE_OWNER,
			actor: PROTOTYPE_OWNER,
			occurredAt: new Date(),
		});
		if (initialized !== "applied") throw new Error(`seed failed: ${initialized}`);
		await executor.query(
			`INSERT INTO project_rolebook_member
  (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
VALUES ($1, $2, $3, $4, 'viewer', now(), $5, $6, $7)`,
			[
				PROTOTYPE_TENANT,
				id,
				PROTOTYPE_ACTOR.type,
				PROTOTYPE_ACTOR.id,
				PROTOTYPE_OWNER.type,
				PROTOTYPE_OWNER.id,
				expiresAt,
			],
		);
	}
	const tenant = createStrictSharing({ adapter, identity, listingCursorKey: KEY }).forTenant({
		tenantId: PROTOTYPE_TENANT,
		actor: PROTOTYPE_ACTOR,
	});
	return { seed, tenant, executor, schema, pool };
}

const ids = (page: {
	readonly resources: readonly { readonly resource: { readonly id: string } }[];
}) => page.resources.map((entry) => entry.resource.id);

const server = postgresTestUrl ? describe : describe.skip;

server("PostgreSQL strict pages: database clock and typed backend failures", () => {
	test("the server is PostgreSQL 18", async () => {
		const { executor } = await prepare();
		const version = await executor.query("SHOW server_version_num");
		expect(String(version.rows[0]?.server_version_num)).toStartWith("18");
	});

	test("an adapter clock never decides a strict page: the database clock does", async () => {
		const hour = 3_600_000;
		for (const clock of [
			{ now: () => new Date(Date.now() + 24 * hour) },
			{ now: () => new Date("2000-01-01T00:00:00.000Z") },
		]) {
			const { seed, tenant } = await prepare(clock);
			await seed("p_live", new Date(Date.now() + hour));
			await seed("p_expired", new Date(Date.now() - hour));
			expect(ids(await tenant.listAccess({ type: "project", limit: 10 }))).toEqual(["p_live"]);
			expect(
				ids(await tenant.listAccessible({ type: "project", action: "read", limit: 10 })),
			).toEqual(["p_live"]);
		}
	}, 60_000);

	test("a refused connection is snapshot_unavailable, never a raw driver error", async () => {
		const pool = new Pool({
			host: "127.0.0.1",
			port: 1,
			user: "nobody",
			database: "nothing",
			connectionTimeoutMillis: 1_000,
		});
		pools.push(pool);
		const adapter = createPostgresSharingAdapter({
			executor: createPgExecutor(pool),
			resource: descriptor("absent"),
			lockEligibleSubjects: async () => true,
			readEligibleSubjects: async () => ({ eligible: true, expiryDependencies: [] }),
		});
		const tenant = createStrictSharing({ adapter, identity, listingCursorKey: KEY }).forTenant({
			tenantId: PROTOTYPE_TENANT,
			actor: PROTOTYPE_ACTOR,
		});
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "snapshot_unavailable",
			});
	}, 60_000);

	test("a failing statement inside the page is snapshot_unavailable", async () => {
		const { seed, tenant, executor, schema, pool } = await prepare();
		await seed("p_live", null);
		// Every statement the adapter's own connections send, with its server outcome (SQLSTATE).
		const trace: { text: string; code?: string }[] = [];
		pool.on("acquire", (client) => {
			const traced = client as unknown as {
				rbTraced?: true;
				query: (...args: unknown[]) => Promise<unknown>;
			};
			if (traced.rbTraced) return;
			traced.rbTraced = true;
			const query = traced.query.bind(client);
			traced.query = async (...args: unknown[]) => {
				const entry: { text: string; code?: string } = {
					text: typeof args[0] === "string" ? args[0] : "",
				};
				trace.push(entry);
				try {
					return await query(...args);
				} catch (error) {
					entry.code = String((error as { code?: unknown }).code);
					throw error;
				}
			};
		});
		expect(ids(await tenant.listAccess({ type: "project", limit: 10 }))).toEqual(["p_live"]);
		expect(trace.filter((entry) => entry.code !== undefined)).toEqual([]);
		// The application relation and the profile binding stay healthy (C0 admits the page: a broken
		// binding would be HIERARCHY_UNAVAILABLE first). Only reading the page's membership relation
		// is refused, by the server, so the failure is a statement inside the admitted page.
		await executor.query(`REVOKE SELECT ON "${schema}".project_rolebook_member FROM CURRENT_USER`);
		trace.splice(0);
		await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "snapshot_unavailable",
		});
		// Trace of every attempt: the read-only page snapshot opened, its admission prefix (profile
		// binding, codec header, tenant routing) all succeeded, then the page's own candidate read of
		// the membership relation was refused by the server (insufficient_privilege) and the page
		// rolled back. No other statement failed.
		const failed = trace.flatMap((entry, index) => (entry.code === undefined ? [] : [index]));
		expect(failed.length).toBeGreaterThanOrEqual(1);
		for (const at of failed) {
			expect(trace[at]).toMatchObject({ code: "42501" });
			expect(trace[at]?.text).toContain('"project_rolebook_member"');
			const page = trace.findLastIndex(
				(entry, index) =>
					index < at && entry.text === "BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY",
			);
			expect(page).toBeGreaterThanOrEqual(0);
			const admission = trace.slice(page, at).map((entry) => entry.text);
			for (const marker of [
				"AS registered",
				"rolebook_control_tenant_key_codec",
				"rolebook_control_hierarchy_admission",
			])
				expect(admission.some((text) => text.includes(marker))).toBe(true);
			expect(trace[at + 1]?.text).toBe("ROLLBACK");
		}
	}, 60_000);
});
