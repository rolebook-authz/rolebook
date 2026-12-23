/**
 * The internal audit reader on PostgreSQL: the shared contract, and what only this dialect can get
 * wrong. Every test runs on embedded PGlite. With ROLEBOOK_POSTGRES_TEST_URL set, every test runs
 * again on that server through each first-party executor. This file does not print that URL.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	type AuditReadPosition,
	type AuditReadRequest,
	isSharingAuditReadError,
	type SharingAuditReader,
	sharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import postgres from "postgres";
import {
	type AuditReaderBranchIds,
	checkAuditReaderBranches,
} from "../../sharing-testkit/runner/audit-reader-branches.js";
import {
	type AuditContractRow,
	auditContractRow,
	auditReaderContract,
} from "../../sharing-testkit/runner/audit-reader.js";
import {
	applyPostgresMigrations,
	asSerializablePostgresTransaction,
	createPostgresSharingAdapter,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import { createPostgresJsExecutor } from "../src/postgres-js-executor.js";
import { postgresTestUrl } from "./postgres-gate.js";

const AUDIT = "project_rolebook_audit";
const RESOURCE_INDEX = `${AUDIT}_resource_idx`;
const TIME_INDEX = `${AUDIT}_time_idx`;
const DAY = { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" };
const ORDERS = ["asc", "desc"] as const;

interface Database {
	readonly executor: ParameterizedSqlExecutor;
	close(): Promise<void>;
}

function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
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
	return wrap(database);
}

/** A database whose sessions all work in the new schema `schema`. */
const TARGETS: readonly {
	readonly name: string;
	readonly server: boolean;
	open(schema: string): Promise<Database>;
}[] = [
	{
		name: "embedded PGlite",
		server: false,
		async open(schema) {
			const database = new PGlite();
			await database.exec(`CREATE SCHEMA ${schema}; SET search_path = ${schema}`);
			return { executor: pgliteExecutor(database), close: () => database.close() };
		},
	},
	{
		name: "a server through createPgExecutor",
		server: true,
		async open(schema) {
			const pool = new Pool({
				max: 2,
				connectionTimeoutMillis: 2000,
				connectionString: postgresTestUrl,
				options: `-c search_path=${schema}`,
			});
			await pool.query(`CREATE SCHEMA ${schema}`);
			return {
				executor: createPgExecutor(pool),
				async close() {
					await pool.query(`DROP SCHEMA ${schema} CASCADE`);
					await pool.end();
				},
			};
		},
	},
	{
		name: "a server through createPostgresJsExecutor",
		server: true,
		async open(schema) {
			const client = postgres(postgresTestUrl as string, {
				max: 2,
				onnotice: () => undefined,
				connection: { search_path: schema },
			});
			await client.unsafe(`CREATE SCHEMA ${schema}`);
			return {
				executor: createPostgresJsExecutor(client),
				async close() {
					await client.unsafe(`DROP SCHEMA ${schema} CASCADE`);
					await client.end();
				},
			};
		},
	},
];

type KeyType = "text" | "uuid";

interface World {
	readonly executor: ParameterizedSqlExecutor;
	readonly reader: SharingAuditReader;
	/** The statements the reader sent, with their parameters. */
	readonly sent: { readonly sql: string; readonly values: readonly SqlValue[] }[];
	readonly steps: ReturnType<typeof createResourceSharingMigrations>;
	insert(rows: readonly AuditContractRow[]): Promise<void>;
	empty(): Promise<void>;
	close(): Promise<void>;
}

async function openWorld(
	open: (schema: string) => Promise<Database>,
	tenantSqlType: KeyType = "text",
	resourceSqlType: KeyType = "text",
): Promise<World> {
	const schema = `audit_reader_${crypto.randomUUID().replaceAll("-", "")}`;
	const { executor, close } = await open(schema);
	const resource = {
		resourceType: "project",
		table: "project",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		tenantSqlType,
		resourceSqlType,
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {}),
	};
	await executor.query(
		`CREATE TABLE project (tenant_id ${tenantSqlType} NOT NULL, id ${resourceSqlType} NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
	);
	const steps = createResourceSharingMigrations(resource);
	await applyPostgresMigrations(executor, steps);
	const sent: { sql: string; values: readonly SqlValue[] }[] = [];
	const adapter = createPostgresSharingAdapter({
		executor: {
			query: (sql, values = []) => {
				sent.push({ sql, values });
				return executor.query(sql, values);
			},
			transaction: (options, operation) => executor.transaction(options, operation),
		},
		resource,
		lockEligibleSubjects: async () => true,
	});
	return {
		executor,
		reader: sharingAuditReader(adapter) as SharingAuditReader,
		sent,
		steps,
		async insert(rows) {
			for (const row of rows) {
				const columns: [string, SqlValue][] = [
					["tenant_id", row.tenantId],
					["resource_id", row.resourceId],
					["event_id", row.eventId],
					["actor_type", row.actorType],
					["actor_id", row.actorId],
					["action", row.action],
					["subject_type", row.subjectType],
					["subject_id", row.subjectId],
					["invitation_id", row.invitationId],
					["from_tenant_id", row.fromTenantId],
					["to_tenant_id", row.toTenantId],
					["idempotency_key", row.idempotencyKey],
					["incarnation_id", row.incarnationId],
					["source", row.source],
					["plan_digest", row.planDigest],
					["lineage_direct", row.lineageDirect],
					["lineage_witness", row.lineageWitness],
				];
				// The column's default writes the delivery position. The text cast keeps microseconds.
				await executor.query(
					`INSERT INTO ${AUDIT} (${columns.map(([name]) => name).join(", ")}, occurred_at${row.hasDeliveryPosition ? "" : ", delivery_xid"})
VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")}, $${columns.length + 1}::text::timestamptz${row.hasDeliveryPosition ? "" : ", NULL"})`,
					[...columns.map(([, value]) => value), row.occurredAt],
				);
			}
		},
		async empty() {
			await executor.query(`TRUNCATE ${AUDIT}`);
		},
		close,
	};
}

const request = (values: Partial<AuditReadRequest> = {}): AuditReadRequest => ({
	tenantId: "tenant_a",
	resourceType: "project",
	range: DAY,
	order: "asc",
	limit: 100,
	...values,
});

/** Every position of the stream, read in pages of `limit`. */
async function walk(reader: SharingAuditReader, input: AuditReadRequest) {
	const rows: AuditReadPosition[] = [];
	for (let after: AuditReadPosition | undefined; ;) {
		const page = await reader.read({ ...input, ...(after ? { after } : {}) });
		rows.push(...page.rows.map((row) => row.position));
		if (page.exhausted) return rows;
		after = page.next;
	}
}

interface PlanNode {
	readonly "Node Type": string;
	readonly "Index Name"?: string;
	readonly "Index Cond"?: string;
	readonly "Plan Rows": number;
	readonly Plans?: readonly PlanNode[];
}
const planNodes = (node: PlanNode): readonly PlanNode[] => [
	node,
	...(node.Plans ?? []).flatMap(planNodes),
];

for (const target of TARGETS)
	describe.skipIf(target.server && !postgresTestUrl)(`the audit reader on ${target.name}`, () => {
		describe("with text key columns", () => {
			let world: World;
			beforeAll(async () => {
				world = await openWorld(target.open);
			}, 60_000);
			afterAll(() => world?.close());

			const factory = {
				precision: "microsecond",
				async create() {
					await world.empty();
					return { reader: world.reader, insert: world.insert };
				},
			} as const;
			for (const contract of auditReaderContract(factory)) test(contract.name, contract.run);

			test("every branch returns the reference reader's complete pages", async () => {
				expect(await checkAuditReaderBranches(factory)).toBeGreaterThan(100);
			}, 60_000);

			test("a filtered continuation keeps microseconds, a decomposed ID and the tenants it names", async () => {
				await world.empty();
				const resourceId = "cafe\u0301";
				const row = (micros: string, eventId: string, values: Partial<AuditContractRow> = {}) =>
					auditContractRow({
						resourceId,
						eventId,
						occurredAt: `2026-01-02T03:04:05.${micros}Z`,
						...values,
					});
				const rows = [
					row("123455", "event_4"),
					// History from before incarnations and delivery positions existed.
					row("123456", "event_1", { hasDeliveryPosition: false, incarnationId: null }),
					row("123456", "event_\u00e9"),
					row("123457", "event_0", {
						action: "resource.moved",
						fromTenantId: "tenant_a",
						toTenantId: "tenant_\u00e9",
					}),
					row("123999", "event_3", { fromTenantId: "tenant_x", toTenantId: "tenant_a" }),
				];
				await world.insert(rows);
				await world.insert([
					row("123456", "event_2", { resourceId: "caf\u00e9" }),
					row("123456", "event_2", { tenantId: "tenant_b" }),
				]);
				for (const order of ORDERS) {
					const expected = rows.map(({ occurredAt, eventId }) => ({
						occurredAt,
						resourceId,
						eventId,
					}));
					if (order === "desc") expected.reverse();
					expect(await walk(world.reader, request({ order, resourceId, limit: 1 }))).toEqual(
						expected,
					);
				}
				const page = await world.reader.read(
					request({
						resourceId,
						after: {
							occurredAt: "2026-01-02T03:04:05.123456Z",
							resourceId,
							eventId: "event_\u00e9",
						},
					}),
				);
				expect(page.rows.map((read) => read.otherTenantIds)).toEqual([
					["tenant_\u00e9"],
					["tenant_x"],
				]);
				expect(page.rows[0]?.event).toMatchObject({
					fromTenantId: "tenant_a",
					toTenantId: "tenant_\u00e9",
				});
			});

			test("an instant outside the years 0001 to 9999 is out of every range", async () => {
				await world.empty();
				const edges = ["0001-01-01T00:00:00.000000Z", "9999-12-31T23:59:59.999998Z"];
				const outside = [
					"-infinity",
					"0044-03-15 00:00:00+00 BC",
					"10000-01-01 00:00:00+00",
					"infinity",
				];
				await world.insert(
					[...outside, ...edges].map((occurredAt, index) =>
						auditContractRow({ occurredAt, eventId: `event_${index}` }),
					),
				);
				const range = { from: "0001-01-01T00:00:00Z", to: "9999-12-31T23:59:59.999999Z" };
				for (const resourceId of [undefined, "project_1"])
					expect(
						(
							await walk(
								world.reader,
								request({ range, limit: 1, ...(resourceId && { resourceId }) }),
							)
						).map((position) => position.occurredAt),
					).toEqual(edges);
			});

			test("an ID with a NUL names no row, and no statement is sent for it", async () => {
				await world.empty();
				await world.insert([auditContractRow({})]);
				world.sent.length = 0;
				for (const values of [{ tenantId: "tenant_a\0" }, { resourceId: "project_1\0" }])
					expect(await world.reader.read(request(values))).toEqual({
						rows: [],
						next: null,
						exhausted: true,
					});
				expect(world.sent).toEqual([]);
			});

			test("sends one statement per page, and binds instants only as text", async () => {
				await world.empty();
				await world.insert([auditContractRow({}), auditContractRow({ eventId: "event_2" })]);
				world.sent.length = 0;
				await walk(world.reader, request({ limit: 1 }));
				expect(world.sent).toHaveLength(2);
				for (const { sql, values } of world.sent) {
					expect(values.some((value) => value instanceof Date)).toBe(false);
					// postgres.js turns a parameter typed `timestamptz` into a Date, to the millisecond.
					expect(sql).not.toMatch(/\$\d+::timestamptz/);
				}
			});

			test("the plan: the resource index with a filter, the time index without", async () => {
				await world.empty();
				await world.executor.query(
					`INSERT INTO ${AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
SELECT 'event_' || n, 'tenant_' || CASE WHEN n % 80 = 0 THEN 'rare' ELSE (n % 2)::text END, 'project_' || (n / 2 % 4), 'user', 'owner', 'resource.initialized',
  '2026-01-02T00:00:00Z'::timestamptz + n * interval '1 second', 'key_' || n
FROM generate_series(1, 40000) AS n`,
				);
				await world.executor.query(`ANALYZE ${AUDIT}`);
				/** The plan of the page that was just read. */
				const explained = async () => {
					const { sql, values } = world.sent[0] as World["sent"][number];
					const [row] = (await world.executor.query(`EXPLAIN (FORMAT JSON) ${sql}`, values)).rows;
					const plan = row?.["QUERY PLAN"];
					const [root] = (typeof plan === "string" ? JSON.parse(plan) : plan) as [
						{ readonly Plan: PlanNode },
					];
					return planNodes(root.Plan);
				};
				// This tenant has 500 rows, one in 80. Counting the two comparisons of its ID as two
				// conditions would put the estimate near 6, and such an estimate favors sorting every row.
				world.sent.length = 0;
				await world.reader.read(request({ tenantId: "tenant_rare" }));
				const outermost = (await explained()).find((node) => node["Node Type"].includes("Scan"));
				expect(outermost?.["Plan Rows"]).toBeGreaterThan(50);

				const resourceId = "project_1";
				const after = { occurredAt: "2026-01-02T05:00:00.000000Z", resourceId, eventId: "event_1" };
				for (const order of ORDERS)
					for (const filter of [{}, { resourceId }])
						for (const position of [{}, { after }]) {
							world.sent.length = 0;
							const input = { tenantId: "tenant_0", order, limit: 20, ...filter, ...position };
							const page = await world.reader.read(request(input));
							expect(page.rows).toHaveLength(20);
							const nodes = await explained();
							const scans = nodes.filter((node) => node["Node Type"].includes("Scan"));
							expect(scans).toHaveLength(1);
							const index = "resourceId" in filter ? RESOURCE_INDEX : TIME_INDEX;
							expect(scans[0]).toMatchObject({ "Node Type": "Index Scan", "Index Name": index });
							// Both ends of the range bound the scan, and so does a position: once by its own
							// comparison, and once more where PostgreSQL uses the front of the row comparison.
							const bounds = scans[0]?.["Index Cond"]?.match(/occurred_at [<>]=? /g);
							expect(bounds?.length).toBeGreaterThanOrEqual("after" in position ? 3 : 2);
							// Only rows of an equal instant are sorted, never the whole range.
							expect(nodes.map((node) => node["Node Type"])).toContain("Incremental Sort");
							expect(nodes.map((node) => node["Node Type"])).not.toContain("Sort");
							if (process.env.ROLEBOOK_PRINT_EVIDENCE)
								console.log(
									`${target.name}: ${order}, ${"resourceId" in filter ? "one resource" : "all resources"}, ${"after" in position ? "continuation" : "first page"}: ${nodes
										.map((node) =>
											[node["Node Type"], node["Index Name"]].filter(Boolean).join(" "),
										)
										.join(" > ")}`,
								);
						}
			}, 60_000);

			test("a failure of the driver reaches the caller unchanged", async () => {
				const failure = new Error("driver");
				const adapter = createPostgresSharingAdapter({
					executor: {
						query: () => Promise.reject(failure),
						transaction: () => Promise.reject(failure),
					},
					resource: {
						resourceType: "project",
						table: "project",
						tenantColumn: "tenant_id",
						idColumn: "id",
						resourceVersionColumn: "version",
						sharingTablePrefix: "project",
						resourceFromRow: (row) => trustedResource({ type: "project", id: String(row.id) }),
					},
					lockEligibleSubjects: async () => true,
				});
				const caught = await sharingAuditReader(adapter)
					?.read(request())
					.catch((error: unknown) => error);
				expect(caught).toBe(failure);
				expect(isSharingAuditReadError(caught)).toBe(false);
			});
		});

		test("a column collation that ignores case neither merges IDs nor changes the order", async () => {
			const world = await openWorld(target.open);
			try {
				await world.executor.query(
					"CREATE COLLATION ignore_case (provider = icu, locale = '@colStrength=secondary', deterministic = false)",
				);
				// Some ICU builds ignore the setting, and this test would then show nothing.
				expect(
					(await world.executor.query("SELECT 'A' = 'a' COLLATE ignore_case AS same")).rows,
				).toEqual([{ same: true }]);
				for (const column of ["tenant_id", "resource_id", "event_id"])
					await world.executor.query(
						`ALTER TABLE ${AUDIT} ALTER COLUMN ${column} TYPE text COLLATE ignore_case`,
					);
				const ids = ["project_B", "project_a", "project_b"];
				let events = 0;
				for (const tenantId of ["tenant_a", "Tenant_A"])
					await world.insert(
						// The primary key now also ignores case, so each row has its own event ID.
						ids.map((resourceId) =>
							auditContractRow({ tenantId, resourceId, eventId: `event_${++events}` }),
						),
					);
				const read = async (values: Partial<AuditReadRequest>) =>
					(await walk(world.reader, request({ limit: 1, ...values }))).map(
						(position) => position.resourceId,
					);
				expect(await read({})).toEqual(ids);
				expect(await read({ order: "desc" })).toEqual(ids.toReversed());
				expect(await read({ resourceId: "project_b" })).toEqual(["project_b"]);
				expect(await read({ tenantId: "TENANT_A" })).toEqual([]);
			} finally {
				await world.close();
			}
		}, 60_000);

		describe("with uuid key columns", () => {
			const ids: AuditReaderBranchIds = {
				tenantId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
				otherTenantIds: ["0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e"],
				resourceIds: [
					"10000000-0000-4000-8000-00000000000a",
					"a0000000-0000-4000-8000-000000000001",
					"f0000000-0000-4000-8000-000000000001",
				],
			};
			const { tenantId } = ids;
			const resourceId = ids.resourceIds[0] as string;
			let world: World;
			beforeAll(async () => {
				world = await openWorld(target.open, "uuid", "uuid");
			}, 60_000);
			afterAll(() => world?.close());

			test("every branch returns the reference reader's complete pages", async () => {
				const factory = {
					precision: "microsecond",
					async create() {
						await world.empty();
						return { reader: world.reader, insert: world.insert };
					},
				} as const;
				expect(await checkAuditReaderBranches(factory, ids)).toBeGreaterThan(50);
			}, 60_000);

			test("only the stored spelling names a tenant or a resource", async () => {
				await world.empty();
				await world.insert([auditContractRow({ tenantId, resourceId })]);
				const read = async (values: Partial<AuditReadRequest>) =>
					(await world.reader.read(request({ tenantId, ...values }))).rows.length;
				expect(await read({})).toBe(1);
				expect(await read({ resourceId })).toBe(1);
				const spellings = (id: string) => [
					id.toUpperCase(),
					`{${id}}`,
					id.replaceAll("-", ""),
					`${id} `,
					"not-a-uuid",
				];
				for (const spelling of spellings(tenantId)) {
					expect(await read({ tenantId: spelling })).toBe(0);
					expect(await read({ tenantId: spelling, resourceId })).toBe(0);
				}
				for (const spelling of spellings(resourceId))
					expect(await read({ resourceId: spelling })).toBe(0);
			});
		});

		describe("the time index", () => {
			let world: World;
			beforeAll(async () => {
				world = await openWorld(target.open);
			}, 60_000);
			afterAll(() => world?.close());

			const definition = async () =>
				(
					await world.executor.query(
						"SELECT indexdef, pg_get_expr(indpred, indrelid) AS predicate FROM pg_indexes JOIN pg_index ON indexrelid = to_regclass(indexname) WHERE schemaname = current_schema() AND indexname = $1",
						[TIME_INDEX],
					)
				).rows[0];

			test("has a step of its own that blocks writes but not reads", async () => {
				const names = world.steps.map((step) => step.name);
				const at = names.indexOf("project_rolebook_owner:audit-time-index");
				expect(names[at - 1]).toBe("project_rolebook_owner:audit-delivery-index");
				const step = world.steps[at] as World["steps"][number];
				await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
				const locks = await world.executor.transaction(
					{ isolationLevel: "serializable" },
					async (transaction) => {
						await transaction.query(step.sql);
						return (
							await transaction.query(
								`SELECT DISTINCT mode FROM pg_locks WHERE pid = pg_backend_pid() AND relation = '${AUDIT}'::regclass ORDER BY mode`,
							)
						).rows.map((row) => row.mode);
					},
				);
				expect(locks).toContain("ShareLock");
				expect(locks).not.toContain("AccessExclusiveLock");
				expect(locks).not.toContain("ShareRowExclusiveLock");
			});

			test("is added to an earlier install on a rerun, over all of its rows", async () => {
				await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
				expect(await definition()).toBeUndefined();
				await applyPostgresMigrations(world.executor, world.steps);
				const { indexdef, predicate } = (await definition()) as SqlRow;
				expect(indexdef).toEndWith("USING btree (tenant_id, occurred_at)");
				expect(predicate).toBeNull();
			}, 60_000);

			test("may be built first with CREATE INDEX CONCURRENTLY, but not with other keys", async () => {
				await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
				await world.executor.query(
					`CREATE INDEX CONCURRENTLY ${TIME_INDEX} ON ${AUDIT} (tenant_id, occurred_at)`,
				);
				const oid = async () =>
					(await world.executor.query("SELECT to_regclass($1)::oid::text AS oid", [TIME_INDEX]))
						.rows[0]?.oid;
				const built = await oid();
				await applyPostgresMigrations(world.executor, world.steps);
				expect(await oid()).toBe(built);

				await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
				await world.executor.query(`CREATE INDEX ${TIME_INDEX} ON ${AUDIT} (occurred_at)`);
				const refusal = await applyPostgresMigrations(world.executor, world.steps).catch(
					(error: Error) => error,
				);
				expect(String((refusal as Error).cause)).toContain(
					`incompatible required index ${TIME_INDEX}`,
				);
				await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
				await applyPostgresMigrations(world.executor, world.steps);
			}, 60_000);
		});
	});
