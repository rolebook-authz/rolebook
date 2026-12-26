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
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
} from "@rolebook/sharing";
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
import {
	getStaticTransactionRuntime,
	getVersionedTransactionRuntime,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Client, Pool } from "pg";
import { type ConsoleConnectorOptions, createMemoryConnectorStateStore } from "../src/index.js";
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
	policy,
	reference,
	refusalOf,
	resourceConfiguration,
	row,
	shown,
	staticSharing,
	TENANT,
	unusedIdentity,
	written,
} from "./audit-read-fixture.js";
import { ENVIRONMENT } from "./fixture.js";

const url = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;
const setupUrl = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim() || undefined;
/** In CI a case that cannot run fails; it is not skipped. */
const required = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");

const SENTINEL = "sentinel_7f3a";
const SENTINEL_HEX = Buffer.from(SENTINEL).toString("hex");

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
	/** Runs around the reader's statement, which it may also run itself. */
	read: <T>(
		run: () => Promise<T>,
		statement: { readonly sql: string; readonly values?: readonly SqlValue[] | undefined },
	) => Promise<T>;
	readonly executor: ParameterizedSqlExecutor;
	/** The schema of the audit table. */
	readonly schema: string;
}

async function openWorld(
	open: Open,
	options?: Parameters<Open>[0],
	versioned = false,
): Promise<PostgresWorld> {
	const { executor, schema, close } = await open(options);
	try {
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
		const policyStore = createMemoryPolicyStore();
		const adapter = createPostgresSharingAdapter({
			executor: {
				query: (sql, values) =>
					sql.includes("ORDER BY")
						? world.read(() => executor.query(sql, values), { sql, values })
						: executor.query(sql, values),
				transaction: (settings, operation) => executor.transaction(settings, operation),
			},
			resource,
			lockEligibleSubjects: async () => true,
			...(versioned ? { fencePolicy: ((input: never) => policyStore.fence(input)) as never } : {}),
		});
		const resources = { project: resourceConfiguration(adapter) };
		const sharing = versioned
			? ((await createVersionedSharing({
					definition: defineSharing({ policy: policy(), resources } as never),
					policyStore,
					identity: unusedIdentity,
					invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
				})) as unknown as ConsoleConnectorOptions["sharing"])
			: staticSharing(resources);
		const world: PostgresWorld = {
			executor,
			schema,
			read: (run) => run(),
			sharing,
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
	} catch (error) {
		await close().catch(() => undefined);
		throw error;
	}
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
				readonly versioned?: boolean;
			},
			body: (s: AuditScenario<PostgresWorld>) => Promise<void>,
		) => {
			const { database, versioned, ...rest } = options;
			const world = await openWorld(open, database, versioned);
			let s: AuditScenario<PostgresWorld> | undefined;
			try {
				s = await auditScenarioIn(world, rest);
				await body(s);
			} finally {
				// The scenario closes its world; without one, keep the error that prevented it.
				await (s ? s.dispose() : world.close().catch(() => undefined));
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

		test("is offered and answered by a connector over a versioned instance", () =>
			withAudit({ rows: ACTIONS, versioned: true }, async (s) => {
				// A versioned instance, or the lookup below would throw.
				expect(getStaticTransactionRuntime(s.world.sharing)).toBeUndefined();
				expect(
					getVersionedTransactionRuntime(s.world.sharing).definitionResources.project,
				).toBeDefined();
				expect(s.capabilities).toContain("audit.read");
				const { events } = await s.page();
				expect(events).toHaveLength(ACTIONS.length);
				expect(events).toEqual((await reference(s.world)) as Page["events"]);
			}));

		// Tests 10 and 12.
		test("pages through events that differ in a microsecond or not at all", () => {
			const rows = many(105, (i) =>
				row(0, {
					occurredAt: `2026-01-02T00:00:00.${String(Math.floor(i / 4)).padStart(6, "0")}Z`,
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
						expect(events).toHaveLength(105);
						expect(pages).toHaveLength(Math.ceil(105 / limit));
						expect(new Set(events.map((event) => event.occurredAt)).size).toBe(27);
						for (const { occurredAt } of events) expect(occurredAt).toMatch(/\.0000[0-2]\dZ$/);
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
				expect(events).toEqual(
					(await reference(s.world, "asc", undefined, { tenantId: id })) as Page["events"],
				);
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

		// Test 92: the server cancels the reader's own statement, which waits for a lock.
		test.skipIf(name === "embedded PGlite")("says nothing of a real driver error", () =>
			withAudit({ rows: many(3, (i) => row(i, { resourceId: SENTINEL })) }, async (s) => {
				const caught: { code?: unknown }[] = [];
				s.world.read = async (_run, { sql, values = [] }) => {
					try {
						return (await s.world.executor.transaction(
							{ isolationLevel: "serializable" },
							async (transaction) => {
								await transaction.query("SET LOCAL statement_timeout = 100");
								return transaction.query(sql, values);
							},
						)) as never;
					} catch (error) {
						caught.push(error as object);
						// Some drivers keep the parameters on the error.
						throw Object.assign(error as object, { parameters: values });
					}
				};
				const values = { resourceId: SENTINEL };
				const blocker = new Client({ connectionString: url as string });
				await blocker.connect();
				try {
					await blocker.query("BEGIN");
					await blocker.query(
						`LOCK TABLE ${s.world.schema}.project_rolebook_audit IN ACCESS EXCLUSIVE MODE`,
					);
					const text = await written(async () => {
						expect(refusalOf(await s.list(values))).toEqual(FAILED);
					});
					expect(caught.map((error) => error.code)).toEqual(["57014"]);
					// The reader binds text as the hex of its bytes.
					expect(Bun.inspect(caught)).toContain(SENTINEL_HEX);
					expect(s.events("audit_read")).toEqual([{ type: "audit_read", reason: "read_failed" }]);
					for (const output of [text, JSON.stringify(s.log)])
						for (const part of [
							SENTINEL,
							SENTINEL_HEX,
							"57014",
							"statement timeout",
							"project_rolebook",
						])
							expect(output).not.toContain(part);
					await blocker.query("ROLLBACK");
				} finally {
					await blocker.end();
				}
				// The same statement, with nothing in its way.
				expect((await s.page(values)).events).toHaveLength(3);
			}),
		);
	});
