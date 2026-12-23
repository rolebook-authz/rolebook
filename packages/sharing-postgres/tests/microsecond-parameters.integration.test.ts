import { afterEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import { Pool } from "pg";
import postgres from "postgres";
import {
	asSerializablePostgresTransaction,
	createPgExecutor,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	InvalidPostgresAuditCursorError,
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

const cases = [
	["pages audit history across instants inside one millisecond", pagesAuditHistory],
	["a cross-tenant move keeps the owner's exact creation instant", keepsMovedOwnerCreation],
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
		expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toMatch(
			/Index Cond: .*occurred_at <= /,
		);
	});
});

(postgresTestUrl ? describe : describe.skip)("microsecond parameters on PostgreSQL", () => {
	for (const driver of ["pg", "postgres.js"] as const)
		for (const [name, run] of cases)
			test(`${driver}: ${name}`, async () => run(await serverFixture(driver)));
});
