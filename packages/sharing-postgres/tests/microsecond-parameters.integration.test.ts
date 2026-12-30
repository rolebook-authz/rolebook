import { afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import type { AdapterMutation } from "@rolebook/sharing";
import { Pool } from "pg";
import postgres from "postgres";
import { refusesInvalidMutationDates } from "../../sharing-testkit/runner/mutation-dates.js";
import {
	asSerializablePostgresTransaction,
	createPgExecutor,
	createPolicyStoreMigrations,
	createPostgresLocalIdentityAdapter,
	createPostgresLocalIdentityProjection,
	createPostgresPolicyStore,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	InvalidPostgresAuditCursorError,
	PolicyStoreRowError,
	type ParameterizedSqlExecutor,
	type PostgresSharingAdapter,
	type PostgresTransactionOptions,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPostgresJsExecutor } from "../src/postgres-js.js";
import { postgresTestUrl } from "./postgres-gate.js";

/*
 * Instants the adapter reads as text and sends back must keep the microseconds a JavaScript `Date`
 * cannot hold, whichever driver binds them. postgres.js serializes a parameter by the type
 * PostgreSQL reports for it, and sends every `timestamptz` one through a `Date`; `pg` and PGlite
 * pass text unchanged. The same cases run through each, and through PGlite with the installed
 * postgres.js serializers in front, so a local run without a server catches the difference too.
 */

const TEXT = 25;
const TIMESTAMPTZ = 1184;

/** The installed driver's own serializers by type OID. The pool is never queried, so never connects. */
const { serializers } = postgres({ max: 1 }).options;

const owner = Object.freeze({ type: "user", id: "owner" });
const initializedAt = new Date("2026-01-01T00:00:00.000Z");

interface Statement {
	readonly sql: string;
	readonly values: readonly SqlValue[];
}

interface Fixture {
	readonly adapter: PostgresSharingAdapter;
	readonly executor: ParameterizedSqlExecutor;
	/** Every statement the executor ran, in order. */
	readonly statements: Statement[];
	/** Run literal SQL, outside the executor under test. */
	exec(sql: string): Promise<unknown>;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * Bind `values` as postgres.js does: the type it infers from the value, else the one PostgreSQL
 * describes, selects the serializer. The resulting text then passes through PGlite unchanged.
 */
async function queryAsPostgresJs<TRow extends SqlRow>(
	database: PGlite,
	sql: string,
	values: readonly SqlValue[],
) {
	const { queryParams } = await database.describeQuery(sql);
	const unchanged: Record<number, (value: string) => string> = {};
	const bound = values.map((value, index) => {
		// The executor sends arrays as `text[]`, whose elements never reach the `Date` serializer.
		if (value === null || Array.isArray(value)) return value;
		const described = queryParams[index]?.dataTypeID ?? 0;
		unchanged[described] = (text) => text;
		const type = value instanceof Date ? TIMESTAMPTZ : typeof value === "boolean" ? 16 : described;
		const serialize = serializers[type];
		return serialize ? serialize(value) : String(value);
	});
	return database.query<TRow>(sql, bound, { serializers: unchanged });
}

function pgliteExecutor(database: PGlite, asPostgresJs: boolean): ParameterizedSqlExecutor {
	const query = async <TRow extends SqlRow = SqlRow>(
		sql: string,
		values: readonly SqlValue[] = [],
	): Promise<SqlResult<TRow>> => {
		const result = asPostgresJs
			? await queryAsPostgresJs<TRow>(database, sql, values)
			: await database.query<TRow>(sql, [...values]);
		return { rows: result.rows, rowCount: result.rows.length || (result.affectedRows ?? 0) };
	};
	const nested = async (): Promise<never> => {
		throw new Error("Nested transactions are not supported by the test executor");
	};
	return {
		query,
		// Opened by statement rather than `database.transaction()`, which would block `describeQuery`.
		async transaction<T>(
			_options: PostgresTransactionOptions,
			operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
		): Promise<T> {
			await database.exec("BEGIN ISOLATION LEVEL SERIALIZABLE");
			try {
				const result = await operation(
					asSerializablePostgresTransaction({ query, transaction: nested }),
				);
				await database.exec("COMMIT");
				return result;
			} catch (error) {
				await database.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

async function fixture(
	executor: ParameterizedSqlExecutor,
	schema: string,
	exec: Fixture["exec"],
): Promise<Fixture> {
	const resource = {
		resourceType: "project",
		table: [schema, "project"],
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }),
	} as const;
	await exec(`CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id));
INSERT INTO project VALUES ('A', 'p1', 'v1');`);
	for (const migration of createResourceSharingMigrations(resource)) await exec(migration.sql);
	const adapter = createPostgresSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
	});
	expect(
		await adapter.initializeResource({
			tenantId: "A",
			resourceId: "p1",
			owner,
			actor: owner,
			occurredAt: initializedAt,
		}),
	).toBe("applied");
	return { adapter, executor, statements: [], exec };
}

async function pgliteFixture(asPostgresJs: boolean): Promise<Fixture & { database: PGlite }> {
	const database = new PGlite();
	cleanups.push(() => database.close());
	await database.exec("CREATE SCHEMA app; SET search_path TO app, pg_catalog");
	const statements: Statement[] = [];
	const inner = pgliteExecutor(database, asPostgresJs);
	const executor: ParameterizedSqlExecutor = {
		query(sql, values = []) {
			statements.push({ sql, values });
			return inner.query(sql, values);
		},
		transaction: inner.transaction,
	};
	const built = await fixture(executor, "app", (sql) => database.exec(sql));
	return { ...built, statements, database };
}

async function serverFixture(driver: "pg" | "postgres.js"): Promise<Fixture> {
	if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
	const schema = `rb_us_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const search_path = `${schema},pg_catalog`;
	const pool = new Pool({
		connectionString: postgresTestUrl,
		max: 2,
		options: `-c search_path=${search_path}`,
	});
	cleanups.push(() => pool.end());
	await pool.query(`CREATE SCHEMA ${schema}`);
	cleanups.push(() => pool.query(`DROP SCHEMA ${schema} CASCADE`));
	let executor = createPgExecutor(pool);
	if (driver === "postgres.js") {
		const client = postgres(postgresTestUrl, { connection: { search_path }, onnotice: () => {} });
		cleanups.push(() => client.end());
		executor = createPostgresJsExecutor(client);
	}
	return fixture(executor, schema, (sql) => pool.query(sql));
}

/** Replace the resource's history with `[event ID, instant]` rows of its live incarnation. */
async function seedHistory(
	{ exec }: Fixture,
	events: readonly (readonly [string, string])[],
): Promise<void> {
	await exec(`DELETE FROM project_rolebook_audit;
INSERT INTO project_rolebook_audit
(event_id, tenant_id, resource_id, actor_type, actor_id, action, subject_type, subject_id, occurred_at, idempotency_key, incarnation_id)
SELECT event_id, 'A', 'p1', 'user', 'owner', 'member.granted', 'user', 'member', occurred_at::timestamptz, event_id,
  (SELECT incarnation_id FROM project_rolebook_owner WHERE tenant_id = 'A' AND resource_id = 'p1')
FROM (VALUES ${events.map(([id, at]) => `('${id}', '${at}')`).join(", ")}) AS event(event_id, occurred_at);`);
}

const history = [
	["e-1", "2026-01-01T00:00:00.000001Z"],
	// Three events at one instant, and a fourth in the same millisecond one microsecond later.
	["e-2", "2026-01-01T00:00:01.000500Z"],
	["e-3", "2026-01-01T00:00:01.000500Z"],
	["e-4", "2026-01-01T00:00:01.000500Z"],
	["e-5", "2026-01-01T00:00:01.000501Z"],
	["e-6", "2026-01-02T00:00:00.000000Z"],
] as const;

async function pagesAuditHistory(built: Fixture): Promise<void> {
	await seedHistory(built, history);
	const read = async (limit: number, cursor?: string) => {
		const page = await built.adapter.listAuditEvents({
			tenantId: "A",
			resourceId: "p1",
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		if (!page) throw new Error("the resource has no live incarnation");
		return page;
	};
	const walk = async (limit: number) => {
		const pages: string[][] = [];
		let page = await read(limit);
		pages.push(page.events.map((event) => event.id));
		while (page.nextCursor !== undefined) {
			page = await read(limit, page.nextCursor);
			pages.push(page.events.map((event) => event.id));
		}
		expect(page.exhausted).toBe(true);
		return pages;
	};
	expect(await walk(1)).toEqual([["e-6"], ["e-5"], ["e-4"], ["e-3"], ["e-2"], ["e-1"]]);
	expect(await walk(2)).toEqual([
		["e-6", "e-5"],
		["e-4", "e-3"],
		["e-2", "e-1"],
	]);
	expect(await walk(100)).toEqual([["e-6", "e-5", "e-4", "e-3", "e-2", "e-1"]]);
	expect((await read(2)).nextCursor).toBe(JSON.stringify(["2026-01-01T00:00:01.000501Z", "e-5"]));
	// A position one microsecond away from the event it names is still refused.
	await expect(
		read(2, JSON.stringify(["2026-01-01T00:00:01.000502Z", "e-5"])),
	).rejects.toBeInstanceOf(InvalidPostgresAuditCursorError);
}

async function keepsBatchMembershipExpiry({ adapter, exec }: Fixture): Promise<void> {
	await exec(`INSERT INTO project_rolebook_member
 (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at)
 VALUES ('A','p1','user','member','viewer',now(),'user','owner','2099-03-01T00:00:00.123456Z')`);
	const member = { type: "user", id: "member" };
	for (const filter of [{}, { requestingPrincipals: [member] }]) {
		const input = { tenantId: "A", requiredEligibleSubjects: [owner], ...filter };
		const single = await adapter.readAccess({ ...input, resourceId: "p1" });
		const [batch] = await adapter.readAccessBatch({ ...input, resourceIds: ["p1"] });
		expect(single?.memberships).toMatchObject([
			{
				subject: member,
				expiresAt: new Date("2099-03-01T00:00:00.123Z"),
				expiryRemainderMicros: 456,
			},
		]);
		expect(batch?.memberships).toEqual(single?.memberships);
	}
}

async function keepsMovedOwnerCreation({ adapter, executor, exec }: Fixture): Promise<void> {
	await exec("UPDATE project_rolebook_owner SET created_at = '2026-03-01T00:00:00.123456Z'");
	await expect(
		adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceMovedInTransaction(transaction, {
				fromTenantId: "A",
				toTenantId: "B",
				resourceId: "p1",
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				resultingResourceVersion: "v2",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "move",
				idempotencyFingerprint: "move",
				occurredAt: initializedAt,
				moveResource: async (current) => {
					const moved = await current.query(
						"UPDATE project SET workspace_id = 'B', version = 'v2' WHERE workspace_id = 'A' AND id = $1 AND version = 'v1'",
						["p1"],
					);
					return moved.rowCount === 1 ? "applied" : "conflict";
				},
			}),
		),
	).resolves.toBe("applied");
	const stored = await executor.query(
		`SELECT tenant_id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at FROM project_rolebook_owner`,
	);
	expect(stored.rows).toEqual([{ tenant_id: "B", created_at: "2026-03-01T00:00:00.123456Z" }]);
}

/** The public eligibility reader takes its instant from the caller, so it must judge six digits. */
async function judgesEligibilityAtTheExactExpiry({ executor, exec }: Fixture): Promise<void> {
	await exec(`CREATE TABLE account (tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
  eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL, groups jsonb NOT NULL,
  attributes jsonb NOT NULL, expires_at timestamptz, PRIMARY KEY (tenant_id, subject_type, id));
INSERT INTO account VALUES ('A', 'user', 'owner', true, 1, '[]', '[]', '{}', '2026-01-01T00:00:01.000500Z');`);
	const projection = createPostgresLocalIdentityProjection({ table: "account" });
	const pinned = createPostgresLocalIdentityAdapter({ executor, table: "account", tenantId: "A" });
	for (const read of [
		projection.readEligibleSubjects,
		pinned.projection.readEligibleSubjects,
		pinned.adapterOptions.readEligibleSubjects,
	]) {
		const at = (evaluatedAt: string) =>
			read({ executor, tenantId: "A", subjects: [owner], evaluatedAt });
		const live = await at("2026-01-01T00:00:01.000499Z");
		expect(live).toEqual({
			eligible: true,
			expiryDependencies: ["2026-01-01T00:00:01.000500Z"],
		});
		// The reader's own evidence names the first instant at which the account is no longer eligible.
		expect(await at(live.expiryDependencies[0] ?? "")).toEqual({
			eligible: false,
			expiryDependencies: [],
		});
	}
	// The other public reads that take an instant accept only the millisecond form.
	for (const { identity } of [projection, pinned.projection])
		await expect(
			identity.resolveQueryPrincipalInTransaction({
				executor,
				tenantId: "A",
				subject: owner,
				evaluatedAt: "2026-01-01T00:00:01.000500Z",
			}),
		).rejects.toMatchObject({ code: "CONSISTENCY_UNAVAILABLE" });
}

const older = `sha256:${"a".repeat(64)}`;
const newer = `sha256:${"b".repeat(64)}`;

async function policyHistory({ executor, exec }: Fixture) {
	for (const migration of createPolicyStoreMigrations()) await exec(migration.sql);
	const store = createPostgresPolicyStore({ executor });
	for (const [digest, id, at] of [
		[older, "audit-1", "2026-01-01T00:00:01.000Z"],
		[newer, "audit-2", "2026-01-01T00:00:02.000Z"],
	] as const) {
		const instant = new Date(at);
		await store.saveVersion({
			version: { digest, document: "{}", createdAt: instant, createdBy: owner },
			audit: { id, action: "policy.version_saved", digest, actor: owner, occurredAt: instant },
		});
	}
	return store;
}

/** A policy cursor the store did not issue, in the envelope it opens. */
const policyCursor = (kind: "audit" | "version", payload: unknown) =>
	Buffer.from(JSON.stringify({ v: 1, kind, payload })).toString("base64url");

/** Not a form the store issues: three fractional digits, or six when the last three are not zero. */
const foreignInstants = [
	"2026-01-01T00:00:01.000000Z",
	"2026-02-30T00:00:01.000500Z",
	"2026-01-01T00:00:01.0005Z",
	"+010000-01-01T00:00:00.000Z",
	"0000-01-01T00:00:00.000Z",
	"2026-01-01T00:00:01Z",
	"2026-01-01T01:00:01.000+01:00",
	"yesterday",
];

async function refusesForeignVersionInstants(built: Fixture): Promise<void> {
	const store = await policyHistory(built);
	const first = await store.listVersions({ limit: 1 });
	expect(first.versions.map((version) => version.digest)).toEqual([newer]);
	expect(first.nextCursor).toBe(
		policyCursor("version", { createdAt: "2026-01-01T00:00:02.000Z", digest: newer }),
	);
	const rest = await store.listVersions({ limit: 1, cursor: first.nextCursor ?? "" });
	expect(rest.versions.map((version) => version.digest)).toEqual([older]);
	for (const createdAt of foreignInstants) {
		const cursor = policyCursor("version", { createdAt, digest: newer });
		await expect(store.listVersions({ limit: 1, cursor })).rejects.toMatchObject({
			name: "PolicyAdministrationError",
			code: "INVALID_CURSOR",
		});
	}
}

async function refusesForeignAuditInstants(built: Fixture): Promise<void> {
	const store = await policyHistory(built);
	const first = await store.listAudit({ limit: 1 });
	expect(first.events.map((event) => event.id)).toEqual(["audit-2"]);
	expect(first.nextCursor).toBe(
		policyCursor("audit", { occurredAt: "2026-01-01T00:00:02.000Z", id: "audit-2" }),
	);
	const rest = await store.listAudit({ limit: 1, cursor: first.nextCursor ?? "" });
	expect(rest.events.map((event) => event.id)).toEqual(["audit-1"]);
	for (const occurredAt of foreignInstants) {
		const cursor = policyCursor("audit", { occurredAt, id: "audit-0" });
		await expect(store.listAudit({ limit: 1, cursor })).rejects.toMatchObject({
			name: "PolicyAdministrationError",
			code: "INVALID_CURSOR",
		});
	}
}

/** `[digest and event letter, instant]`, newest first: instants up to a microsecond apart. */
const policyRows = [
	["f", "2026-01-02T00:00:00.000000Z"],
	["d", "2026-01-01T00:00:01.000501Z"],
	["b", "2026-01-01T00:00:01.000500Z"],
	["c", "2026-01-01T00:00:01.000500Z"],
	["e", "2026-01-01T00:00:01.000001Z"],
	["a", "2026-01-01T00:00:01.000000Z"],
] as const;

/** Policy rows only another writer can store: Rolebook's own hold whole milliseconds. */
async function seedPolicyRows({ exec }: Fixture): Promise<void> {
	for (const migration of createPolicyStoreMigrations()) await exec(migration.sql);
	const rows = policyRows.map(([letter, at]) => `('${letter}', '${at}')`).join(", ");
	await exec(`INSERT INTO rolebook_policy_version (digest, document, created_at, created_by_type, created_by_id)
SELECT 'sha256:' || repeat(letter, 64), '{}', at::timestamptz, 'user', 'owner' FROM (VALUES ${rows}) AS row(letter, at);
INSERT INTO rolebook_policy_audit (event_id, action, actor_type, actor_id, occurred_at)
SELECT letter, 'policy.version_saved', 'user', 'owner', at::timestamptz FROM (VALUES ${rows}) AS row(letter, at);`);
}

/** Every page of a list method, as the letters of its rows. */
async function walkPolicy(
	{ executor }: Fixture,
	list: "listVersions" | "listAudit",
	limit: number,
	from?: string,
): Promise<string[]> {
	const store = createPostgresPolicyStore({ executor });
	const pages: string[] = [];
	let cursor = from;
	do {
		const input = { limit, ...(cursor === undefined ? {} : { cursor }) };
		if (list === "listVersions") {
			const page = await store.listVersions(input);
			pages.push(page.versions.map(({ digest }) => digest.charAt(7)).join(""));
			cursor = page.nextCursor;
		} else {
			const page = await store.listAudit(input);
			pages.push(page.events.map(({ id }) => id).join(""));
			cursor = page.nextCursor;
		}
	} while (cursor !== undefined && pages.length <= policyRows.length);
	return pages;
}

async function pagesPolicyVersions(built: Fixture): Promise<void> {
	await seedPolicyRows(built);
	expect(await walkPolicy(built, "listVersions", 1)).toEqual(["f", "d", "b", "c", "e", "a"]);
	expect(await walkPolicy(built, "listVersions", 2)).toEqual(["fd", "bc", "ea"]);
	expect(await walkPolicy(built, "listVersions", 100)).toEqual(["fdbcea"]);
	const store = createPostgresPolicyStore({ executor: built.executor });
	const issued = async (limit: number) => (await store.listVersions({ limit })).nextCursor;
	const cursorAt = (createdAt: string, letter: string) =>
		policyCursor("version", { createdAt, digest: `sha256:${letter.repeat(64)}` });
	// A whole millisecond keeps the form of earlier versions; only a microsecond part adds digits.
	expect(await issued(1)).toBe(cursorAt("2026-01-02T00:00:00.000Z", "f"));
	expect(await issued(2)).toBe(cursorAt("2026-01-01T00:00:01.000501Z", "d"));
	// An earlier version's cursor for row `d` names only the millisecond: it repeats nothing, and
	// leaves out the rows with a microsecond part there. The one for row `f` is exact.
	const earlier = (createdAt: string, letter: string) =>
		walkPolicy(built, "listVersions", 1, cursorAt(createdAt, letter));
	expect(await earlier("2026-01-01T00:00:01.000Z", "d")).toEqual([""]);
	expect(await earlier("2026-01-02T00:00:00.000Z", "f")).toEqual(["d", "b", "c", "e", "a"]);
}

async function pagesPolicyAudit(built: Fixture): Promise<void> {
	await seedPolicyRows(built);
	// Events at one instant are ordered by descending ID.
	expect(await walkPolicy(built, "listAudit", 1)).toEqual(["f", "d", "c", "b", "e", "a"]);
	expect(await walkPolicy(built, "listAudit", 2)).toEqual(["fd", "cb", "ea"]);
	expect(await walkPolicy(built, "listAudit", 100)).toEqual(["fdcbea"]);
	const earlier = (occurredAt: string, id: string) =>
		walkPolicy(built, "listAudit", 1, policyCursor("audit", { occurredAt, id }));
	expect(await earlier("2026-01-01T00:00:01.000Z", "d")).toEqual(["a"]);
	expect(await earlier("2026-01-02T00:00:00.000Z", "f")).toEqual(["d", "c", "b", "e", "a"]);
}

/** Text would keep its microseconds with one driver and lose them with another. */
async function refusesTextDates({ adapter }: Fixture): Promise<void> {
	await refusesInvalidMutationDates({
		adapter,
		tenantId: "A",
		resourceId: "p1",
		resourceVersion: "v1",
		owner,
		hooked: true,
	});
	for (const occurredAt of [
		"2026-01-01T00:00:01.000500Z",
		0,
		null,
		undefined,
		new Date(Number.NaN),
	])
		await expect(
			adapter.initializeResource({
				tenantId: "A",
				// Here and below, a key that names nothing: the date is refused before the store looks.
				resourceId: "absent",
				owner,
				actor: owner,
				occurredAt: occurredAt as Date,
			}),
		).rejects.toThrow(new RangeError("Expected a valid Date"));
	await expect(
		adapter.withLifecycleTransaction((transaction) =>
			adapter.resourceDeletedInTransaction(transaction, {
				tenantId: "A",
				resourceId: "absent",
				expectedResourceVersion: "v1",
				expectedSharingRevision: "0",
				actor: owner,
				requiredEligibleSubjects: [owner],
				idempotencyKey: "delete",
				idempotencyFingerprint: "delete",
				occurredAt: "2026-01-01T00:00:01.000500Z" as never,
				deleteResource: async () => "applied",
			}),
		),
	).rejects.toThrow(new RangeError("Expected a valid Date"));
}

/** postgres.js and PGlite read a year below 100 back as another one, 0040 as 2040. */
async function keepsEarlyInvitationExpiry({ adapter, executor, exec }: Fixture): Promise<void> {
	const key = { tenantId: "A", resourceId: "p1" };
	let revision = "0";
	const apply = async (id: string, mutation: AdapterMutation) => {
		const result = await adapter.applyMutation({
			...key,
			expectedResourceVersion: "v1",
			expectedSharingRevision: revision,
			actor: owner,
			requiredEligibleSubjects: [owner],
			mutation,
			audit: {
				id,
				...key,
				resourceType: "project",
				actor: owner,
				action: mutation.kind === "issueInvitation" ? "invitation.issued" : "invitation.consumed",
				occurredAt: initializedAt,
				idempotencyKey: id,
			},
			idempotencyKey: id,
			idempotencyFingerprint: id,
		});
		if (result.status === "applied") revision = result.sharingRevision;
		return result;
	};
	const issue = async (id: string, membershipExpiresAt: Date) => {
		const subject = { type: "user", id };
		const recipient = { type: "subject", subject } as const;
		const issued = await apply(`issue-${id}`, {
			kind: "issueInvitation",
			invitation: {
				id,
				recipient,
				role: "viewer",
				tokenDigest: id,
				expiresAt: new Date("2100-01-01T00:00:00.000Z"),
				createdAt: initializedAt,
				createdBy: owner,
				membershipExpiresAt,
			},
		});
		expect(issued.status).toBe("applied");
		return () =>
			apply(`consume-${id}`, {
				kind: "consumeInvitation",
				invitationId: id,
				tokenDigest: id,
				recipient,
				subject,
				consumedAt: new Date("2026-01-02T00:00:00.000Z"),
			});
	};
	const early = ["0005-06-30T00:00:00.000Z", "0040-01-01T00:00:00.000Z"];
	for (const instant of early) {
		const consume = await issue(instant.slice(0, 4), new Date(instant));
		expect((await consume()).status).toBe("applied");
	}
	const stored = await executor.query(
		`SELECT subject_id, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
FROM project_rolebook_member ORDER BY subject_id`,
	);
	expect(stored.rows).toEqual(
		early.map((instant) => ({ subject_id: instant.slice(0, 4), expires_at: instant })),
	);
	const access = await adapter.readAccess({ ...key, requiredEligibleSubjects: [owner] });
	expect(access?.memberships).toEqual([]);
	// An expiry without a Date is refused, never read as a permanent membership.
	const consume = await issue("endless", new Date("2099-01-01T00:00:00.000Z"));
	for (const instant of ["infinity", "-infinity"]) {
		await exec(
			`UPDATE project_rolebook_invitation SET membership_expires_at = '${instant}' WHERE invitation_id = 'endless'`,
		);
		expect(await consume()).toEqual({ status: "invalid", reason: "invitation_unavailable" });
	}
}

/** Years the text of a cursor cannot name: such a row is listed, but no page continues after it. */
async function stopsAfterYear9999({ executor, exec }: Fixture): Promise<void> {
	for (const migration of createPolicyStoreMigrations()) await exec(migration.sql);
	const rows =
		"(VALUES ('f', '10000-01-01T00:00:00Z'), ('a', '2026-01-01T00:00:00Z')) AS row(letter, at)";
	await exec(`INSERT INTO rolebook_policy_version (digest, document, created_at, created_by_type, created_by_id)
SELECT 'sha256:' || repeat(letter, 64), '{}', at::timestamptz, 'user', 'owner' FROM ${rows};
INSERT INTO rolebook_policy_audit (event_id, action, actor_type, actor_id, occurred_at)
SELECT letter, 'policy.version_saved', 'user', 'owner', at::timestamptz FROM ${rows};`);
	const store = createPostgresPolicyStore({ executor });
	await expect(store.listVersions({ limit: 1 })).rejects.toBeInstanceOf(PolicyStoreRowError);
	await expect(store.listAudit({ limit: 1 })).rejects.toBeInstanceOf(PolicyStoreRowError);
	const distant = new Date(Date.UTC(10_000, 0, 1));
	const versions = await store.listVersions({ limit: 2 });
	expect(versions.versions.map(({ digest }) => digest.charAt(7))).toEqual(["f", "a"]);
	expect(versions.versions[0]?.createdAt).toEqual(distant);
	expect(versions.nextCursor).toBeUndefined();
	const audit = await store.listAudit({ limit: 2 });
	expect(audit.events.map(({ id }) => id)).toEqual(["f", "a"]);
	expect(audit.events[0]?.occurredAt).toEqual(distant);
	expect(audit.nextCursor).toBeUndefined();
}

const cases = [
	[
		"ordinary batch reads keep the same exact membership expiry as point reads",
		keepsBatchMembershipExpiry,
	],
	["a consumed invitation keeps its exact membership expiry", keepsEarlyInvitationExpiry],
	["policy paging stops after a row past the year 9999", stopsAfterYear9999],
	["a mutation date must be a valid Date", refusesTextDates],
	["pages policy versions across instants inside one millisecond", pagesPolicyVersions],
	["pages the policy audit across instants inside one millisecond", pagesPolicyAudit],
	["pages audit history across instants inside one millisecond", pagesAuditHistory],
	["a cross-tenant move keeps the owner's exact creation instant", keepsMovedOwnerCreation],
	["an account is ineligible from its exact expiry", judgesEligibilityAtTheExactExpiry],
	["a policy version cursor must hold an issued instant", refusesForeignVersionInstants],
	["a policy audit cursor must hold an issued instant", refusesForeignAuditInstants],
] as const;

describe("microsecond parameters without a server", () => {
	for (const [name, run] of cases) {
		test(`PGlite: ${name}`, async () => run(await pgliteFixture(false)));
		test(`PGlite with postgres.js serializers: ${name}`, async () =>
			run(await pgliteFixture(true)));
	}

	test("the audit cursor's instant is a text parameter, which postgres.js sends unchanged", async () => {
		const instant = "2026-01-01T00:00:01.000501Z";
		// Why the declared type matters: the driver's `timestamptz` serializer truncates.
		expect(serializers[TIMESTAMPTZ]?.(instant)).toBe("2026-01-01T00:00:01.000Z");
		const built = await pgliteFixture(false);
		await seedHistory(built, history);
		await built.adapter.listAuditEvents({
			tenantId: "A",
			resourceId: "p1",
			limit: 2,
			cursor: JSON.stringify([instant, "e-5"]),
		});
		const statement = built.statements.at(-1);
		const position = statement?.values.indexOf(instant) ?? -1;
		expect(position).toBeGreaterThanOrEqual(0);
		const { queryParams } = await built.database.describeQuery(statement?.sql ?? "");
		expect(queryParams[position]?.dataTypeID).toBe(TEXT);
		expect(serializers[TEXT]?.(instant)).toBe(instant);
	});

	test("the audit cursor's instant still bounds the page's index scan", async () => {
		const built = await pgliteFixture(false);
		// Enough history that reading it all to find a deep page costs more than the index range.
		await seedHistory(
			built,
			Array.from({ length: 2_000 }, (_, index) => [
				`e-${String(index).padStart(4, "0")}`,
				new Date(initializedAt.getTime() + index * 1_000).toISOString().replace("Z", "501Z"),
			]),
		);
		await built.exec("ANALYZE");
		const page = await built.adapter.listAuditEvents({
			tenantId: "A",
			resourceId: "p1",
			limit: 2,
			cursor: JSON.stringify(["2026-01-01T00:01:40.000501Z", "e-0100"]),
		});
		expect(page?.events.map((event) => event.id)).toEqual(["e-0099", "e-0098"]);
		const statement = built.statements.at(-1);
		const plan = await built.database.query<{ "QUERY PLAN": string }>(
			`EXPLAIN (COSTS OFF) ${statement?.sql}`,
			[...(statement?.values ?? [])],
		);
		const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
		expect(text).toMatch(/Index Cond: .*occurred_at <= /);
		// Both null tests, the anchor's and the page's, were decided while planning.
		expect(text).not.toMatch(/timestamp with time zone IS NULL/);
	});
});

(postgresTestUrl ? describe : describe.skip)("microsecond parameters on PostgreSQL", () => {
	for (const driver of ["pg", "postgres.js"] as const)
		for (const [name, run] of cases)
			test(`${driver}: ${name}`, async () => run(await serverFixture(driver)));
});
