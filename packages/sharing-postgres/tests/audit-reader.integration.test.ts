/**
 * The internal audit reader on PostgreSQL: the shared contract, and what only this dialect can get
 * wrong. Every test runs on embedded PGlite. With ROLEBOOK_POSTGRES_TEST_URL set, every test runs
 * again on that server through each first-party executor. A test in a database of another encoding
 * also needs ROLEBOOK_POSTGRES_SETUP_URL, whose role creates it. This file prints neither URL.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { trustedResource } from "@rolebook/core";
import {
	type AuditReadPosition,
	type AuditReadRequest,
	isSharingAuditReadError,
	isUnsupportedAuditStore,
	type SharingAuditReader,
	sharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import { Client, Pool } from "pg";
import postgres from "postgres";
import {
	type AuditReaderBranchIds,
	checkAuditReaderBranches,
} from "../../sharing-testkit/runner/audit-reader-branches.js";
import {
	arrayReadableOnce,
	hostileRejections,
	malformedLengths,
	malformedResults,
	readableOnce,
	unawaitableAnswers,
	unhandledRejections,
	unreadableHex,
	unrulyThenables,
} from "../../sharing-testkit/runner/audit-reader-rejections.js";
import {
	type AuditContractRow,
	auditContractRow,
	auditReaderContract,
} from "../../sharing-testkit/runner/audit-reader.js";
import { refusalWithOlderSharing } from "../../sharing-testkit/runner/older-sharing.js";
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
import { postgresRequired, postgresTestUrl } from "./postgres-gate.js";

const TEXT_COLUMNS = [
	"tenantId",
	"resourceId",
	"eventId",
	"actorType",
	"actorId",
	"action",
	"subjectType",
	"subjectId",
	"invitationId",
	"fromTenantId",
	"toTenantId",
];
const AUDIT = "project_rolebook_audit";
const RESOURCE_INDEX = `${AUDIT}_resource_idx`;
const TIME_INDEX = `${AUDIT}_time_idx`;
const DAY = { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" };
const ORDERS = ["asc", "desc"] as const;

/**
 * Databases the reader refuses. `stored` holds the bytes of two IDs, and `reads` is the text that the
 * first of them converts to. Where `one` is true the second converts to the same text.
 */
const REFUSED = [
	{ encoding: "EUC_JP", stored: ["ade2", "8fa2f1"], reads: "\u2116", one: true },
	{ encoding: "EUC_JIS_2004", stored: ["abc4", "a9dcabdc"], reads: "\u00e6\u0300", one: true },
	{ encoding: "WIN1252", stored: ["e9", "80"], reads: "\u00e9", one: false },
	// The second is no UTF-8 at all.
	{ encoding: "SQL_ASCII", stored: ["c3a9", "e9"], reads: "\u00e9", one: false },
] as const;

/** Every encoding but UTF8 that a database can have, by the name PostgreSQL reports. */
const SERVER_ENCODINGS = [
	"SQL_ASCII",
	"MULE_INTERNAL",
	"KOI8R",
	"KOI8U",
	"EUC_CN",
	"EUC_JP",
	"EUC_JIS_2004",
	"EUC_KR",
	"EUC_TW",
	...[5, 6, 7, 8].map((part) => `ISO_8859_${part}`),
	...[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((part) => `LATIN${part}`),
	...[866, 874, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258].map((page) => `WIN${page}`),
];

/** The encodings that only a client can have. */
const CLIENT_ENCODINGS = ["BIG5", "GB18030", "GBK", "JOHAB", "SHIFT_JIS_2004", "SJIS", "UHC"];

/**
 * The refusal is one fixed message, with nothing of the database, a row or the request beside it.
 * It is marked as an unsupported store only when the database said that it has another encoding.
 */
function expectRefusal(caught: unknown, marked = true): void {
	expect(caught).toBeInstanceOf(Error);
	const { name, message, cause } = caught as Error;
	expect({ name, message, cause, own: Object.keys(caught as Error) }).toEqual({
		name: "Error",
		message: "The Sharing audit reader requires a UTF-8 PostgreSQL database",
		cause: undefined,
		own: [],
	});
	expect(isSharingAuditReadError(caught)).toBe(false);
	expect(isUnsupportedAuditStore(caught)).toBe(marked);
}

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

interface OpenOptions {
	/** Settings of every session. A value holds no space. */
	readonly settings?: Readonly<Record<string, string>>;
	/** A database of its own in this encoding, instead of the shared UTF-8 one. */
	readonly encoding?: string;
	/** The size of the pool: 2 by default. */
	readonly connections?: number;
}

const setupUrl = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim() || undefined;

/** The URL of the test database, or of a new one in `encoding`. */
async function serverDatabase(encoding: string | undefined) {
	const url = new URL(postgresTestUrl as string);
	if (encoding === undefined) return { url: url.toString(), drop: async () => undefined };
	const name = `audit_reader_${crypto.randomUUID().replaceAll("-", "")}`;
	const setup = new URL(setupUrl as string);
	// A parallel worker has a test server of its own, and the setup role exists on each.
	setup.host = url.host;
	const run = async (...statements: readonly string[]) => {
		const client = new Client({ connectionString: setup.toString() });
		await client.connect();
		try {
			for (const statement of statements) await client.query(statement);
		} finally {
			await client.end();
		}
	};
	await run(
		`CREATE DATABASE ${name} ENCODING '${encoding}' LOCALE 'C' TEMPLATE template0`,
		`GRANT CONNECT, CREATE ON DATABASE ${name} TO "${url.username}"`,
	);
	url.pathname = `/${name}`;
	return { url: url.toString(), drop: () => run(`DROP DATABASE ${name}`) };
}

/** A database whose sessions all work in the new schema `schema`. */
type Open = (schema: string, options?: OpenOptions) => Promise<Database>;

const TARGETS: readonly { readonly name: string; readonly server: boolean; open: Open }[] = [
	{
		name: "embedded PGlite",
		server: false,
		async open(schema, { settings = {}, encoding } = {}) {
			const database = new PGlite(
				encoding ? { initDbStartParams: [`--encoding=${encoding}`, "--locale=C"] } : {},
			);
			await database.exec(`CREATE SCHEMA ${schema}; SET search_path = ${schema}`);
			for (const setting of Object.entries(settings))
				await database.query("SELECT set_config($1, $2, false)", setting);
			return { executor: pgliteExecutor(database), close: () => database.close() };
		},
	},
	{
		name: "a server through createPgExecutor",
		server: true,
		async open(schema, { settings = {}, encoding, connections = 2 } = {}) {
			const { url, drop } = await serverDatabase(encoding);
			const pool = new Pool({
				max: connections,
				connectionTimeoutMillis: 2000,
				connectionString: url,
				options: Object.entries({ search_path: schema, ...settings })
					.map(([name, value]) => `-c ${name}=${value}`)
					.join(" "),
			});
			await pool.query(`CREATE SCHEMA ${schema}`);
			return {
				executor: createPgExecutor(pool),
				async close() {
					await pool.query(`DROP SCHEMA ${schema} CASCADE`);
					await pool.end();
					await drop();
				},
			};
		},
	},
	{
		name: "a server through createPostgresJsExecutor",
		server: true,
		async open(schema, { settings = {}, encoding, connections = 2 } = {}) {
			const { url, drop } = await serverDatabase(encoding);
			const client = postgres(url, {
				max: connections,
				onnotice: () => undefined,
				connection: { search_path: schema, ...settings },
			});
			await client.unsafe(`CREATE SCHEMA ${schema}`);
			return {
				executor: createPostgresJsExecutor(client),
				async close() {
					await client.unsafe(`DROP SCHEMA ${schema} CASCADE`);
					await client.end();
					await drop();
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
	open: Open,
	keyType: KeyType = "text",
	options: OpenOptions = {},
): Promise<World> {
	const schema = `audit_reader_${crypto.randomUUID().replaceAll("-", "")}`;
	const { executor, close } = await open(schema, options);
	const resource = {
		resourceType: "project",
		table: "project",
		hierarchyControl: { schema },
		tenantColumn: "tenant_id",
		idColumn: "id",
		tenantSqlType: keyType,
		resourceSqlType: keyType,
		resourceVersionColumn: "version",
		sharingTablePrefix: "project",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "project", id: String(row.id) }, [], {}),
	};
	await executor.query(
		`CREATE TABLE project (tenant_id ${keyType} NOT NULL, id ${keyType} NOT NULL, version text NOT NULL, PRIMARY KEY (tenant_id, id))`,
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

/** A reader over an executor that answers every call with `answer`. */
function readerOver(answer: () => Promise<never> | Promise<{ rows: SqlRow[]; rowCount: number }>) {
	return readerThrough({ query: answer, transaction: answer } as ParameterizedSqlExecutor);
}
function readerThrough(executor: ParameterizedSqlExecutor): SharingAuditReader {
	const adapter = createPostgresSharingAdapter({
		executor,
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
	return sharingAuditReader(adapter) as SharingAuditReader;
}

interface PlanNode {
	readonly "Node Type": string;
	readonly "Index Name"?: string;
	readonly "Index Cond"?: string;
	readonly "Plan Rows": number;
	readonly "Actual Loops"?: number;
	readonly Plans?: readonly PlanNode[];
}
async function explain(
	{ executor }: World,
	options: "" | "ANALYZE, ",
	sql: string,
	values: readonly SqlValue[],
): Promise<PlanNode> {
	const [row] = (await executor.query(`EXPLAIN (${options}FORMAT JSON) ${sql}`, values)).rows;
	const plan = row?.["QUERY PLAN"];
	const [root] = (typeof plan === "string" ? JSON.parse(plan) : plan) as [
		{ readonly Plan: PlanNode },
	];
	return root.Plan;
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

			test("the server spells the encodings as the reader expects them", async () => {
				const names = [...SERVER_ENCODINGS, ...CLIENT_ENCODINGS, "UTF8"];
				const { rows } = await world.executor.query(
					"SELECT pg_encoding_to_char(id) AS name FROM generate_series(0, 100) AS id WHERE pg_encoding_to_char(id) <> ''",
				);
				expect(rows.map((row) => String(row.name)).toSorted()).toEqual(names.toSorted());
			});

			test("an ID with a NUL names no row, and is not sent", async () => {
				await world.empty();
				await world.insert([auditContractRow({})]);
				world.sent.length = 0;
				for (const values of [{ tenantId: "tenant_a\0" }, { resourceId: "project_1\0" }])
					expect(await world.reader.read(request(values))).toEqual({
						rows: [],
						next: null,
						exhausted: true,
					});
				expect(world.sent).toHaveLength(2);
				const nul = ["tenant_a\0", "project_1\0"].flatMap((id) => [
					id,
					Buffer.from(id).toString("hex"),
				]);
				for (const { values } of world.sent)
					expect(values.filter((value) => nul.includes(String(value)))).toEqual([]);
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

			test("the order, the position and the answer all follow the UTF-8 bytes", async () => {
				// Both ends of every length of a UTF-8 sequence, prefixes, and IDs that UTF-16, a language
				// or Unicode normalization would order another way. No two are the same bytes.
				const ids = [
					..."\u0001!0AZaz\u007f\u0080\u00e9\u00ff\u07ff\u0800\ud7ff\ue000\uFEFF\uFF5E\uffff",
					"a\u0001",
					"aa",
					"a\u00e9",
					"e",
					"e\u0301",
					"\uFEFFa",
					"\u{10000}",
					"\u{1F600}",
					"\u{10ffff}",
				].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
				expect(new Set(ids).size).toBe(27);
				const pairs = await world.executor.query(
					`SELECT count(*)::text AS pairs, count(*) FILTER (WHERE
  (a.n < b.n) = (a.id COLLATE "C" < b.id COLLATE "C")
  AND (a.n < b.n) = (convert_to(a.id, 'UTF8') < convert_to(b.id, 'UTF8'))
  AND (a.n < b.n) = (encode(convert_to(a.id, 'UTF8'), 'hex') COLLATE "C" < encode(convert_to(b.id, 'UTF8'), 'hex') COLLATE "C")
)::text AS agreeing
FROM unnest(string_to_array($1::text, ',')) WITH ORDINALITY AS a (id, n), unnest(string_to_array($1::text, ',')) WITH ORDINALITY AS b (id, n)`,
					[ids.join()],
				);
				expect(pairs.rows).toEqual([{ pairs: "729", agreeing: "729" }]);

				await world.empty();
				const rows = ids.flatMap((id) => [
					{ resourceId: id, eventId: "event" },
					{ resourceId: "m", eventId: id },
				]);
				await world.insert(rows.map((row) => auditContractRow(row)));
				const bytes = ({ resourceId, eventId }: (typeof rows)[number]) =>
					Buffer.from(`${resourceId}\0${eventId}`);
				const expected = rows.toSorted((a, b) => Buffer.compare(bytes(a), bytes(b)));
				for (const order of ORDERS)
					for (const limit of [1, 100]) {
						const read = await walk(world.reader, request({ order, limit }));
						expect(read.map(({ resourceId, eventId }) => ({ resourceId, eventId }))).toEqual(
							order === "asc" ? expected : expected.toReversed(),
						);
					}
			}, 60_000);

			test("a leading byte order mark stays in every column and in a position", async () => {
				await world.empty();
				const mark = "\uFEFF";
				const marked = {
					resourceId: `${mark}project`,
					actorType: `${mark}user`,
					actorId: `${mark}owner`,
					invitationId: `${mark}invitation`,
				};
				const subject = { subjectType: `${mark}user`, subjectId: `${mark}viewer` };
				const rows = [
					auditContractRow({ ...marked, ...subject, eventId: "event" }),
					auditContractRow({
						...marked,
						eventId: `${mark}event`,
						action: "resource.moved",
						subjectType: null,
						subjectId: null,
						fromTenantId: "tenant_a",
						toTenantId: `${mark}tenant_a`,
					}),
					auditContractRow({
						...marked,
						eventId: `${mark}event_2`,
						action: "resource.moved",
						subjectType: null,
						subjectId: null,
						fromTenantId: `${mark}tenant_a`,
						toTenantId: "tenant_a",
					}),
					auditContractRow({
						...marked,
						...subject,
						eventId: `${mark}event_3`,
						fromTenantId: `${mark}tenant_a`,
						toTenantId: `${mark}tenant_b`,
					}),
				];
				await world.insert(rows);
				// What each ID would turn into without its mark.
				await world.insert([
					auditContractRow({ resourceId: "project", eventId: "event" }),
					auditContractRow({ ...marked, tenantId: `${mark}tenant_a`, eventId: "event" }),
				]);
				const { resourceId } = marked;
				for (const order of ORDERS)
					for (const [filter, before] of [
						[{ resourceId }, []],
						[{}, [{ resourceId: "project", eventId: "event" }]],
					] as const) {
						const expected = [...before, ...rows].map((row) => ({
							occurredAt: auditContractRow({}).occurredAt,
							resourceId: row.resourceId,
							eventId: row.eventId,
						}));
						if (order === "desc") expected.reverse();
						expect(await walk(world.reader, request({ order, limit: 1, ...filter }))).toEqual(
							expected,
						);
					}
				const page = await world.reader.read(request({ resourceId }));
				expect(page.rows.map((row) => row.otherTenantIds)).toEqual([
					[],
					[`${mark}tenant_a`],
					[`${mark}tenant_a`],
					[`${mark}tenant_a`, `${mark}tenant_b`],
				]);
				for (const [index, row] of rows.entries())
					expect(page.rows[index]?.event).toMatchObject({
						resourceId,
						actor: { type: row.actorType, id: row.actorId },
						invitationId: row.invitationId as string,
						...(row.subjectId === null
							? {}
							: { subject: { type: row.subjectType as string, id: row.subjectId } }),
						...(row.fromTenantId === null
							? {}
							: { fromTenantId: row.fromTenantId, toTenantId: row.toTenantId as string }),
					});
				const other = await world.reader.read(request({ tenantId: `${mark}tenant_a` }));
				expect(other.rows.map((row) => row.event.tenantId)).toEqual([`${mark}tenant_a`]);
			});

			test("a position whose ID holds a NUL lies right after the ID before the NUL", async () => {
				await world.empty();
				const rows = [
					["project_1", "event_1"],
					["project_1", "event_1\u0001"],
					["project_1", "event_10"],
					["project_1\u0001", "event_1"],
					["project_10", "event_1"],
				] as const;
				for (const tenantId of ["tenant_a", "tenant_b"])
					await world.insert(
						rows.map(([resourceId, eventId]) =>
							auditContractRow({ tenantId, resourceId, eventId }),
						),
					);
				world.sent.length = 0;
				for (const [filter, id, split] of [
					[{}, { resourceId: "project_1\0", eventId: "event_1" }, 3],
					[{}, { resourceId: "project_1\0z", eventId: "event_1\0" }, 3],
					[{}, { resourceId: "project_1", eventId: "event_1\0" }, 1],
					[{ resourceId: "project_1" }, { resourceId: "project_1", eventId: "event_1\0z" }, 1],
				] as const) {
					const selected = "resourceId" in filter ? rows.slice(0, 3) : rows;
					const after = { occurredAt: auditContractRow({}).occurredAt, ...id };
					for (const [order, expected] of [
						["asc", selected.slice(split)],
						["desc", selected.slice(0, split).toReversed()],
					] as const) {
						const page = await world.reader.read(request({ order, after, ...filter }));
						expect(
							page.rows.map(({ position }) => [position.resourceId, position.eventId]),
						).toEqual(expected.map((row) => [...row]));
						expect(page.rows.every((row) => row.event.tenantId === "tenant_a")).toBe(true);
					}
				}
				for (const { values } of world.sent) expect(values.join()).not.toContain("\0");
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
					return planNodes(await explain(world, "", sql, values));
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
							expect((await world.reader.read(request(input))).rows).toHaveLength(20);
							const nodes = await explained();
							const scans = nodes.filter((node) => node["Node Type"].includes("Scan"));
							expect(scans).toHaveLength(1);
							const index = "resourceId" in filter ? RESOURCE_INDEX : TIME_INDEX;
							expect(scans[0]).toMatchObject({ "Node Type": "Index Scan", "Index Name": index });
							// Both ends of the range bound the scan, and so does a position: once by its own
							// comparison, and once more where PostgreSQL uses the front of the row comparison.
							const bounds = scans[0]?.["Index Cond"]?.match(/occurred_at [<>]=? /g);
							expect(bounds?.length).toBeGreaterThanOrEqual("after" in position ? 3 : 2);
							// The IDs bound it as well: a comparison in another collation than the index's cannot.
							expect(scans[0]?.["Index Cond"]).toMatch(/\btenant_id = /);
							if ("resourceId" in filter)
								expect(scans[0]?.["Index Cond"]).toMatch(/\bresource_id = /);
							// Only rows of an equal instant are sorted, never the whole range. What is sorted above
							// the limit is the page.
							const types = nodes.map((node) => node["Node Type"]);
							const page = types.indexOf("Limit");
							expect(nodes[page]?.["Plan Rows"]).toBe(21);
							expect(types.slice(0, page)).toEqual(["Sort", "Nested Loop", "Result"]);
							expect(types.slice(page)).toContain("Incremental Sort");
							expect(types.slice(page)).not.toContain("Sort");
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
		});

		for (const [TimeZone, DateStyle] of [
			["America/New_York", "SQL,DMY"],
			["Pacific/Chatham", "German,DMY"],
		] as const)
			test(`a session in ${TimeZone} with the date style ${DateStyle} reads the same instants`, async () => {
				const world = await openWorld(target.open, "text", { settings: { TimeZone, DateStyle } });
				try {
					expect(
						(
							await world.executor.query(
								"SELECT current_setting('TimeZone') AS zone, replace(current_setting('DateStyle'), ' ', '') AS style",
							)
						).rows,
					).toEqual([{ zone: TimeZone, style: DateStyle }]);
					// In New York the clock shows 01:30 twice that night.
					const instants = [
						"2026-11-01T05:30:00.123456Z",
						"2026-11-01T06:30:00.123455Z",
						"2026-11-01T06:30:00.123456Z",
						"2026-11-01T06:30:00.123457Z",
					];
					await world.insert(
						instants.map((occurredAt, index) =>
							auditContractRow({ occurredAt, eventId: `event_${index}` }),
						),
					);
					const range = { from: instants[0] as string, to: instants[3] as string };
					for (const order of ORDERS)
						for (const filter of [{}, { resourceId: "project_1" }]) {
							const input = request({ range, order, limit: 1, ...filter });
							const expected = instants.slice(0, 3);
							expect((await walk(world.reader, input)).map((row) => row.occurredAt)).toEqual(
								order === "asc" ? expected : expected.toReversed(),
							);
						}
					const late = request({
						range: { from: instants[1] as string, to: instants[2] as string },
					});
					expect((await walk(world.reader, late)).map((row) => row.occurredAt)).toEqual([
						instants[1] as string,
					]);
				} finally {
					await world.close();
				}
			}, 60_000);

		test("the client encoding of the session changes nothing", async () => {
			const world = await openWorld(target.open, "text", { connections: 1 });
			try {
				const tenantId = "t\u00e9nant";
				const ids = ["\u00e9", "\uFEFF\u00e9", "\u{1F600}"];
				for (const tenant of [tenantId, "t\u00c3\u00a9nant"])
					await world.insert(
						ids.map((id) =>
							auditContractRow({ tenantId: tenant, resourceId: id, eventId: id, actorId: id }),
						),
					);
				const read = async () => {
					const pages = [];
					for (const order of ORDERS)
						for (const filter of [{}, { resourceId: "\u{1F600}" }, { resourceId: "absent" }]) {
							const input = request({ tenantId, order, limit: 1, ...filter });
							pages.push(await world.reader.read(input), await walk(world.reader, input));
						}
					return pages;
				};
				const expected = await read();
				// LATIN1 has no such emoji, and reads the bytes of any other ID here as another ID. PGlite
				// cannot convert between encodings, and SQL_ASCII needs no conversion.
				const encoding = target.server ? "LATIN1" : "SQL_ASCII";
				await world.executor.query(`SET client_encoding = '${encoding}'`);
				expect(await read()).toEqual(expected);
				expect(
					(await world.executor.query("SELECT current_setting('client_encoding') AS name")).rows,
				).toEqual([{ name: encoding }]);
			} finally {
				await world.close();
			}
		}, 60_000);

		describe.skipIf(target.server && !setupUrl && !postgresRequired)("refuses", () => {
			for (const { encoding, stored, reads, one } of REFUSED.filter(
				// PGlite cannot convert between encodings, so no other of these works there.
				({ encoding }) => target.server || encoding === "SQL_ASCII",
			))
				test(`a database in ${encoding}, whether or not a row matches`, async () => {
					const world = await openWorld(target.open, "text", { encoding });
					try {
						expect(
							(
								await world.executor.query(
									"SELECT current_setting('server_encoding') AS name, a <> b AS two, CASE WHEN $3::boolean THEN convert_to(a, 'UTF8') = convert_to(b, 'UTF8') END AS one FROM (SELECT convert_from(decode($1::text, 'hex'), getdatabaseencoding()) AS a, convert_from(decode($2::text, 'hex'), getdatabaseencoding()) AS b) AS ids",
									[...stored, one],
								)
							).rows,
						).toEqual([{ name: encoding, two: true, one: one || null }]);
						await world.insert([
							// Between the two tenants. Read as one, it would name no other tenant.
							auditContractRow({
								tenantId: "id_0",
								resourceId: "id_0",
								action: "resource.moved",
								subjectType: null,
								subjectId: null,
								fromTenantId: "id_0",
								toTenantId: "id_1",
							}),
							// Two events, and two resources, that would have one position.
							...["id_0", "id_1"].flatMap((id) => [
								auditContractRow({ tenantId: "id_0", resourceId: "project", eventId: id }),
								auditContractRow({ tenantId: "id_0", resourceId: id, eventId: "event" }),
							]),
							auditContractRow({ tenantId: "id_0", eventId: "actor", actorId: "id_1" }),
							auditContractRow({ tenantId: "id_1" }),
						]);
						const columns = ["tenant", "resource", "event", "actor", "from_tenant", "to_tenant"];
						for (const column of columns.map((name) => `${name}_id`))
							for (const [index, bytes] of stored.entries())
								await world.executor.query(
									`UPDATE ${AUDIT} SET ${column} = convert_from(decode($1::text, 'hex'), getdatabaseencoding()) WHERE ${column} = $2::text`,
									[bytes, `id_${index}`],
								);
						// PostgreSQL does not even start the scan, so no stored byte can decide the outcome.
						expectRefusal(
							await world.reader
								.read(request({ tenantId: reads }))
								.catch((error: unknown) => error),
						);
						const { sql, values } = world.sent.at(-1) as World["sent"][number];
						const scans = planNodes(await explain(world, "ANALYZE, ", sql, values)).filter((node) =>
							node["Node Type"].includes("Scan"),
						);
						expect(scans.map((node) => node["Actual Loops"])).toEqual([0]);
						const { occurredAt } = auditContractRow({});
						for (const matching of [true, false]) {
							if (!matching) await world.empty();
							for (const tenantId of [reads, "absent", "\u{1F600}", "nul\0"])
								for (const order of ORDERS)
									for (const filter of [{}, { resourceId: reads }, { resourceId: "\u{1F600}" }])
										for (const eventId of [undefined, reads, "nul\0"]) {
											const at = { occurredAt, resourceId: "project", ...filter };
											const after = eventId === undefined ? {} : { after: { ...at, eventId } };
											world.sent.length = 0;
											expectRefusal(
												await world.reader
													.read(request({ tenantId, order, limit: 1, ...filter, ...after }))
													.catch((error: unknown) => error),
											);
											expect(world.sent).toHaveLength(1);
										}
						}
					} finally {
						await world.close();
					}
				}, 60_000);

			test("a database in SQL_ASCII with uuid key columns", async () => {
				const world = await openWorld(target.open, "uuid", { encoding: "SQL_ASCII" });
				try {
					const tenantId = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
					await world.insert([auditContractRow({ tenantId, resourceId: tenantId })]);
					for (const values of [
						{ tenantId },
						{ tenantId, resourceId: tenantId },
						{ tenantId: tenantId.toUpperCase() },
						{ tenantId: "not-a-uuid" },
					])
						expectRefusal(
							await world.reader.read(request(values)).catch((error: unknown) => error),
						);
				} finally {
					await world.close();
				}
			}, 60_000);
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
				// A page of one row reads two. Ignoring case, neither end's two hold the row that is next by
				// bytes, so an answer sorted only after the limit would not hide a wrong order before it.
				const ids = ["project_C", "project_D", "project_a", "project_b", "project_c"];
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
				expect(await read({ resourceId: "project_c" })).toEqual(["project_c"]);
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
				world = await openWorld(target.open, "uuid");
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

			test("is not needed to read an earlier install, which gets it on a rerun", async () => {
				await world.empty();
				await world.insert(
					["tenant_a", "tenant_b"].flatMap((tenantId) =>
						Array.from({ length: 12 }, (_, index) =>
							auditContractRow({
								tenantId,
								resourceId: `project_${index % 2}`,
								eventId: `event_${(index * 5) % 12}`,
								occurredAt: `2026-01-02T03:04:05.12345${index % 3}Z`,
								// History from before incarnations and delivery positions existed.
								incarnationId: null,
								hasDeliveryPosition: false,
							}),
						),
					),
				);
				const read = async () => {
					const streams: (readonly AuditReadPosition[])[] = [];
					for (const order of ORDERS)
						for (const filter of [{}, { resourceId: "project_1" }])
							streams.push(await walk(world.reader, request({ order, limit: 1, ...filter })));
					return streams;
				};
				const expected = await read();
				expect(expected.map((stream) => stream.length)).toEqual([12, 6, 12, 6]);
				await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
				expect(await definition()).toBeUndefined();
				expect(await read()).toEqual(expected);
				for (const _run of ["adds the index", "changes nothing"]) {
					await applyPostgresMigrations(world.executor, world.steps);
					const { indexdef, predicate } = (await definition()) as SqlRow;
					expect(indexdef).toEndWith("USING btree (tenant_id, occurred_at)");
					// Over every row, history included.
					expect(predicate).toBeNull();
					expect(await read()).toEqual(expected);
				}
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

describe("the audit reader on PostgreSQL", () => {
	/** What the statement answers for one audit row, with `values` in place of its own. */
	const answer = (values: Readonly<Record<string, unknown>>): SqlRow => {
		const row = auditContractRow({
			invitationId: "invitation",
			fromTenantId: "tenant_a",
			toTenantId: "tenant_a",
		});
		const stored = Object.entries(row)
			.filter(([name]) => TEXT_COLUMNS.includes(name))
			.map(([name, value]) => [name, Buffer.from(String(value)).toString("hex")]);
		expect(stored).toHaveLength(TEXT_COLUMNS.length);
		const { occurredAt } = row;
		return { encoding: "UTF8", stored: true, occurredAt, ...Object.fromEntries(stored), ...values };
	};
	const answering = (...rows: SqlRow[]) =>
		readerOver(async () => ({ rows, rowCount: rows.length }));

	test("a value that is not whole hex of UTF-8 text fails the page", async () => {
		expect((await answering(answer({})).read(request())).rows[0]?.otherTenantIds).toEqual([]);
		for (const column of TEXT_COLUMNS)
			for (const [name, value] of unreadableHex(String(answer({})[column]))) {
				const caught = await answering(answer({ [column]: value }))
					.read(request())
					.catch((error: unknown) => error);
				expect([column, name, isSharingAuditReadError(caught) && caught.code]).toEqual([
					column,
					name,
					column === "tenantId" ? "READER_CONTRACT" : "INVALID_AUDIT_ROW",
				]);
			}
	});

	test("an answer that does not say UTF-8 in every row is refused", async () => {
		const empty = { encoding: "UTF8", stored: null, occurredAt: null };
		const named = (encoding: unknown) => [{ ...empty, encoding }];
		expect((await answering(empty).read(request())).rows).toEqual([]);
		for (const rows of [
			[],
			[{ ...empty, encoding: null }],
			[{ stored: null }],
			[answer({}), answer({ encoding: undefined })],
			// Not how PostgreSQL reports another encoding of a database. UNICODE is an alias of UTF8.
			...["UNICODE", "NOT_AN_ENCODING", ...CLIENT_ENCODINGS, "euc_jp", "utf8", "UTF-8"].map(named),
			...["", "SQL_ASCII\n", " LATIN1", 6, true, ["SQL_ASCII"]].map(named),
			// In another encoding the statement answers with one row, and no audit row in it.
			[answer({ encoding: "EUC_JP" })],
			[{ encoding: "EUC_JP" }],
			[answer({}), answer({ encoding: "EUC_JP" })],
			[
				{ ...empty, encoding: "EUC_JP" },
				{ ...empty, encoding: "EUC_JP" },
			],
			[{ ...empty, encoding: "EUC_JP" }, empty],
			[empty, { ...empty, encoding: "EUC_JP" }],
		] as SqlRow[][])
			expectRefusal(
				await answering(...rows)
					.read(request())
					.catch((error: unknown) => error),
				false,
			);
	});

	test("the answer of a database in another encoding marks the refusal, through each executor", async () => {
		expect(SERVER_ENCODINGS).toHaveLength(34);
		for (const encoding of SERVER_ENCODINGS) {
			const rows = [{ encoding, stored: null, occurredAt: null }];
			const query = async () => ({ rows, rowCount: 1 });
			const client = { query, release: () => undefined };
			const unsafe = async () => rows;
			for (const reader of [
				answering(...rows),
				readerThrough(createPgExecutor({ connect: async () => client } as never)),
				readerThrough(createPostgresJsExecutor({ unsafe, begin: unsafe, array: unsafe } as never)),
			])
				expectRefusal(await reader.read(request()).catch((error: unknown) => error));
		}
	});

	test("one read of each value decides, whatever a second read would give", async () => {
		const empty = { encoding: "UTF8", stored: null, occurredAt: null };
		const fail = () => {
			throw new Error("sentinel");
		};
		const read = async (row: SqlRow, column: string, first: () => unknown) => {
			const once = readableOnce(row, column, first);
			const caught = await answering(once.row as SqlRow)
				.read(request())
				.then(
					(page) => page.rows,
					(error: unknown) => error,
				);
			expect(once.reads()).toBe(1);
			return caught;
		};
		expect(await read(empty, "encoding", () => "UTF8")).toEqual([]);
		expect(await read(empty, "stored", () => null)).toEqual([]);
		expect(await read(answer({}), "encoding", () => "UTF8")).toHaveLength(1);
		expect(await read(answer({}), "stored", () => true)).toHaveLength(1);
		expectRefusal(await read(empty, "encoding", () => "EUC_JP"));
		expectRefusal(await read({ ...empty, encoding: "EUC_JP" }, "stored", () => null));
		expectRefusal(await read(empty, "encoding", () => null), false);
		// A value that cannot be read confirms nothing, and what reading it throws goes nowhere.
		expectRefusal(await read(empty, "encoding", fail), false);
		expectRefusal(await read(empty, "stored", fail), false);
		expectRefusal(await read({ ...empty, encoding: "EUC_JP" }, "stored", fail), false);
	});

	test("a column that cannot be read after the encoding refuses the page without the mark", async () => {
		for (const column of ["occurredAt", ...TEXT_COLUMNS]) {
			const broken = Object.defineProperty(answer({}), column, {
				get() {
					throw new Error("sentinel");
				},
			});
			for (const rows of [[broken], [answer({}), broken]])
				expectRefusal(
					await answering(...rows)
						.read(request())
						.catch((error: unknown) => error),
					false,
				);
		}
	});

	test("an answer that cannot be awaited is refused without the mark", async () => {
		const empty = { encoding: "UTF8", stored: null, occurredAt: null };
		for (const row of [empty, { ...empty, encoding: "EUC_JP" }, answer({})])
			for (const [name, unawaitable] of unawaitableAnswers({ rows: [row], rowCount: 1 })) {
				const caught = await readerOver((() => unawaitable) as never)
					.read(request())
					.catch((error: unknown) => error);
				expect([name, caught instanceof Error]).toEqual([name, true]);
				expectRefusal(caught, false);
			}
	});

	test("a plain result and a thenable are awaited as before", async () => {
		const result = { rows: [answer({})], rowCount: 1 };
		const { promise, resolve } = Promise.withResolvers<typeof result>();
		resolve(result);
		// oxlint-disable-next-line unicorn/no-thenable -- a query object of a driver is one.
		for (const given of [result, promise, { then: promise.then.bind(promise) }])
			expect((await readerOver((() => given) as never).read(request())).rows).toHaveLength(1);
	});

	test("a thenable that settles twice or throws gives its first settlement", async () => {
		const unruly = unrulyThenables({ rows: [answer({})], rowCount: 1 });
		const unhandled = await unhandledRejections(async () => {
			for (const { name, answer: given, error } of unruly) {
				const read = await readerOver((() => given) as never)
					.read(request())
					.then(
						({ rows }) => ({ rows: rows.length }),
						(caught: unknown) => ({ unchanged: caught === error }),
					);
				expect([name, read]).toEqual([name, error ? { unchanged: true } : { rows: 1 }]);
			}
		});
		expect(unhandled).toEqual([]);
		for (const { name, ignored } of unruly) expect([name, ignored()]).toEqual([name, 0]);
	});

	/** What a read gives for exactly this result: a copy of its rows would hide what is wrong. */
	const outcome = (result: unknown) =>
		readerOver(async () => result as never)
			.read(request())
			.then(
				(page) => page.rows.map((row) => row.position.eventId),
				(error: unknown) => error,
			);

	test("a result without an array of rows is refused without the mark", async () => {
		const empty = { encoding: "UTF8", stored: null, occurredAt: null };
		for (const row of [empty, { ...empty, encoding: "EUC_JP" }, answer({})])
			for (const [name, result] of malformedResults(row)) {
				const caught = await outcome(result);
				expect([name, caught instanceof Error]).toEqual([name, true]);
				expectRefusal(caught, false);
			}
	});

	test("the rows it checks are the rows it returns, each read once by its index", async () => {
		const empty = { encoding: "UTF8", stored: null, occurredAt: null };
		const other = { ...empty, encoding: "EUC_JP" };
		// Neither the iterator nor the methods of the executor's array decide what it holds.
		for (const [first, second] of [
			[empty, other],
			[other, empty],
			[answer({}), other],
		] as const)
			for (const yielded of [first, second]) {
				const rows = Object.assign([first, second], {
					[Symbol.iterator]: () => [yielded].values(),
					map: () => [],
				});
				expectRefusal(await outcome({ rows }), false);
			}
		// A length that shrinks between two reads.
		for (const pair of [
			[empty, other],
			[other, empty],
		]) {
			const lengths = [2, 1];
			const rows = new Proxy(pair, {
				get: (own, key) => (key === "length" ? (lengths.shift() ?? 1) : Reflect.get(own, key)),
			});
			expectRefusal(await outcome({ rows }), false);
		}
		for (const [stored, events] of [
			[[empty], []],
			[[answer({ eventId: "6131" })], ["a1"]],
			[
				[answer({ eventId: "6131" }), answer({ eventId: "6132" })],
				["a1", "a2"],
			],
		] as const) {
			const once = arrayReadableOnce<SqlRow>(stored);
			const result = readableOnce({}, "rows", () => once.rows);
			expect(await outcome(result.row)).toEqual(events);
			expect(result.reads()).toBe(1);
			expect(once.reads).toEqual(["length", ...stored.keys()].map(String));
		}
		// A second read of the index would return a row whose encoding nothing had checked.
		const held = [answer({ eventId: "6131" }), answer({ eventId: "6132", encoding: "EUC_JP" })];
		const rows = Object.defineProperty([] as SqlRow[], 0, { get: () => held.shift() });
		expect(await outcome({ rows })).toEqual(["a1"]);
	});

	test("an array whose length is no array length is refused without the mark, and not read", async () => {
		const empty = { encoding: "UTF8", stored: null, occurredAt: null };
		const other = { ...empty, encoding: "EUC_JP" };
		for (const held of [
			[empty],
			[other],
			[answer({})],
			[empty, other],
			[other, empty],
			[answer({}), other],
			[answer({}), answer({})],
		])
			for (const { name, rows, reads, coerced } of malformedLengths(held)) {
				const caught = await outcome({ rows });
				expect([name, caught instanceof Error, reads, coerced()]).toEqual([
					name,
					true,
					["length"],
					0,
				]);
				expectRefusal(caught, false);
			}
	});

	test("an older Sharing without the mark gets the same refusal, unmarked", () => {
		expect(
			refusalWithOlderSharing(new URL("./audit-reader-older-sharing.ts", import.meta.url)),
		).toEqual({
			mark: "undefined",
			name: "Error",
			message: "The Sharing audit reader requires a UTF-8 PostgreSQL database",
			marked: false,
		});
	});

	test("a rejection of the driver reaches the caller unchanged, whatever it is", async () => {
		for (const [name, failure] of hostileRejections()) {
			const reject = () => Promise.reject(failure);
			const client = { query: reject, release: () => undefined };
			for (const reader of [
				readerOver(reject),
				readerThrough(createPgExecutor({ connect: async () => client } as never)),
				readerThrough(
					createPostgresJsExecutor({ unsafe: reject, begin: reject, array: reject } as never),
				),
			]) {
				const caught = await reader.read(request()).then(
					() => undefined,
					// Boxed: a promise that resolved to the value itself would look for its `then`.
					(error: unknown) => ({ error }),
				);
				expect([name, caught !== undefined && caught.error === failure]).toEqual([name, true]);
				expect(isSharingAuditReadError(caught?.error)).toBe(false);
			}
		}
	});
});
