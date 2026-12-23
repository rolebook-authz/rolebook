import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import {
	type CatalogSession,
	fetchCatalog,
	preparesCatalog,
	qualifyCatalogSession,
} from "../src/catalog.js";
import * as entry from "../src/index.js";
import { registerQuerySource } from "../src/index.js";
import { quote } from "../src/sql.js";
import {
	type Call,
	context,
	direct,
	drain,
	type Executor,
	grantedKeys,
	isCatalog,
	type Mode,
	NAME,
	observe,
	pageInput,
	register,
	seed,
	statements,
	view,
} from "./catalog-prepared-harness.js";
import { CONFIRMATION, judge, rank, SCREENING, workStops } from "./catalog-prepared-plan.js";
import { col, documents } from "./fixtures.js";
import {
	authority,
	config,
	context as leaseContext,
	readMembers,
	tables,
} from "./lease-fixtures.js";
import { postgres, registry } from "./postgres.js";
import { ddl, source as selectSource } from "./select-source.js";

const readerUrl =
	process.env.ROLEBOOK_QUERY_READER_URL?.trim() || process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim();
const modes = ["database", "checked"] as const satisfies readonly Mode[];
const code = (work: Promise<unknown>) =>
	work.then(
		() => null,
		(error: unknown) => (error instanceof entry.ListError ? error.code : error),
	);
// Thirty grants for Alice, two pages, in tenant a, and fifty foreign documents.
const small = seed(1500, 50);
const catalogs = (calls: readonly Call[]) => calls.filter((c) => isCatalog(c.text));

// One physical session owned by the test, so its statements stay observable.
async function session<T>(run: (pool: Pool) => Promise<T>, max = 1) {
	const pool = new Pool({ connectionString: readerUrl, max });
	pool.on("error", () => {});
	try {
		return await run(pool);
	} finally {
		await pool.end();
	}
}

test("a name is the digest of one fixed template and the query is otherwise unchanged", async () => {
	const sent: Record<string, unknown>[] = [];
	const client = {
		async query(query: Record<string, unknown>) {
			sent.push(query);
			return { rows: [] };
		},
	} as unknown as PoolClient;
	const plain = registry(documents());
	const base = documents();
	const search = {
		...registry(documents("other"), [], "custom.tenant"),
		source: {
			...base,
			observable: [
				{
					name: "title",
					column: col("title"),
					searchConfig: { schema: "pg_catalog", name: "simple" },
				},
			],
		},
	};
	const names = new Set<unknown>();
	for (const [r, tenant] of [
		[plain, "a"],
		[plain, "secret-tenant"],
		[search, "a"],
	] as const) {
		for (const activeRls of [false, true]) {
			sent.length = 0;
			await fetchCatalog(client, r, { activeRls }, tenant);
			await fetchCatalog(client, r, { activeRls }, tenant, true);
			const [original, named] = sent;
			if (!original || !named) throw Error("missing query");
			expect(Object.keys(original)).toEqual(["text", "values", "rowMode", "types"]);
			const { name, types, ...rest } = named;
			const { types: originalTypes, ...originalRest } = original;
			expect(rest).toEqual(originalRest);
			for (const t of [types, originalTypes] as { getTypeParser(): (v: string) => unknown }[])
				expect(t.getTypeParser()("1")).toBe("1");
			expect(name).toBe(
				`rb_catalog_v1_${createHash("sha256").update(String(named.text)).digest("hex").slice(0, 32)}`,
			);
			expect(name).toMatch(NAME);
			names.add(name);
		}
	}
	expect(names.size).toBe(2);
	// Registration has no previous admission and never names its query.
	sent.length = 0;
	await fetchCatalog(client, plain, undefined, undefined, true);
	expect(Object.hasOwn(sent[0] ?? {}, "name")).toBe(false);
});

test("only a completely stated direct session on PostgreSQL 18 with pg 8.23.1 is eligible", () => {
	const eligible = (session: unknown, major = 18) => {
		const pool = view({} as Pool);
		qualifyCatalogSession(pool, session as CatalogSession);
		return preparesCatalog(pool, major);
	};
	expect(direct.driver).toBe("8.23.1");
	expect(eligible(direct)).toBe(true);
	expect(eligible({ ...direct, model: "session-affine" })).toBe(true);
	for (const change of [
		{ driver: "8.23.2" },
		{ driver: undefined },
		{ model: "transaction" },
		{ model: "unknown" },
		{ model: undefined },
		{ reset: "unverified" },
		{ reset: undefined },
		{ statementNames: "unmanaged" },
		{ statementNames: undefined },
	])
		expect([change, eligible({ ...direct, ...change })]).toEqual([change, false]);
	for (const major of [13, 14, 15, 16, 17, 19]) expect(eligible(direct, major)).toBe(false);
	expect(preparesCatalog(view({} as Pool), 18)).toBe(false);
	// The caller cannot widen a session after stating it.
	const mutable: { -readonly [K in keyof CatalogSession]: CatalogSession[K] } = {
		...direct,
		model: "transaction",
	};
	const pool = view({} as Pool);
	qualifyCatalogSession(pool, mutable);
	mutable.model = "dedicated";
	expect(preparesCatalog(pool, 18)).toBe(false);
	expect(Object.keys(entry).sort()).toEqual(["ListError", "registerQuerySource"]);
});

test("the comparison accepts, confirms, stops or stays inconclusive by the fixed rules", () => {
	const flat = (n: number, value: number) => Array.from({ length: n }, () => value);
	const run = (n: number, original: number, named: number, controlB = original) => ({
		original: flat(n, original),
		named: flat(n, named),
		controlA: flat(n, original),
		controlB: flat(n, controlB),
	});
	const ordered = (n: number) => Array.from({ length: n }, (_, i) => n - i);
	expect([rank(ordered(21), 0.5), rank(ordered(21), 0.95)]).toEqual([11, 20]);
	expect([rank(ordered(101), 0.5), rank(ordered(101), 0.95)]).toEqual([51, 96]);
	for (const [named, controlB, target, screened, confirmed] of [
		[75, 100, true, "pass", "pass"],
		[75.1, 100, true, "confirm", "stop"],
		[110, 100, false, "pass", "pass"],
		[110.1, 100, false, "confirm", "stop"],
		// A noisy control outranks both a good and a bad ratio.
		[50, 111, true, "confirm", "inconclusive"],
		[200, 111, false, "confirm", "inconclusive"],
	] as const) {
		expect(judge(run(SCREENING, 100, named, controlB), target, false).outcome).toBe(screened);
		expect(judge(run(CONFIRMATION, 100, named, controlB), target, true).outcome).toBe(confirmed);
	}
	expect(() => judge(run(20, 1, 1), false, false)).toThrow("incomplete");
	expect([workStops(5, 6, true), workStops(5, 4, true), workStops(5, 5, true)]).toEqual([
		true,
		true,
		false,
	]);
	expect([workStops(100, 110, false), workStops(100, 111, false)]).toEqual([false, true]);
	expect([workStops(0, 0, false), workStops(0, 1, false)]).toEqual([false, true]);
});

for (const mode of modes)
	postgres(
		`${mode}: both arms drain the same 400 grants with interchangeable cursors and totals`,
		async ({ admin, schema }) => {
			await admin.query(seed());
			await session(async (pool) => {
				const plain = observe(pool);
				const named = observe(pool, direct);
				const original = await register(schema, plain.pool, mode);
				const candidate = await register(schema, named.pool, mode);
				const walks: Awaited<ReturnType<typeof drain>>[] = [];
				for (const [first, second] of [[original], [candidate], [original, candidate]] as const) {
					plain.calls.length = 0;
					named.calls.length = 0;
					const pages = await drain(first, second);
					walks.push(pages);
					expect(pages.flatMap((p) => p.keys)).toEqual(grantedKeys);
					expect(pages[1]?.keys[0]).toBe("18750");
					expect(pages).toHaveLength(mode === "database" ? 16 : 17);
					expect(pages.at(-1)).toEqual({
						keys: mode === "database" ? grantedKeys.slice(375) : [],
						state: "end",
						cursor: null,
					});
					for (const c of plain.calls) expect(c.name).toBeUndefined();
					for (const c of named.calls)
						expect([isCatalog(c.text), c.name !== undefined]).toEqual([
							isCatalog(c.text),
							isCatalog(c.text),
						]);
				}
				const shape = (pages: (typeof walks)[number]) => pages.map((p) => [p.keys, p.state]);
				for (const walk of walks) expect(shape(walk)).toEqual(shape(walks[0] ?? []));

				const [first, second] = walks[0] ?? [];
				if (!first?.cursor || !second?.cursor) throw Error("missing cursor");
				const exhausted = walks[0]?.at(-2)?.cursor;
				if (!exhausted) throw Error("missing last cursor");
				for (const arm of [original, candidate]) {
					for (const [after, keys] of [
						[null, first.keys],
						[first.cursor, second.keys],
					] as const) {
						const result = await arm.pageWithTotal(pageInput(after));
						expect([result.total, result.page.keys]).toEqual([400n, keys]);
					}
					const last = await arm.pageWithTotal(pageInput(exhausted));
					expect([last.total, last.page.state, last.page.cursor]).toEqual([400n, "end", null]);
					expect(await arm.count({ context })).toBe(400n);
					expect(await arm.checkKey(context, "19950")).toMatchObject({ allowed: true });
					expect(await arm.checkKey(context, "19949")).toMatchObject({ allowed: false });
					expect(await arm.checkKey(context, "20001")).toBeNull();
					// Bob is a member without documents. Alice is not a member of tenant b.
					const nobody = { ...context, actor: { type: "user", id: "bob" } };
					for (const denied of [nobody, { ...context, tenant: "b" }])
						expect(await arm.pageWithTotal({ ...pageInput(), context: denied })).toEqual({
							page: { keys: [], state: "end", cursor: null },
							total: 0n,
						});
				}
				expect(await statements(await checkout(pool))).toMatchObject([
					{ name: expect.stringMatching(NAME), from_sql: false },
				]);
			});
		},
		"reader",
	);

postgres(
	"a cursor stays bound to its mode in either arm",
	async ({ admin, schema }) => {
		await admin.query(small);
		await session(async (pool) => {
			const database = await register(schema, view(pool, direct), "database");
			const checked = await register(schema, view(pool, direct), "checked");
			const { cursor } = await database.page(pageInput());
			const refusals = [];
			for (const arm of [checked, await register(schema, view(pool), "checked")])
				refusals.push(await code(arm.page(pageInput(cursor))));
			expect(refusals).toEqual(["CURSOR_INVALID", "CURSOR_INVALID"]);
		});
	},
	"reader",
);

// Read from the pooled session without leaving it checked out.
async function checkout(pool: Pool) {
	const client = await pool.connect();
	client.release();
	return client;
}
async function onSession<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		return await work(client);
	} finally {
		client.release();
	}
}

postgres(
	"every operation revalidates and sends the same calls, in the same order, as the original",
	async ({ admin, schema }) => {
		await admin.query(small);
		await session(async (pool) => {
			for (const mode of modes) {
				const plain = observe(pool);
				const named = observe(pool, direct);
				const arms = [
					[plain, await register(schema, plain.pool, mode)],
					[named, await register(schema, named.pool, mode)],
				] as const;
				// Registration stays on the ordinary path in both arms.
				for (const [{ calls }] of arms) {
					expect(catalogs(calls)).toHaveLength(1);
					expect(calls.every((c) => c.name === undefined)).toBe(true);
				}
				const { cursor } = await arms[0][1].page(pageInput());
				for (const operation of [
					(e: Executor) => e.checkKey(context, "1450"),
					(e: Executor) => e.page(pageInput()),
					(e: Executor) => e.page(pageInput(cursor)),
					(e: Executor) => e.pageWithTotal(pageInput(cursor)),
					(e: Executor) => e.count({ context }),
				]) {
					// Past the point where PostgreSQL settles on a generic plan.
					for (let i = 0; i < 7; i++) {
						const sent = [];
						for (const [{ calls }, executor] of arms) {
							calls.length = 0;
							await operation(executor);
							expect(calls[0]?.text).toStartWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
							expect(calls[0]?.text).toContain("IN ACCESS SHARE MODE");
							expect(calls[1] && isCatalog(calls[1].text)).toBe(true);
							expect(catalogs(calls)).toHaveLength(1);
							expect(calls.at(-1)?.text).toBe("COMMIT");
							sent.push(calls.map(({ text, values, rows }) => ({ text, values, rows })));
						}
						expect(sent[1]).toEqual(sent[0]);
					}
				}
			}
			const [statement] = await onSession(pool, statements);
			expect(Number(statement?.custom)).toBe(5);
			expect(Number(statement?.generic)).toBeGreaterThan(5);
		});
	},
	"reader",
);

postgres(
	"unqualified sessions stay unnamed before execution",
	async ({ admin, schema }) => {
		await admin.query(small);
		for (const session_ of [
			undefined,
			{ ...direct, model: "unknown" },
			{ ...direct, model: "transaction" },
			{ ...direct, reset: "unverified" },
			{ ...direct, statementNames: "unmanaged" },
			{ ...direct, driver: "8.22.0" },
		] as (CatalogSession | undefined)[]) {
			await session(async (pool) => {
				const { pool: observed, calls } = observe(pool, session_);
				const executor = await register(schema, observed, "database");
				expect(await executor.count({ context })).toBe(30n);
				expect(catalogs(calls)).toHaveLength(2);
				expect(calls.every((c) => c.name === undefined)).toBe(true);
				expect(await onSession(pool, statements)).toEqual([]);
			});
		}
	},
	"reader",
);

postgres(
	"tied orders keep the key as the tie break in both arms",
	async ({ admin, schema }) => {
		await admin.query(`${small.split("insert into documents")[0]}
 insert into documents select 'a',i,timestamptz '2026-01-01 00:00Z'+(i/40)*interval '1 minute','alice' from generate_series(1,120) i;
 insert into members values('a','alice','a')`);
		const expected = (
			await admin.query("select doc::text from documents order by created_at desc,documents.doc")
		).rows.map((r) => r.doc);
		for (const mode of modes)
			await session(async (pool) => {
				const original = await register(schema, view(pool), mode);
				const candidate = await register(schema, view(pool, direct), mode);
				for (const arms of [
					[original],
					[candidate],
					[original, candidate],
					[candidate, original],
				] as const)
					expect((await drain(arms[0], arms[1])).flatMap((p) => p.keys)).toEqual(expected);
			});
	},
	"reader",
);

postgres(
	"typed selections, aggregates, projections and search share the two bounded names",
	async ({ admin, schema }) => {
		await admin.query(`${ddl};
 insert into documents(tenant,doc,title,l,amount) values('a',1,'running',1,2),('a',2,'quiet',2,3),('a',3,'runs',1,null),('b',4,'run',1,9);
 insert into labels values('a',1,'left'),('a',2,'right')`);
		await session(async (pool) => {
			const q = { context: leaseContext };
			const results = [];
			for (const qualification of [undefined, direct]) {
				const input = selectSource(schema, view(pool, qualification));
				const database = await registerQuerySource(input);
				const { strategy: _strategy, mode: _mode, ...rest } = input;
				const checked = await registerQuerySource({ ...rest, mode: "checked" });
				const searchless = await registerQuerySource({
					...input,
					source: { ...input.source, observable: [input.source.observable[0]] },
					dimensions: [],
				});
				const project = { id: "root.id", label: "documents.title" } as const;
				results.push([
					await database.select(q, { project }),
					await database.select(q, {
						project: { id: "root.id", score: "rank" },
						search: { field: "root.title", text: "run" },
						order: [{ field: "rank", direction: "desc", nulls: "last" }],
					}),
					await database.aggregate(q, {
						group: [],
						project: { n: "count", total: "sum:root.amount" },
					}),
					await checked.projectPage({ ...q, size: 2 }, project),
					await database.count(q),
					await checked.count(q),
					await searchless.count(q),
				]);
			}
			const comparable = JSON.stringify(results[0], (k, v) =>
				typeof v === "bigint" ? `${v}n` : k === "cursor" && v ? "cursor" : v,
			);
			expect(comparable).toContain('"label":"left"');
			expect(
				JSON.stringify(results[1], (k, v) =>
					typeof v === "bigint" ? `${v}n` : k === "cursor" && v ? "cursor" : v,
				),
			).toBe(comparable);
			const names = (await onSession(pool, statements)).map((s) => s.name);
			expect(names).toHaveLength(2);
			for (const name of names) expect(name).toMatch(NAME);
		});
	},
	"reader",
);

postgres(
	"membership, privilege, policy and column changes are seen by the next operation",
	async ({ admin, reader, schema }) => {
		await admin.query(small);
		const {
			rows: [role],
		} = await reader.query("select current_user as name");
		const user = quote(role.name);
		await session(async (pool) => {
			const arms = [
				await register(schema, view(pool), "database"),
				await register(schema, view(pool, direct), "database"),
				await register(schema, view(pool), "checked"),
				await register(schema, view(pool, direct), "checked"),
			];
			const observed = async () => {
				const seen: (string | bigint)[] = [];
				for (const arm of arms)
					seen.push(
						await arm
							.count({ context })
							.catch((error: unknown) => (error as { code: string }).code),
					);
				return seen;
			};
			const all = (value: string | bigint) => arms.map(() => value);
			// Reach the generic plan before the first change.
			for (let i = 0; i < 4; i++) expect(await observed()).toEqual(all(30n));
			for (const [change, seen, restore] of [
				[
					"delete from members where person='alice'",
					0n,
					"insert into members values('a','alice','a')",
				],
				[
					"alter table documents rename column owner_id to lost",
					"SOURCE_CHANGED",
					"alter table documents rename column lost to owner_id",
				],
				[
					`revoke select on members from ${user}`,
					"SOURCE_CHANGED",
					`grant select on members to ${user}`,
				],
				[
					"alter table documents rename to moved",
					"SOURCE_CHANGED",
					"alter table moved rename to documents",
				],
				[
					"alter table documents enable row level security",
					"SOURCE_CHANGED",
					"alter table documents disable row level security",
				],
			] as const) {
				await admin.query(change);
				expect([change, await observed()]).toEqual([change, all(seen)]);
				await admin.query(restore);
				expect([restore, await observed()]).toEqual([restore, all(30n)]);
			}
			const [statement] = await onSession(pool, statements);
			expect(Number(statement?.generic)).toBeGreaterThan(0);
		});
	},
	"reader",
);

postgres(
	"active RLS receives each operation's own tenant through the prepared statement",
	async ({ admin, schema }) => {
		await admin.query(`${small};
 insert into members values('b','alice','b');
 ${["documents", "members"]
		.map(
			(t) => `alter table ${t} enable row level security;alter table ${t} force row level security;
 create policy scoped on ${t} using (tenant=current_setting('app.tenant_id'));`,
		)
		.join("")}`);
		for (const mode of modes)
			await session(async (pool) => {
				const plain = await register(schema, view(pool), mode);
				const { pool: observed, calls } = observe(pool, direct);
				const named = await register(schema, observed, mode);
				for (let i = 0; i < 8; i++)
					for (const [tenant, total] of [
						["a", 30n],
						["b", 50n],
						["c", 0n],
					] as const) {
						const input = { context: { ...context, tenant } };
						calls.length = 0;
						expect([await named.count(input), await plain.count(input)]).toEqual([total, total]);
						expect(catalogs(calls).map((c) => c.values.slice(1, 3))).toEqual([
							["app.tenant_id", tenant],
						]);
						const setting = await onSession(pool, (client) =>
							client.query("select nullif(current_setting('app.tenant_id',true),'') as value"),
						);
						expect(setting.rows).toEqual([{ value: null }]);
					}
				const [statement] = await onSession(pool, statements);
				expect(Number(statement?.generic)).toBeGreaterThan(0);
				// A policy that stops isolating the tenant is refused by both arms.
				await admin.query("create policy extra on documents using (true)");
				for (const arm of [plain, named])
					expect(await code(arm.count({ context }))).toBe("SOURCE_CHANGED");
				await admin.query("drop policy extra on documents");
				expect(await named.count({ context })).toBe(30n);
			});
	},
	"reader",
);

const setupUrl = process.env.ROLEBOOK_POSTGRES_SETUP_URL?.trim();
if (setupUrl)
	postgres(
		"a changed session role is refused although the statement stays prepared",
		async ({ admin, reader, schema }) => {
			await admin.query(small);
			const {
				rows: [reading],
			} = await reader.query("select current_user as name");
			const other = `q_role_${crypto.randomUUID().replaceAll("-", "")}`;
			const setup = new Pool({ connectionString: setupUrl, max: 1 });
			try {
				await setup.query(`create role ${other} nologin; grant ${other} to ${quote(reading.name)}`);
				await admin.query(
					`grant usage on schema ${schema} to ${other}; grant select on all tables in schema ${schema} to ${other}`,
				);
				await session(async (pool) => {
					const arms = [
						await register(schema, view(pool), "database"),
						await register(schema, view(pool, direct), "database"),
					];
					const results = async () => {
						const seen = [];
						for (const arm of arms)
							seen.push((await code(arm.count({ context }))) ?? (await arm.count({ context })));
						return seen;
					};
					for (let i = 0; i < 6; i++) expect(await results()).toEqual([30n, 30n]);
					await onSession(pool, (client) => client.query(`set role ${other}`));
					expect(await results()).toEqual(["SOURCE_CHANGED", "SOURCE_CHANGED"]);
					// The refusal comes from the role itself. A fresh registration accepts it.
					const fresh = await register(schema, view(pool, direct), "database");
					expect(await fresh.count({ context })).toBe(30n);
					await onSession(pool, (client) => client.query("reset role"));
					expect(await results()).toEqual([30n, 30n]);
					expect(await code(fresh.count({ context }))).toBe("SOURCE_CHANGED");
				});
			} finally {
				await admin.query(`drop owned by ${other}`).catch(() => {});
				await admin.query(
					`revoke all on all tables in schema ${schema} from ${other}; revoke all on schema ${schema} from ${other}`,
				);
				await setup.query(`drop role ${other}`);
				await setup.end();
			}
		},
		"reader",
	);
else test.skip("a changed session role is refused (needs ROLEBOOK_POSTGRES_SETUP_URL)", () => {});

postgres(
	"each physical session prepares its own statement and a retired one takes it along",
	async ({ admin, schema }) => {
		await admin.query(tables);
		await admin.query(
			"insert into documents values('a','x'); insert into members values('a','u','x')",
		);
		await session(async (pool) => {
			let gate: Promise<unknown> = Promise.resolve();
			const arrived: ((value: undefined) => void)[] = [];
			const { pool: observed, calls, releases } = observe(pool, direct);
			const executor = await registerQuerySource(
				config(schema, observed, async (lease) => {
					const rows = await readMembers(lease);
					arrived.shift()?.(undefined);
					await gate;
					return authority(rows.map((r) => String(r.doc)));
				}),
			);
			const both = async () => {
				const waiting = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
				arrived.push(...waiting.map((w) => w.resolve));
				gate = Promise.all(waiting.map((w) => w.promise));
				return Promise.all([
					executor.count({ context: leaseContext }),
					executor.count({ context: leaseContext }),
				]);
			};
			const pids = async () => {
				const clients = [await pool.connect(), await pool.connect()];
				const seen = [];
				for (const client of clients) {
					const { rows } = await client.query("select pg_backend_pid() as pid");
					const prepared = await statements(client);
					seen.push([rows[0].pid, prepared.map((s) => [NAME.test(s.name), Number(s.custom)])]);
				}
				for (const client of clients) client.release();
				return seen.sort((x, y) => x[0] - y[0]);
			};
			expect(await both()).toEqual([1n, 1n]);
			const cold = await pids();
			expect(cold.map(([, s]) => s)).toEqual([[[true, 1]], [[true, 1]]]);
			expect(await both()).toEqual([1n, 1n]);
			const warm = await pids();
			expect(warm.map(([pid]) => pid)).toEqual(cold.map(([pid]) => pid));
			expect(warm.map(([, s]) => s)).toEqual([[[true, 2]], [[true, 2]]]);
			// Retire both sessions. The next ones are cold again and still correct.
			const retired = [await pool.connect(), await pool.connect()];
			for (const client of retired) client.release(true);
			expect(await both()).toEqual([1n, 1n]);
			const churned = await pids();
			expect(churned.map(([, s]) => s)).toEqual([[[true, 1]], [[true, 1]]]);
			for (const [pid] of churned) expect(warm.map(([p]) => p)).not.toContain(pid);
			expect(
				new Set(
					catalogs(calls)
						.slice(1)
						.map((c) => c.name),
				).size,
			).toBe(1);
			expect(releases.every((destroyed) => !destroyed)).toBe(true);
		}, 2);
	},
	"reader",
);

postgres(
	"a conflicting name or a reset session is refused once, discarded and never retried",
	async ({ admin, schema }) => {
		await admin.query(small);
		for (const fault of [
			"server-name",
			"driver-name",
			"discard-all",
			"deallocate-all",
			"replaced",
		] as const)
			await session(async (pool) => {
				const { pool: observed, calls, releases } = observe(pool, direct);
				const executor = await register(schema, observed, "database");
				const reset = !fault.endsWith("name");
				if (reset) expect(await executor.count({ context })).toBe(30n);
				const name =
					catalogs(calls).at(-1)?.name ??
					// The first operation has not run yet. Learn the name on another session.
					(await session(async (another) => {
						const learned = observe(another, direct);
						await (await register(schema, learned.pool, "database")).count({ context });
						return catalogs(learned.calls).at(-1)?.name;
					}));
				if (!name) throw Error("missing name");
				await onSession(pool, async (client) => {
					if (fault === "server-name") await client.query(`prepare ${name} as select 1`);
					if (fault === "driver-name") await client.query({ name, text: "select 1" });
					if (fault === "discard-all") await client.query("discard all");
					if (fault === "deallocate-all") await client.query("deallocate all");
					if (fault === "replaced")
						await client.query(`deallocate ${name}; prepare ${name}(jsonb,text,text) as select 1`);
				});
				calls.length = 0;
				releases.length = 0;
				// The driver still believes in a replaced statement, so its foreign rows reach
				// the decoder. They are refused as a source change on every later operation.
				expect([fault, await code(executor.count({ context }))]).toEqual([
					fault,
					fault === "replaced" ? "SOURCE_CHANGED" : "TRANSACTION_FAILED",
				]);
				expect(calls.map((c) => [c.text.slice(0, 5), c.name, c.failed])).toEqual([
					["BEGIN", undefined, false],
					[calls[1]?.text.slice(0, 5) ?? "", name, fault !== "replaced"],
					["ROLLB", undefined, false],
				]);
				expect(releases).toEqual([fault !== "replaced"]);
				if (fault === "replaced") {
					expect(await code(executor.count({ context }))).toBe("SOURCE_CHANGED");
					(await pool.connect()).release(true);
				}
				expect(await executor.count({ context })).toBe(30n);
				expect(await onSession(pool, statements)).toMatchObject([{ name, custom: "1" }]);
			});
	},
	"reader",
);

postgres(
	"failed statements keep the original codes, rollback and connection handling",
	async ({ admin, schema }) => {
		await admin.query(small);
		const outcomes: unknown[] = [];
		for (const qualification of [undefined, direct])
			await session(async (pool) => {
				let fault = "";
				const {
					pool: observed,
					calls,
					releases,
				} = observe(pool, qualification, async (call, client) => {
					const at = isCatalog(call.text)
						? "catalog"
						: call.text.includes("LIMIT 4097")
							? "authority"
							: call.text.startsWith("SELECT count")
								? "candidate"
								: call.text;
					if (!fault.startsWith(at)) return;
					if (fault.endsWith("server")) await client.query("select 1/0").catch(() => {});
					else if (fault.endsWith("lost")) client.emit("error", Error("connection detail"));
					else throw Error("driver detail");
				});
				const executor = await register(schema, observed, "database");
				const seen: unknown[] = [];
				for (const warm of [false, true])
					for (const at of ["catalog", "authority", "candidate", "COMMIT", "ROLLBACK"])
						for (const kind of ["driver", "server", "lost"]) {
							if (warm) for (let i = 0; i < 6; i++) await executor.count({ context });
							calls.length = 0;
							releases.length = 0;
							fault = `${at}-${kind}`;
							// Reaching ROLLBACK needs a refusal first.
							const result = await code(
								at === "ROLLBACK"
									? executor.page({ ...pageInput(), context, after: "invalid" })
									: executor.count({ context }),
							);
							fault = "";
							seen.push([
								`${at}-${kind}`,
								result,
								calls.map((c) => [c.text.slice(0, 40), c.failed]),
								[...releases],
							]);
							expect(result).not.toBeNull();
							expect(await executor.count({ context })).toBe(30n);
						}
				outcomes.push(seen);
			});
		expect(outcomes[1]).toEqual(outcomes[0]);
	},
	"reader",
);

postgres(
	"a policy refusal keeps the healthy session and its statement for the next operation",
	async ({ admin, schema }) => {
		await admin.query(small);
		await session(async (pool) => {
			const { pool: observed, releases } = observe(pool, direct);
			const executor = await register(schema, observed, "checked");
			await executor.count({ context });
			expect(await code(executor.page(pageInput("invalid")))).toBe("CURSOR_INVALID");
			await executor.count({ context });
			expect(releases.every((destroyed) => !destroyed)).toBe(true);
			expect(await onSession(pool, statements)).toMatchObject([{ custom: "3", generic: "0" }]);
			// Rollback is an ordinary handle on the same session. Retiring drops the name.
			const { pool: ordinary, calls } = observe(pool);
			expect(await (await register(schema, ordinary, "checked")).count({ context })).toBe(30n);
			expect(calls.every((c) => c.name === undefined)).toBe(true);
			expect(await onSession(pool, statements)).toMatchObject([{ custom: "3", generic: "0" }]);
			(await pool.connect()).release(true);
			expect(await onSession(pool, statements)).toEqual([]);
		});
	},
	"reader",
);
