/**
 * The internal audit reader on SQLite: the shared contract through every first-party executor and
 * driver, and what only this dialect can get wrong. audit-reader.node.mjs checks the drivers on Node.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createClient } from "@libsql/client";
import {
	type AuditReadPosition,
	type AuditReadRequest,
	isSharingAuditReadError,
	isUnsupportedAuditStore,
	type SharingAuditReader,
	sharingAuditReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import { checkAuditReaderBranches } from "../../sharing-testkit/runner/audit-reader-branches.js";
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
import { createBunSqliteQueryExecutor } from "../src/bun-query.js";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	applyResourceSharingMigrations,
	createSqliteSharingAdapter,
	type ParameterizedSqliteExecutor,
	type SqlValue,
} from "../src/index.js";
import { createLibsqlExecutor } from "../src/libsql.js";
import { betterSqliteHandle, nodeSqliteHandle } from "./fixtures/executor-ownership.mjs";
import { APPLICATION_SCHEMA, resource, temporaryDirectory } from "./support.js";

const BetterSqlite = createRequire(import.meta.url)("better-sqlite3") as new (
	path: string,
	options: { readonly timeout: number },
) => object;

const AUDIT = "project_rolebook_audit";
const TIME_INDEX = `${AUDIT}_time_idx`;
const DAY = { from: "2026-01-02T00:00:00Z", to: "2026-01-03T00:00:00Z" };
const ORDERS = ["asc", "desc"] as const;

type Executor = ParameterizedSqliteExecutor & { close(): unknown };

const EXECUTORS: readonly {
	readonly name: string;
	/** Whether it opens a UTF-8 database only. */
	readonly utf8Only?: boolean;
	open(file: string): Executor;
}[] = [
	{ name: "createBunSqliteExecutor(path)", open: (file) => createBunSqliteExecutor(file) },
	{
		name: "createBunSqliteQueryExecutor",
		utf8Only: true,
		open: (filename) => createBunSqliteQueryExecutor({ filename }),
	},
	{
		name: "createLibsqlExecutor",
		open: (file) => createLibsqlExecutor(() => createClient({ url: `file:${file}` })),
	},
	{
		name: "better-sqlite3 through a factory",
		open: (file) =>
			createBunSqliteExecutor(
				() => betterSqliteHandle(new BetterSqlite(file, { timeout: 0 })) as never,
			),
	},
	{
		name: "node:sqlite through a factory",
		open: (file) =>
			createBunSqliteExecutor(() => nodeSqliteHandle(new DatabaseSync(file)) as never),
	},
];

/** SQL for exactly these bytes as text: a driver may change a bound string. */
const textLiteral = (value: string | Uint8Array | null) =>
	value === null ? "NULL" : `CAST(X'${Buffer.from(value as string).toString("hex")}' AS TEXT)`;

interface World {
	readonly executor: Executor;
	readonly reader: SharingAuditReader;
	/** The same, through an executor that records. The others use the first-party executor as it is. */
	readonly recorded: SharingAuditReader;
	/** The page statements that `recorded` sent, with their parameters. */
	readonly sent: { readonly sql: string; readonly values: readonly SqlValue[] }[];
	insert(rows: readonly AuditContractRow[]): Promise<void>;
	close(): Promise<void>;
}

async function openWorld(
	open: (file: string) => Executor = EXECUTORS[0]?.open as never,
	encoding = "UTF-8",
): Promise<World> {
	const directory = temporaryDirectory();
	const file = join(directory.path, "app.db");
	// Both persist in the file, the encoding from the first table on.
	const created = new Database(file, { create: true });
	created.exec(
		`PRAGMA encoding = '${encoding}'; CREATE TABLE fixed (id); DROP TABLE fixed; PRAGMA journal_mode = WAL;`,
	);
	created.close();
	const executor = open(file);
	for (const statement of APPLICATION_SCHEMA) await executor.query(statement);
	await applyResourceSharingMigrations(executor, resource);
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
	});
	const sent: World["sent"] = [];
	const transaction = executor.transaction.bind(executor);
	const recording = createSqliteSharingAdapter({
		executor: {
			query: (sql, values) => executor.query(sql, values),
			transaction: (options, operation) =>
				transaction(options, (tx) =>
					operation({
						query: (sql, values = []) => {
							if (sql.includes(AUDIT)) sent.push({ sql, values });
							return tx.query(sql, values);
						},
						transaction: (inner, run) => tx.transaction(inner, run),
					}),
				),
		},
		resource,
		lockEligibleSubjects: async () => true,
	});
	let sequence = 0;
	return {
		executor,
		sent,
		reader: sharingAuditReader(adapter) as SharingAuditReader,
		recorded: sharingAuditReader(recording) as SharingAuditReader,
		async insert(rows) {
			for (const row of rows) {
				const columns: readonly (readonly [string, string])[] = [
					["tenant_id", textLiteral(row.tenantId)],
					["resource_id", textLiteral(row.resourceId)],
					["event_id", textLiteral(row.eventId)],
					["actor_type", textLiteral(row.actorType)],
					["actor_id", textLiteral(row.actorId)],
					["action", textLiteral(row.action)],
					["subject_type", textLiteral(row.subjectType)],
					["subject_id", textLiteral(row.subjectId)],
					["invitation_id", textLiteral(row.invitationId)],
					["from_tenant_id", textLiteral(row.fromTenantId)],
					["to_tenant_id", textLiteral(row.toTenantId)],
					["idempotency_key", textLiteral(row.idempotencyKey)],
					["incarnation_id", textLiteral(row.incarnationId)],
					["source", textLiteral(row.source)],
					["plan_digest", textLiteral(row.planDigest)],
					["lineage_direct", textLiteral(row.lineageDirect)],
					["lineage_witness", textLiteral(row.lineageWitness)],
					["occurred_at", String(Date.parse(row.occurredAt))],
					["delivery_seq", row.hasDeliveryPosition ? String(++sequence) : "NULL"],
				];
				await executor.query(
					`INSERT INTO ${AUDIT} (${columns.map(([name]) => name).join(", ")}) VALUES (${columns.map(([, value]) => value).join(", ")})`,
				);
			}
		},
		async close() {
			await executor.close();
			directory.dispose();
		},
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

function readerThrough(
	executor: Pick<ParameterizedSqliteExecutor, "query" | "transaction">,
): SharingAuditReader {
	const adapter = createSqliteSharingAdapter({
		executor,
		resource,
		lockEligibleSubjects: async () => true,
	});
	return sharingAuditReader(adapter) as SharingAuditReader;
}

/** The columns that the reader selects as hex. */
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

/** The refusal, marked as an unsupported store only when the database said that it is UTF-16. */
function expectRefusal(caught: unknown, marked = true): void {
	expect(caught).toBeInstanceOf(Error);
	const { name, message, cause } = caught as Error;
	expect({ name, message, cause, own: Object.keys(caught as Error) }).toEqual({
		name: "Error",
		message: "The Sharing audit reader requires a UTF-8 SQLite database",
		cause: undefined,
		own: [],
	});
	expect(isSharingAuditReadError(caught)).toBe(false);
	expect(isUnsupportedAuditStore(caught)).toBe(marked);
}

/** Every rejection must reach the caller as it is, after one attempt. */
async function checkRejections(
	open: (reject: () => Promise<never>) => ParameterizedSqliteExecutor,
): Promise<void> {
	for (const [name, failure] of hostileRejections()) {
		let attempts = 0;
		const reader = readerThrough(
			open(() => {
				attempts += 1;
				return Promise.reject(failure);
			}),
		);
		const caught = await reader.read(request()).then(
			() => undefined,
			// Boxed: a promise that resolved to the value itself would look for its `then`.
			(error: unknown) => ({ error }),
		);
		expect([name, caught !== undefined && caught.error === failure, attempts]).toEqual([
			name,
			true,
			1,
		]);
		expect(isSharingAuditReadError(caught?.error)).toBe(false);
	}
}

for (const { name, open, utf8Only = false } of EXECUTORS)
	describe(`the audit reader through ${name}`, () => {
		let world: World;
		beforeAll(async () => {
			world = await openWorld(open);
		});
		afterAll(() => world?.close());

		const factory = {
			precision: "millisecond",
			async create() {
				await world.executor.query(`DELETE FROM ${AUDIT}`);
				return { reader: world.reader, insert: world.insert };
			},
		} as const;
		for (const contract of auditReaderContract(factory)) test(contract.name, contract.run);

		test("every branch returns the reference reader's complete pages", async () => {
			expect(await checkAuditReaderBranches(factory)).toBeGreaterThan(100);
		}, 30_000);

		test("IDs that a driver would cut or trim stay whole, in both directions", async () => {
			await factory.create();
			// A leading byte order mark, a NUL, and the IDs they would turn into.
			const ids = ["project", "project\0a", "project\0b", "\uFEFFproject"];
			for (const tenantId of ["tenant", "tenant\0a", "\uFEFFtenant"])
				await world.insert(
					ids.map((resourceId) =>
						auditContractRow({ tenantId, resourceId, eventId: resourceId, actorId: tenantId }),
					),
				);
			for (const tenantId of ["tenant", "tenant\0a", "\uFEFFtenant"])
				for (const order of ORDERS) {
					const read = await walk(world.reader, request({ tenantId, order, limit: 1 }));
					const expected = order === "asc" ? ids : ids.toReversed();
					expect(read.map((position) => position.resourceId)).toEqual(expected);
					expect(read.map((position) => position.eventId)).toEqual(expected);
					for (const resourceId of ids) {
						const page = await world.reader.read(request({ tenantId, order, resourceId }));
						expect(page.rows.map((row) => row.event.resourceId)).toEqual([resourceId]);
						expect(page.rows[0]?.event.actor.id).toBe(tenantId);
					}
				}
			expect(await walk(world.reader, request({ tenantId: "tenant\0" }))).toEqual([]);
		});

		test("text that is not UTF-8 fails the page instead of being replaced", async () => {
			for (const column of ["resource_id", "event_id", "actor_id", "subject_id", "to_tenant_id"]) {
				await factory.create();
				await world.insert([auditContractRow({}), auditContractRow({ eventId: "event_2" })]);
				await world.executor.query(
					`UPDATE ${AUDIT} SET ${column} = CAST(X'70FF' AS TEXT) WHERE event_id = 'event_2'`,
				);
				const caught = await world.reader.read(request()).catch((error: unknown) => error);
				expect(isSharingAuditReadError(caught) && caught.code).toBe("INVALID_AUDIT_ROW");
			}
		});

		if (utf8Only)
			test("a UTF-16 database is refused by the executor, without the mark", async () => {
				const directory = temporaryDirectory();
				const file = join(directory.path, "app.db");
				const created = new Database(file, { create: true });
				created.exec(
					"PRAGMA encoding = 'UTF-16le'; CREATE TABLE fixed (id); PRAGMA journal_mode = WAL",
				);
				created.close();
				const executor = open(file);
				try {
					const caught = await readerThrough(executor)
						.read(request())
						.catch((error: unknown) => error);
					// The reader's own check never runs.
					expect(caught).toMatchObject({ code: "QUERY_CONFIGURATION_INVALID" });
					expect(isUnsupportedAuditStore(caught)).toBe(false);
				} finally {
					await executor.close();
					directory.dispose();
				}
			});
		else
			for (const encoding of ["UTF-16le", "UTF-16be"])
				test(`a ${encoding} database is refused, because its byte order is not the port's`, async () => {
					const other = await openWorld(open, encoding);
					try {
						expect(
							(await other.executor.query("SELECT encoding FROM pragma_encoding")).rows,
						).toEqual([{ encoding }]);
						expectRefusal(await other.reader.read(request()).catch((error: unknown) => error));
					} finally {
						await other.close();
					}
				});

		test("a rejected statement rolls back and reaches the caller unchanged, whatever it is", async () => {
			const { executor } = world;
			await checkRejections((reject) => ({
				query: (sql, values) => executor.query(sql, values),
				transaction: (options, operation) =>
					executor.transaction(options, (tx) =>
						operation({
							query: (sql, values) => (sql.includes(AUDIT) ? reject() : tx.query(sql, values)),
							transaction: (inner, run) => tx.transaction(inner, run),
						}),
					),
			}));
			await factory.create();
			await world.insert([auditContractRow({})]);
			expect((await world.reader.read(request())).rows).toHaveLength(1);
		});
	});

describe("the audit reader on SQLite", () => {
	let world: World;
	beforeAll(async () => {
		world = await openWorld();
	});
	afterAll(() => world?.close());

	test("a bound finer than a millisecond selects the same rows as the exact comparison", async () => {
		const at = (fraction: string) => `2026-01-02T03:04:05.${fraction}Z`;
		await world.insert(
			["122000", "123000", "124000"].map((fraction) =>
				auditContractRow({ occurredAt: at(fraction), eventId: `event_${fraction}` }),
			),
		);
		for (const [from, to, expected] of [
			["122000", "124000", ["122000", "123000"]],
			["122001", "124001", ["123000", "124000"]],
			["122999", "123001", ["123000"]],
			["123001", "123999", []],
			["123001", "124000", []],
		] as const)
			for (const order of ORDERS)
				for (const filter of [{}, { resourceId: "project_1" }]) {
					const range = { from: at(from), to: at(to) };
					const read = await walk(world.reader, request({ range, order, limit: 1, ...filter }));
					expect(read.map((position) => position.occurredAt)).toEqual(
						(order === "asc" ? expected : expected.toReversed()).map(at),
					);
				}
	});

	test("the plan: the time index already in order without a filter, the resource index with one", async () => {
		await world.executor.query(`DELETE FROM ${AUDIT}`);
		await world.executor.query(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
INSERT INTO ${AUDIT} (event_id, tenant_id, resource_id, actor_type, actor_id, action, occurred_at, idempotency_key)
SELECT 'event_' || i, 'tenant_' || (i % 2), 'project_' || (i / 2 % 4), 'user', 'owner', 'resource.initialized', ${Date.parse(DAY.from)} + i * 1000, 'key_' || i FROM n`,
		);
		const resourceId = "project_1";
		const after = { occurredAt: "2026-01-02T03:00:00.000000Z", resourceId, eventId: "event_1" };
		for (const analyzed of [false, true]) {
			if (analyzed) await world.executor.query("ANALYZE");
			for (const order of ORDERS)
				for (const filter of [{}, { resourceId }])
					for (const position of [{}, { after }]) {
						world.sent.length = 0;
						const input = { tenantId: "tenant_0", order, limit: 20, ...filter, ...position };
						expect((await world.recorded.read(request(input))).rows).toHaveLength(20);
						expect(world.sent).toHaveLength(1);
						const { sql, values } = world.sent[0] as World["sent"][number];
						const plan = (await world.executor.query(`EXPLAIN QUERY PLAN ${sql}`, values)).rows.map(
							(row) => row.detail,
						);
						if (process.env.ROLEBOOK_PRINT_EVIDENCE) console.log(analyzed, input, plan);
						expect(plan).toEqual(
							"resourceId" in filter
								? [
										`SEARCH main.${AUDIT} USING INDEX ${AUDIT}_resource_idx (tenant_id=? AND resource_id=? AND occurred_at>? AND occurred_at<?)`,
										"USE TEMP B-TREE FOR LAST TERM OF ORDER BY",
									]
								: [
										`SEARCH main.${AUDIT} USING INDEX ${TIME_INDEX} (tenant_id=? AND occurred_at>? AND occurred_at<?)`,
									],
						);
					}
		}
	});

	test("an earlier install is read without the time index, and gets it on a rerun", async () => {
		await world.executor.query(`DELETE FROM ${AUDIT}`);
		await world.insert(
			["tenant_a", "tenant_b"].flatMap((tenantId) =>
				Array.from({ length: 12 }, (_, index) =>
					auditContractRow({
						tenantId,
						resourceId: `project_${index % 2}`,
						eventId: `event_${(index * 5) % 12}`,
						occurredAt: `2026-01-02T03:04:05.12${index % 3}000Z`,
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
		const definitions = async () =>
			(await world.executor.query("SELECT sql FROM sqlite_schema WHERE name = ?", [TIME_INDEX]))
				.rows;
		const expected = await read();
		expect(expected.map((stream) => stream.length)).toEqual([12, 6, 12, 6]);
		await world.executor.query(`DROP INDEX ${TIME_INDEX}`);
		expect(await definitions()).toEqual([]);
		expect(await read()).toEqual(expected);
		for (const _run of ["adds the index", "changes nothing"]) {
			await applyResourceSharingMigrations(world.executor, resource);
			expect(await definitions()).toEqual([
				{
					sql: `CREATE INDEX "${TIME_INDEX}" ON "${AUDIT}" (tenant_id, occurred_at, resource_id, event_id)`,
				},
			]);
			expect(await read()).toEqual(expected);
		}
	});

	/** What a read gives for this result of the encoding query, when there is no audit row. */
	const encodingResult = async (encoding: unknown) => {
		const sent: string[] = [];
		const query = async (sql: string) => {
			sent.push(sql);
			return sql.includes(AUDIT) ? { rows: [], rowCount: 0 } : encoding;
		};
		const executor = {
			query,
			transaction: (_: unknown, run: (tx: unknown) => unknown) => run({ query }),
		};
		const result = await readerThrough(executor as never)
			.read(request())
			.then(
				(page) => page.rows,
				(error: unknown) => error,
			);
		// The audit table is read only when the database says that it is UTF-8.
		expect(sent.filter((sql) => sql.includes(AUDIT))).toHaveLength(Array.isArray(result) ? 1 : 0);
		return result;
	};
	const encodingAnswer = (rows: readonly unknown[]) =>
		encodingResult({ rows, rowCount: rows.length });

	test("an answer that names no encoding is refused without the mark", async () => {
		const read = encodingAnswer;
		const [utf8, little, big] = ["UTF-8", "UTF-16le", "UTF-16be"].map((encoding) => ({ encoding }));
		expect(await read([utf8])).toEqual([]);
		for (const rows of [[little], [big]]) expectRefusal(await read(rows));
		for (const rows of [
			[],
			[{}],
			...[null, undefined, "", "UTF-16", "utf-16le", "UTF-16le\n", 16, ["UTF-16le"]].map(
				(encoding) => [{ encoding }],
			),
			[little, big],
			[little, little],
			[little, utf8],
			[utf8, little],
			[big, utf8],
			[utf8, big],
			[utf8, utf8],
			[utf8, {}],
		])
			expectRefusal(await read(rows), false);
	});

	test("one read of the encoding decides, whatever a second read would give", async () => {
		const read = async (first: () => unknown) => {
			const once = readableOnce({}, "encoding", first);
			const result = await encodingAnswer([once.row]);
			expect(once.reads()).toBe(1);
			return result;
		};
		expect(await read(() => "UTF-8")).toEqual([]);
		expectRefusal(await read(() => "UTF-16be"));
		expectRefusal(await read(() => null), false);
		// A value that cannot be read confirms nothing, and what reading it throws goes nowhere.
		expectRefusal(
			await read(() => {
				throw new Error("sentinel");
			}),
			false,
		);
	});

	test("an encoding result without an array of rows is refused without the mark", async () => {
		for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"])
			for (const [name, result] of malformedResults({ encoding })) {
				const caught = await encodingResult(result);
				expect([name, caught instanceof Error]).toEqual([name, true]);
				expectRefusal(caught, false);
			}
	});

	test("an array whose length is no array length is refused without the mark, and not read", async () => {
		const [utf8, other] = ["UTF-8", "UTF-16be"].map((encoding) => ({ encoding }));
		for (const held of [[utf8], [other], [utf8, other], [other, utf8]])
			for (const { name, rows, reads, coerced } of malformedLengths(held)) {
				const caught = await encodingResult({ rows });
				expect([name, caught instanceof Error, reads, coerced()]).toEqual([
					name,
					true,
					["length"],
					0,
				]);
				expectRefusal(caught, false);
			}
	});

	test("the encoding result and its rows are read once, by length and index", async () => {
		for (const encoding of ["UTF-8", "UTF-16be"]) {
			const once = arrayReadableOnce([{ encoding }]);
			const result = readableOnce({}, "rows", () => once.rows);
			const read = await encodingResult(result.row);
			if (encoding === "UTF-8") expect(read).toEqual([]);
			else expectRefusal(read);
			expect(result.reads()).toBe(1);
			expect(once.reads).toEqual(["length", "0"]);
		}
	});

	test("an executor that wraps what its transaction throws loses the mark", async () => {
		const other = await openWorld(undefined, "UTF-16le");
		try {
			const { executor } = other;
			const wrapping = readerThrough({
				query: (sql, values) => executor.query(sql, values),
				transaction: (options, operation) =>
					executor.transaction(options, operation).catch((cause: unknown) => {
						throw new Error("The transaction failed", { cause });
					}),
			});
			const caught = await wrapping.read(request()).catch((error: unknown) => error);
			expect(isUnsupportedAuditStore(caught)).toBe(false);
			expectRefusal((caught as Error).cause);
		} finally {
			await other.close();
		}
	});

	test("an older Sharing without the mark gets the same refusal, unmarked", () => {
		expect(
			refusalWithOlderSharing(new URL("./audit-reader-older-sharing.ts", import.meta.url)),
		).toEqual({
			mark: "undefined",
			name: "Error",
			message: "The Sharing audit reader requires a UTF-8 SQLite database",
			marked: false,
		});
	});

	/** The columns the audit query answers with for one row; text is hex. */
	const { occurredAt, ...contractRow } = auditContractRow({
		invitationId: "invitation",
		fromTenantId: "tenant_a",
		toTenantId: "tenant_a",
	});
	const stored = Object.fromEntries(
		Object.entries(contractRow).map(([name, value]) => [
			name,
			Buffer.from(String(value)).toString("hex").toUpperCase(),
		]),
	);
	const auditRow = () => ({ ...stored, occurredAt: Date.parse(occurredAt) });
	/** What a read gives when the audit query, or the whole transaction, answers with this. */
	const auditOutcome = (
		page: unknown,
		answers: { readonly encoding?: unknown; readonly transaction?: unknown } = {},
	) => {
		const { encoding = Promise.resolve({ rows: [{ encoding: "UTF-8" }], rowCount: 1 }) } = answers;
		const query = (sql: string) => (sql.includes(AUDIT) ? page : encoding);
		const executor = {
			query,
			transaction: (_: unknown, run: (tx: unknown) => unknown) =>
				"transaction" in answers ? answers.transaction : run({ query }),
		};
		return readerThrough(executor as never)
			.read(request())
			.then(
				(read) => read.rows.length,
				(error: unknown) => error,
			);
	};

	test("an audit result that cannot be read is refused without the mark", async () => {
		expect(await auditOutcome(Promise.resolve({ rows: [auditRow()] }))).toBe(1);
		for (const [name, result] of malformedResults(auditRow())) {
			const caught = await auditOutcome(Promise.resolve(result));
			expect([name, caught instanceof Error]).toEqual([name, true]);
			expectRefusal(caught, false);
		}
		for (const { name, rows, reads, coerced } of malformedLengths([auditRow()])) {
			const caught = await auditOutcome(Promise.resolve({ rows }));
			expect([name, caught instanceof Error, reads, coerced()]).toEqual([
				name,
				true,
				["length"],
				0,
			]);
			expectRefusal(caught, false);
		}
		for (const column of ["occurredAt", ...TEXT_COLUMNS]) {
			const broken = Object.defineProperty(auditRow(), column, {
				get() {
					throw new Error("sentinel");
				},
			});
			expectRefusal(await auditOutcome(Promise.resolve({ rows: [broken] })), false);
		}
	});

	test("the audit result and its rows are read once, by length and index", async () => {
		const once = arrayReadableOnce([auditRow(), { ...auditRow(), eventId: "7A7A" }]);
		const result = readableOnce({}, "rows", () => once.rows);
		expect(await auditOutcome(Promise.resolve(result.row))).toBe(2);
		expect(result.reads()).toBe(1);
		expect(once.reads).toEqual(["length", "0", "1"]);
	});

	test("an answer that cannot be awaited is refused without the mark", async () => {
		const page = { rows: [auditRow()], rowCount: 1 };
		for (const encoding of ["UTF-8", "UTF-16le"])
			for (const [, answer] of unawaitableAnswers({ rows: [{ encoding }], rowCount: 1 }))
				expectRefusal(await auditOutcome(page, { encoding: answer }), false);
		for (const [, answer] of unawaitableAnswers(page))
			expectRefusal(await auditOutcome(answer), false);
		for (const [, transaction] of unawaitableAnswers([]))
			expectRefusal(await auditOutcome(page, { transaction }), false);
		// A plain result and a thenable are awaited as before.
		const promise = Promise.resolve(page);
		// oxlint-disable-next-line unicorn/no-thenable -- a query object of a driver is one.
		for (const answer of [page, promise, { then: promise.then.bind(promise) }])
			expect(await auditOutcome(answer)).toBe(1);
	});

	test("a transaction answer whose `then` changes is refused, and `then` is read once", async () => {
		const row = { ...contractRow, occurredAt };
		/** A `then` that is absent when it is read first, and throws when it is read again. */
		const changingThen = () => {
			let reads = 0;
			const get = () => {
				reads += 1;
				if (reads > 1) throw new Error("sentinel");
				return undefined;
			};
			return { get, reads: () => reads };
		};
		const withThen = <T extends object>(target: T, get: () => unknown): T =>
			// oxlint-disable-next-line unicorn/no-thenable -- reading it is what the test counts.
			Object.defineProperty(target, "then", { get });
		const answers: readonly (readonly [string, (get: () => unknown) => unknown])[] = [
			["a plain object", (get) => withThen({}, get)],
			["an array with its own `then`", (get) => withThen([row], get)],
			[
				"an array with another prototype",
				(get) => Object.setPrototypeOf([row], withThen(Object.create(Array.prototype), get)),
			],
			[
				"an array proxy",
				(get) =>
					new Proxy([row], {
						get: (target, key, receiver) =>
							key === "then" ? get() : Reflect.get(target, key, receiver),
					}),
			],
		];
		const page = { rows: [auditRow()], rowCount: 1 };
		expect(await auditOutcome(page, { transaction: [row] })).toBe(1);
		const outcomes: { name: string; caught: unknown; reads: number }[] = [];
		for (const [name, answer] of answers) {
			const then = changingThen();
			const caught = await auditOutcome(page, { transaction: answer(then.get) });
			outcomes.push({ name, caught, reads: then.reads() });
		}
		const message = "Error: The Sharing audit reader requires a UTF-8 SQLite database";
		expect(outcomes.map(({ name, caught, reads }) => [name, String(caught), reads])).toEqual(
			answers.map(([name]) => [name, message, 1]),
		);
		for (const { caught } of outcomes) expectRefusal(caught, false);
	});

	test("a thenable that settles twice or throws gives its first settlement", async () => {
		const page = { rows: [auditRow()], rowCount: 1 };
		const encodings = unrulyThenables({ rows: [{ encoding: "UTF-8" }], rowCount: 1 });
		const pages = unrulyThenables(page);
		// A transaction answers with the rows as the reader decoded them.
		const transactions = unrulyThenables([{ ...contractRow, occurredAt }]);
		const unhandled = await unhandledRejections(async () => {
			for (const [unruly, outcome] of [
				[encodings, (encoding: unknown) => auditOutcome(page, { encoding })],
				[pages, (answer: unknown) => auditOutcome(answer)],
				[transactions, (transaction: unknown) => auditOutcome(page, { transaction })],
			] as const)
				for (const { name, answer, error } of unruly) {
					const read = await outcome(answer);
					expect([name, error ? read === error : read]).toEqual([name, error ? true : 1]);
				}
		});
		expect(unhandled).toEqual([]);
		for (const { name, ignored } of [...encodings, ...pages, ...transactions])
			expect([name, ignored()]).toEqual([name, 0]);
	});

	test("a value that is not whole hex of UTF-8 text fails the page", async () => {
		const read = (values: Readonly<Record<string, unknown>>) => {
			const audit = { ...stored, occurredAt: Date.parse(occurredAt), ...values };
			const query = async (sql: string) => {
				const rows = sql.includes("pragma_encoding") ? [{ encoding: "UTF-8" }] : [audit];
				return { rows, rowCount: 1 };
			};
			const executor = {
				query,
				transaction: (_: unknown, run: (tx: unknown) => unknown) => run({ query }),
			};
			return readerThrough(executor as never).read(request());
		};
		expect((await read({})).rows[0]?.otherTenantIds).toEqual([]);
		for (const column of TEXT_COLUMNS)
			for (const [name, value] of unreadableHex(String(stored[column]))) {
				const caught = await read({ [column]: value }).catch((error: unknown) => error);
				expect([column, name, isSharingAuditReadError(caught) && caught.code]).toEqual([
					column,
					name,
					column === "tenantId" ? "READER_CONTRACT" : "INVALID_AUDIT_ROW",
				]);
			}
	});

	test("a rejected encoding query reaches the caller unchanged, whatever it is", () =>
		checkRejections((reject) => ({
			query: reject,
			transaction: (_, run) => run({ query: reject, transaction: reject }),
		})));

	test("a transaction that does not start rejects with the driver's own value, whatever it is", () =>
		checkRejections((reject) => ({ query: reject, transaction: reject })));
});
