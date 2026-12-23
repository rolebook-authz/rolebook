/**
 * `audit.list` over Sharing's PostgreSQL audit reader. Every test runs on embedded PGlite and, with
 * ROLEBOOK_POSTGRES_TEST_URL set, again on that server through `createPgExecutor`. The case of a
 * server database in another encoding also needs ROLEBOOK_POSTGRES_SETUP_URL, whose role creates
 * that database and does nothing else. This file prints neither URL.
 */
import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	applyPostgresMigrations,
	asSerializablePostgresTransaction,
	createPgExecutor,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "@rolebook/sharing-postgres";
import { Client, Pool } from "pg";
import { createMemoryConnectorStateStore } from "../src/index.js";
import {
	ACTIONS,
	type AuditScenario,
	auditScenarioIn,
	type AuditScenarioOptions,
	type AuditWorld,
	COLUMNS,
	CURSOR,
	FAILED,
	many,
	moved,
	ORDERS,
	OTHER_TENANT,
	type Page,
	reference,
	refusalOf,
	resourceConfiguration,
	row,
	shown,
	staticSharing,
	TENANT,
	written,
} from "./audit-read-fixture.js";
import { ENVIRONMENT } from "./fixture.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;
const setupUrl = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim() || undefined;
/** In CI a case that cannot run fails; it is not skipped. */
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");

interface Target {
	readonly executor: ParameterizedSqlExecutor;
	/** The schema all its sessions work in. */
	readonly schema: string;
	close(): Promise<void>;
}
type Open = (options?: { readonly encoding?: string }) => Promise<Target>;

const embedded: Open = async ({ encoding } = {}) => {
	const database = new PGlite(
		encoding ? { initDbStartParams: [`--encoding=${encoding}`, "--locale=C"] } : {},
	);
	const schema = "audit_list";
	await database.exec(`CREATE SCHEMA ${schema}; SET search_path = ${schema}`);
	const wrap = (queryable: Pick<PGlite, "query" | "exec">): ParameterizedSqlExecutor => ({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			// A call without values may hold several statements (a migration step).
			const result =
				values.length === 0
					? (await queryable.exec(sql)).at(-1)
					: await queryable.query(sql, [...values]);
			return { rows: (result?.rows ?? []) as TRow[], rowCount: result?.rows.length ?? 0 };
		},
		transaction: async (_options, operation) =>
			database.transaction(async (current) => {
				await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				return operation(asSerializablePostgresTransaction(wrap(current)));
			}),
	});
	return { executor: wrap(database), schema, close: () => database.close() };
};

const server: Open = async ({ encoding } = {}) => {
	const target = new URL(url as string);
	const name = `audit_list_${crypto.randomUUID().replaceAll("-", "")}`;
	const setup = async (...statements: readonly string[]) => {
		const client = new Client({ connectionString: setupUrl as string });
		await client.connect();
		try {
			for (const statement of statements) await client.query(statement);
		} finally {
			await client.end();
		}
	};
	if (encoding) {
		await setup(
			`CREATE DATABASE ${name} ENCODING '${encoding}' LOCALE 'C' TEMPLATE template0`,
			`GRANT CONNECT, CREATE ON DATABASE ${name} TO "${target.username}"`,
		);
		target.pathname = `/${name}`;
	}
	const pool = new Pool({
		connectionString: target.toString(),
		max: 2,
		connectionTimeoutMillis: 10_000,
		options: `-c search_path=${name}`,
	});
	await pool.query(`CREATE SCHEMA ${name}`);
	return {
		executor: createPgExecutor(pool),
		schema: name,
		async close() {
			await pool.query(`DROP SCHEMA ${name} CASCADE`);
			await pool.end();
			if (encoding) await setup(`DROP DATABASE ${name}`);
		},
	};
};

interface PostgresWorld extends AuditWorld {
	/** Runs around the reader's statement. */
	read: <T>(run: () => Promise<T>) => Promise<T>;
	readonly executor: ParameterizedSqlExecutor;
}

async function openWorld(open: Open, options?: Parameters<Open>[0]): Promise<PostgresWorld> {
	const { executor, schema, close } = await open(options);
	const resource = {
		resourceType: "project",
		table: "project",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (stored: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(stored.id) }, [], {}),
	};
	await executor.query(
		"CREATE TABLE project (tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))",
	);
	await applyPostgresMigrations(executor, createResourceSharingMigrations(resource));
	const adapter = createPostgresSharingAdapter({
		executor: {
			query: (sql, values) =>
				sql.includes("ORDER BY")
					? world.read(() => executor.query(sql, values))
					: executor.query(sql, values),
			transaction: (settings, operation) => executor.transaction(settings, operation),
		},
		resource,
		lockEligibleSubjects: async () => true,
	});
	const world: PostgresWorld = {
		executor,
		read: (run) => run(),
		sharing: staticSharing({ project: resourceConfiguration(adapter) }),
		state: createMemoryConnectorStateStore({ environmentId: ENVIRONMENT }),
		async insert(rows) {
			// One statement for many rows; the text cast keeps microseconds.
			for (let start = 0; start < rows.length; start += 100) {
				const batch = rows.slice(start, start + 100);
				const width = COLUMNS.length + 1;
				const tuples = batch.map(
					(_, index) =>
						`(${COLUMNS.map((__, column) => `$${index * width + column + 1}`).join(", ")}, $${(index + 1) * width}::text::timestamptz)`,
				);
				await executor.query(
					`INSERT INTO project_rolebook_audit (${COLUMNS.map(([column]) => column).join(", ")}, occurred_at) VALUES ${tuples.join(", ")}`,
					batch.flatMap((stored) => [
						...COLUMNS.map(([, column]) => stored[column]),
						stored.occurredAt,
					]),
				);
			}
		},
		close,
	};
	return world;
}

const TARGETS = [
	["embedded PGlite", embedded, true],
	["a PostgreSQL server", server, url !== undefined],
] as const;

for (const [name, open, available] of TARGETS)
	describe.skipIf(!available)(`audit.list on ${name}`, () => {
		const withAudit = async (
			options: Omit<AuditScenarioOptions, "world"> & {
				readonly database?: Parameters<Open>[0];
			},
			body: (s: AuditScenario<PostgresWorld>) => Promise<void>,
		) => {
			const { database, ...rest } = options;
			const s = await auditScenarioIn(await openWorld(open, database), rest);
			try {
				await body(s);
			} finally {
				await s.dispose();
			}
		};

		// Tests 5 and 9.
		test("holds all 11 actions as the reader gives them", () =>
			withAudit({ rows: ACTIONS }, async (s) => {
				for (const order of ORDERS) {
					const page = await s.page({ order });
					expect(page).toEqual({
						events: (await reference(s.world, order)) as Page["events"],
						nextCursor: null,
						exhausted: true,
					});
					expect(new Set(page.events.map((event) => event.action)).size).toBe(11);
				}
			}));

		// Tests 10 and 12.
		test("pages through events that differ in a microsecond or not at all", () => {
			const rows = many(30, (i) =>
				row(0, {
					occurredAt: `2026-01-02T00:00:00.00000${Math.floor(i / 4)}Z`,
					resourceId: ["prj_\uFF5E", "prj_\u{1F600}", "prj_1", "prj_10"][i % 4] as string,
					eventId: `event_${i}`,
				}),
			);
			return withAudit({ rows }, async (s) => {
				for (const order of ORDERS)
					for (const limit of [1, 7, 100]) {
						const pages = await s.walk({ order, limit });
						const events = pages.flatMap((page) => page.events);
						expect(events).toEqual((await reference(s.world, order)) as Page["events"]);
						expect(events).toHaveLength(30);
						expect(new Set(events.map((event) => event.occurredAt)).size).toBe(8);
						for (const { occurredAt } of events) expect(occurredAt).toMatch(/\.00000[0-7]Z$/);
					}
			});
		});

		// Test 11.
		test("keeps a resource filter through a walk", () =>
			withAudit({ rows: many(20, (i) => row(i, { resourceId: `prj_${i % 3}` })) }, async (s) => {
				const resourceId = "prj_1";
				const pages = await s.walk({ resourceId, limit: 3 });
				expect(pages.flatMap((page) => page.events)).toEqual(
					(await reference(s.world, "desc", undefined, { resourceId })) as Page["events"],
				);
				const cursor = pages[0]?.nextCursor as string;
				expect(refusalOf(await s.list({ cursor }))).toEqual(CURSOR);
				const all = (await s.page({ limit: 3 })).nextCursor as string;
				expect(refusalOf(await s.list({ resourceId, cursor: all }))).toEqual(CURSOR);
			}));

		// Test 22.
		test("never mixes tenants", () =>
			withAudit(
				{ rows: many(40, (i) => row(i, { tenantId: i % 2 ? OTHER_TENANT : TENANT })) },
				async (s) => {
					for (const order of ORDERS)
						for (const [tenantId, rest] of [
							[TENANT, 0],
							[OTHER_TENANT, 1],
						] as const) {
							const indexes = (await s.walk({ tenantId, order, limit: 7 })).flatMap(shown);
							expect(indexes).toHaveLength(20);
							expect(indexes.every((index) => index % 2 === rest)).toBe(true);
						}
				},
			));

		// Test 31.
		test("asks about a tenant by its exact text", () =>
			withAudit({ rows: [moved(0, `\uFEFF${TENANT}`), row(1)] }, async (s) => {
				expect(shown(await s.page())).toEqual([1]);
				expect(s.calls.map((call) => call.tenant)).toContain(`\uFEFF${TENANT}`);
				s.host.enabled = () => true;
				expect((await s.page()).events.at(-1)?.toTenantId).toBe(`\uFEFF${TENANT}`);
			}));

		// Test 40.
		test("ends a page of large events before 512 KiB and loses none", () => {
			const id = "\u0001".repeat(128);
			const other = "\u0002".repeat(128);
			const rows = many(100, (i) =>
				moved(i, other, {
					tenantId: id,
					resourceId: id,
					eventId: `e${i}`,
					actorType: id,
					actorId: id,
					subjectType: id,
					subjectId: id,
					invitationId: id,
					fromTenantId: id,
				}),
			);
			return withAudit({ rows }, async (s) => {
				s.host.enabled = () => true;
				const pages = await s.walk({ tenantId: id, order: "asc" });
				const events = pages.flatMap((page) => page.events);
				expect(Buffer.byteLength(JSON.stringify(events))).toBeGreaterThan(524_288);
				for (const page of pages)
					expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(524_288);
				expect(pages[0]).toMatchObject({ exhausted: false });
				expect(pages.flatMap(shown)).toEqual(Array.from({ length: 100 }, (_, i) => i));
			});
		});

		// Test 48.
		describe.skipIf(name !== "embedded PGlite" && !setupUrl && !required)(
			"in a database that is not UTF-8",
			() => {
				test("is refused, also through an executor that rewraps errors", () =>
					withAudit({ rows: [row(0)], database: { encoding: "SQL_ASCII" } }, async (s) => {
						const refusal = {
							code: "UNSUPPORTED_COMMAND",
							retryable: false,
							details: { code: "DATABASE_ENCODING" },
						};
						expect(refusalOf(await s.list())).toEqual(refusal);
						s.world.read = async (run) => {
							try {
								return await run();
							} catch (error) {
								throw new Error("wrapped by the host", { cause: error });
							}
						};
						expect(refusalOf(await s.list())).toEqual(refusal);
						expect(s.events("audit_read").map((event) => event.reason)).toEqual([
							"unsupported_database",
							"unsupported_database",
						]);
						expect(JSON.stringify(s.log)).not.toMatch(/UTF-8|SQL_ASCII|wrapped/);
					}));
			},
		);

		// Test 92: an error of the driver itself, whose fields hold the statement's text.
		test.skipIf(name === "embedded PGlite")("says nothing of a real driver error", () =>
			withAudit({ rows: many(3) }, async (s) => {
				const caught: { code?: unknown }[] = [];
				s.world.read = async (run) => {
					try {
						await s.world.executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
							await tx.query("SET LOCAL statement_timeout = 20");
							await tx.query("SELECT pg_sleep(5) AS sentinel_7f3a");
						});
					} catch (error) {
						caught.push(error as object);
						throw Object.assign(error as object, { parameters: ["sentinel_7f3a"] });
					}
					return run();
				};
				const text = await written(async () => {
					expect(refusalOf(await s.list())).toEqual(FAILED);
				});
				expect(caught.map((error) => error.code)).toEqual(["57014"]);
				expect(s.events("audit_read")).toEqual([{ type: "audit_read", reason: "read_failed" }]);
				for (const output of [text, JSON.stringify(s.log)])
					expect(output).not.toMatch(/sentinel_7f3a|57014|statement timeout/);
			}),
		);
	});
