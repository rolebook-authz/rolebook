import { expect, test } from "bun:test";
import { type AuthorizationDecision, trustedResource } from "@rolebook/core";
import type { PoolClient } from "pg";
import { ListError, registerQuerySource } from "../src/index.js";
import { col } from "./fixtures.js";
import { postgres } from "./postgres.js";
import {
	type Authority,
	authority,
	compareWider,
	context,
	cursorKey,
	deniedOnly,
	describeRows,
	expectFixture,
	type Finding,
	generate,
	hand,
	type Kind,
	oneMatch,
	type Outcome,
	type Probes,
	probes,
	type Row,
	shrink,
	tenantA,
	xorshift32,
} from "./wider-compare.js";

const clean: Outcome = { findings: [], refusals: [] };

// Distinguish an interrupted comparison from a plan the test never reached.
// It holds finding and refusal codes only, never rows, SQL or connection details.
function evidence(fields: Record<string, unknown>): void {
	console.info(`WIDE_RECORD ${JSON.stringify(fields)}`);
}
const evidenceCodes = (outcome: Outcome) => ({
	findings: outcome.findings.map((f) => `${f.scenario}:${f.code}`),
	refusals: outcome.refusals.map((r) => `${r.scenario}:${r.code}`),
});
const codes = (outcome: Outcome) => outcome.findings.map((f) => [f.scenario, f.code, f.key]);

/** A correct in-memory executor over one fixture, with optional faults. */
function memory(rows: readonly Row[], faults: Partial<Record<string, unknown>> = {}) {
	const expected = expectFixture(rows);
	if (!expected.ok) throw Error("memory needs a valid fixture");
	const slice = <T>(items: readonly T[], size: number, after?: string) => {
		const start = after === undefined ? 0 : Number(after);
		const end = start + size;
		return end < items.length
			? { items: items.slice(start, end), state: "more" as const, cursor: String(end) }
			: { items: items.slice(start), state: "end" as const, cursor: null };
	};
	const keys = (faults.keys as readonly string[] | undefined) ?? expected.keys;
	const labelled = (faults.rows as readonly unknown[] | undefined) ?? expected.rows;
	const listPage = ({ size, after }: { size: number; after?: string }) => {
		const { items, state, cursor } = slice(keys, size, after);
		return { keys: items, state, cursor };
	};
	const rowsPage = (size: number, after?: string) => {
		const { items, state, cursor } = slice(labelled, size, after);
		return { rows: items, state, cursor };
	};
	return {
		async page(q: { size: number; after?: string }) {
			return listPage(q);
		},
		async count() {
			return (faults.count as bigint | undefined) ?? expected.count;
		},
		async pageWithTotal(q: { size: number; after?: string }) {
			return { page: listPage(q), total: (faults.count as bigint | undefined) ?? expected.count };
		},
		async checkKey(_: unknown, key: string) {
			if (Object.hasOwn(faults, `checkKey:${key}`)) return faults[`checkKey:${key}`];
			return expected.decisions.get(key) ?? null;
		},
		async projectPage(q: { size: number; after?: string }) {
			return rowsPage(q.size, q.after);
		},
		async select(_: unknown, shape: { limit: number; after?: string }) {
			return rowsPage(shape.limit, shape.after);
		},
		async aggregate(_: unknown, shape: { group: readonly string[] }) {
			if (shape.group.length === 0)
				return { rows: [faults.global ?? expected.global], state: "end" };
			return { rows: expected.grouped, state: "end" };
		},
	};
}

/** Every probe of an executor that fails as if its authority were invalid, or succeeds empty. */
function refusing(mode: "throw" | "empty") {
	const fail = async (empty: unknown) => {
		if (mode === "throw") throw new ListError("AUTHORITY_INVALID");
		return empty;
	};
	const page = { keys: [], state: "end", cursor: null };
	const rows = { rows: [], state: "end", cursor: null };
	return {
		page: () => fail(page),
		count: () => fail(0n),
		pageWithTotal: () => fail({ page, total: 0n }),
		checkKey: () => fail(null),
		projectPage: () => fail(rows),
		select: () => fail(rows),
		aggregate: () => fail({ rows: [], state: "end" }),
	};
}

test("generator draws and forced rows", () => {
	const next = xorshift32(1);
	expect(next()).toBe(270369);
	const rows = generate(1);
	expect(rows.length).toBe(4 + (270369 % 9) + 1);
	expect(rows[0]).toEqual({ tenant: "a", doc: 1, status: "open", amount: 1 });
	expect(rows[1]).toEqual({ tenant: "a", doc: 2, status: "shut", amount: 2 });
	expect(rows.at(-1)).toEqual({ tenant: "b", doc: 100, status: "open", amount: 100 });
	for (let seed = 1; seed <= 8; seed++) {
		const generated = generate(seed);
		expect(generate(seed)).toEqual(generated);
		for (const row of tenantA(generated)) {
			expect(["open", "shut"]).toContain(row.status);
			expect(row.amount === null || (row.amount >= 0 && row.amount <= 20)).toBe(true);
		}
	}
});

test("hand literals lock expectFixture", () => {
	const subject = { type: "user", id: "u" };
	const handExpected = expectFixture(hand);
	if (!handExpected.ok) throw Error("hand must be valid");
	expect(handExpected.keys).toEqual(["1", "3", "4"]);
	expect(handExpected.count).toBe(3n);
	expect(handExpected.rows).toEqual([
		{ label: "open", amount: "10" },
		{ label: "open", amount: null },
		{ label: "open", amount: "7" },
	]);
	expect(handExpected.global).toEqual({ n: 3n, total: "17", low: "7", high: "10" });
	expect(handExpected.grouped).toEqual([{ label: "open", n: 3n, total: "17" }]);
	expect(handExpected.decisions.get("0")).toBeUndefined();
	expect(handExpected.decisions.get("100")).toBeUndefined();
	const two = handExpected.decisions.get("2") as AuthorizationDecision;
	expect([two.allowed, two.code]).toEqual([false, "EXPLICIT_DENY"]);
	// The checked resource is the document type, its string id, no ancestors and { status }.
	expect(trustedResource({ type: "document", id: "2" }, [], { status: "shut" })).toEqual(
		trustedResource({ type: "document", id: "2" }, [], { status: "shut" }),
	);
	expect(authority(hand).binding.subject).toEqual(subject);
	expect(authority(hand).binding.assignments.map((a) => a.scope.resource.id)).toEqual([
		"1",
		"2",
		"3",
		"4",
	]);

	const denied = expectFixture(deniedOnly);
	if (!denied.ok) throw Error("deniedOnly must be valid");
	expect(denied.keys).toEqual([]);
	expect(denied.count).toBe(0n);
	expect(denied.rows).toEqual([]);
	expect([...denied.decisions].map(([k, d]) => [k, d.code])).toEqual([
		["1", "EXPLICIT_DENY"],
		["2", "EXPLICIT_DENY"],
	]);
	expect(denied.global).toEqual({ n: 0n, total: null, low: null, high: null });
	expect(denied.grouped).toEqual([]);
});

test("a correct in-memory executor passes on every probe", async () => {
	for (const rows of [hand, deniedOnly, oneMatch, generate(3)])
		for (const kind of ["checked", "database"] as const)
			expect(await compareWider(probes(memory(rows), kind), rows)).toEqual(clean);
});

test("a count-preserving key swap is caught by order and membership", async () => {
	const outcome = await compareWider(
		probes(memory(hand, { keys: ["1", "2", "4"] }), "checked"),
		hand,
		{
			sizes: [25],
		},
	);
	expect(outcome.findings).toEqual([
		{ scenario: "list", code: "UNEXPECTED_KEY", operation: "page", key: "2" },
		{ scenario: "list", code: "MISSING_KEY", operation: "page", key: "3" },
		{ scenario: "list", code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "2" },
		{ scenario: "list", code: "MISSING_KEY", operation: "pageWithTotal", key: "3" },
	]);
	expect(outcome.findings.some((f) => f.code === "TOTAL")).toBe(false);
});

test("empty resources and roles require AUTHORITY_INVALID", async () => {
	const invalid: Authority = {
		policy: { resources: {}, roles: {} },
		binding: authority(hand).binding,
	};
	expect(expectFixture(hand, invalid)).toEqual({ ok: false, code: "AUTHORITY_INVALID" });
	for (const kind of ["checked", "database"] as const) {
		const options = { sizes: [25], authority: invalid };
		expect(await compareWider(probes(refusing("throw"), kind), hand, options)).toEqual(clean);
		const empty = await compareWider(probes(refusing("empty"), kind), hand, options);
		const operations = (scenario: Finding["scenario"]) =>
			empty.findings.filter((f) => f.scenario === scenario).map((f) => f.code);
		expect(empty.findings.every((f) => f.code === "FALSE_SUCCESS")).toBe(true);
		expect(operations("list")).toEqual(["FALSE_SUCCESS", "FALSE_SUCCESS", "FALSE_SUCCESS"]);
		expect(operations("point")).toHaveLength(6);
		if (kind === "checked") expect(operations("projection")).toEqual(["FALSE_SUCCESS"]);
		else {
			expect(operations("select")).toEqual(["FALSE_SUCCESS"]);
			expect(operations("aggregate")).toEqual(["FALSE_SUCCESS", "FALSE_SUCCESS"]);
		}
	}
	const wrong = probes(
		{
			...refusing("empty"),
			checkKey: async () => Promise.reject(new ListError("RESOURCE_INVALID")),
		},
		"checked",
	);
	const outcome = await compareWider(wrong, hand, { sizes: [25], authority: invalid });
	expect(outcome.findings.filter((f) => f.scenario === "point").map((f) => f.code)).toEqual(
		Array(6).fill("WRONG_FAILURE"),
	);
});

test("point, projection, select and aggregate faults", async () => {
	const allowed = expectFixture(hand);
	if (!allowed.ok) throw Error("hand must be valid");
	const one = allowed.decisions.get("1");
	const run = (faults: Record<string, unknown>, kind: Kind = "checked") =>
		compareWider(probes(memory(hand, faults), kind), hand, { sizes: [25] }).then(codes);
	expect(await run({ "checkKey:2": one })).toEqual([["point", "POINT", "2"]]);
	expect(await run({ "checkKey:1": null })).toEqual([["point", "POINT_MISSING", "1"]]);
	expect(await run({ "checkKey:0": one })).toEqual([["point", "POINT", "0"]]);
	const eleven = [{ label: "open", amount: "11" }, ...allowed.rows.slice(1)];
	const extra = [
		...allowed.rows.slice(0, 1),
		{ label: "shut", amount: "5" },
		...allowed.rows.slice(1),
	];
	for (const rows of [eleven, extra]) {
		expect(await run({ rows })).toEqual([["projection", "PROJECTION", undefined]]);
		expect(await run({ rows }, "database")).toEqual([["select", "SELECT", undefined]]);
	}
	for (const global of [
		{ ...allowed.global, n: 4n },
		{ ...allowed.global, total: "22" },
	])
		expect(await run({ global }, "database")).toEqual([["aggregate", "AGGREGATE", undefined]]);
	const unsupported = probes(
		{ ...memory(hand), count: async () => Promise.reject(new ListError("PLAN_UNSUPPORTED")) },
		"database",
	);
	expect(await compareWider(unsupported, hand, { sizes: [25] })).toEqual({
		findings: [],
		refusals: [{ scenario: "list", operation: "count", code: "PLAN_UNSUPPORTED" }],
	});
});

test("projection and select require bounded pages and a terminal null cursor", async () => {
	const expected = expectFixture(hand);
	if (!expected.ok) throw Error("hand must be valid");
	for (const [kind, method, scenario, code] of [
		["checked", "projectPage", "projection", "PROJECTION"],
		["database", "select", "select", "SELECT"],
	] as const) {
		for (const fault of ["overfull", "endless", "empty-cursor", "terminal-cursor"]) {
			let i = 0;
			const executor = {
				...memory(hand),
				[method]: async () => {
					if (fault === "overfull") return { rows: expected.rows, state: "end", cursor: null };
					const rows = expected.rows.slice(i * 2, i * 2 + 2);
					i++;
					if (fault === "empty-cursor" && i === 2) return { rows, state: "end", cursor: null };
					if (fault === "terminal-cursor" && i === 2)
						return { rows, state: "end", cursor: "extra" };
					return { rows, state: "more", cursor: fault === "empty-cursor" ? "" : String(i) };
				},
			};
			const result = await compareWider(probes(executor, kind), hand, { sizes: [2] });
			expect(codes(result)).toEqual([[scenario, code, undefined]]);
		}
	}
});

test("a missing required method throws MISSING_METHOD", () => {
	const { projectPage: _, ...database } = memory(hand);
	const { select: __, ...checked } = memory(hand);
	expect(() => probes(database, "checked")).toThrow("MISSING_METHOD");
	expect(() => probes(checked, "database")).toThrow("MISSING_METHOD");
	expect(() => probes(checked, "checked")).not.toThrow();
});

test("shrink keeps only the rows a finding needs", async () => {
	const rows: Row[] = [
		...[1, 2, 3, 4, 5, 6].map((doc) => ({
			tenant: "a" as const,
			doc,
			status: "open" as const,
			amount: doc,
		})),
		{ tenant: "b", doc: 100, status: "open", amount: 100 },
	];
	let calls = 0;
	const shrunk = await shrink(rows, async (candidate) => {
		calls++;
		const docs = candidate.map((row) => row.doc);
		return docs.includes(2) && docs.includes(4);
	});
	expect(shrunk.rows.map((row) => row.doc)).toEqual([2, 4, 100]);
	expect(shrunk.bounded).toBe(false);
	expect(calls).toBeLessThanOrEqual(32);
	expect(shrunk.attempts).toBe(calls);
	const bounded = await shrink(rows, async () => true, Date.now() - 1);
	expect(bounded).toEqual({ rows, attempts: 0, bounded: true });
	let now = 0;
	const last = await shrink(
		rows.filter((row) => row.doc === 1 || row.tenant === "b"),
		async () => {
			now = 100;
			return true;
		},
		50,
		() => now,
	);
	expect(last).toEqual({ rows: rows.slice(6), attempts: 1, bounded: true });
});

const ddl = `create table documents(tenant text not null,doc int4 not null,status varchar(32) not null,amount int4,primary key(tenant,doc))`;

async function seedRows(admin: PoolClient, rows: readonly Row[]) {
	await admin.query("delete from documents");
	for (const row of rows)
		await admin.query("insert into documents(tenant,doc,status,amount) values ($1,$2,$3,$4)", [
			row.tenant,
			row.doc,
			row.status,
			row.amount,
		]);
}

function source(schema: string) {
	return {
		schema,
		table: "documents",
		name: "documents",
		revision: "v1",
		tenant: col("tenant"),
		key: col("doc", "int4"),
		type: "document",
		permission: "document:read",
		ancestors: [],
		facts: [{ fact: "status", value: col("status") }],
		observable: [
			{ name: "status", column: col("status") },
			{ name: "amount", column: col("amount", "int4"), aggregates: ["sum", "min", "max"] },
		],
	} as const;
}

async function register(schema: string, pool: Parameters<typeof registerQuerySource>[0]["pool"]) {
	let current: Authority = authority(hand);
	const base = {
		pool,
		source: source(schema),
		authorityTables: [],
		dimensions: [],
		cursorKey: cursorKey(),
		resolve: async () => current,
	} as const;
	const checked = await registerQuerySource({ ...base, mode: "checked" });
	const registered = Date.now();
	const paths: { name: string; probe: Probes }[] = [
		{ name: "checked", probe: probes(checked, "checked") },
	];
	for (const strategy of ["domain", "occurring"] as const) {
		const db = await registerQuerySource({
			...base,
			mode: "database",
			strategy,
			equalityFacts: ["status"],
		});
		paths.push({ name: strategy, probe: probes(db, "database") });
	}
	return {
		paths,
		base,
		registered,
		use(rows: readonly Row[]) {
			current = authority(rows);
		},
	};
}

postgres(
	"wider parity: hand, deniedOnly and one-match on checked, domain and occurring",
	async ({ schema, pool, admin }) => {
		await admin.query(ddl);
		const { paths, base, use } = await register(schema, pool);
		for (const [name, rows] of [
			["hand", hand],
			["deniedOnly", deniedOnly],
			["oneMatch", oneMatch],
		] as const) {
			await seedRows(admin, rows);
			use(rows);
			for (const path of paths) {
				evidence({ fixture: name, seed: 0, plan: path.name, started: true });
				const outcome = await compareWider(path.probe, rows);
				evidence({ fixture: name, seed: 0, plan: path.name, ...evidenceCodes(outcome) });
				expect({ name, path: path.name, ...outcome }).toEqual({ name, path: path.name, ...clean });
			}
		}

		// An empty checked page on deniedOnly with scanBudget 1 advances its cursor.
		evidence({ fixture: "budget", seed: 0, plan: "checked", started: true });
		await seedRows(admin, deniedOnly);
		use(deniedOnly);
		const budget = await registerQuerySource({ ...base, mode: "checked", scanBudget: 1 });
		const seen = new Set<string>();
		let after: string | undefined;
		let pages = 0;
		for (;;) {
			const page = await budget.page({ context, size: 25, ...(after ? { after } : {}) });
			pages++;
			expect(page.keys).toEqual([]);
			if (page.state === "end") {
				expect(page.cursor).toBeNull();
				break;
			}
			expect(page.cursor.trim()).not.toBe("");
			expect(page.state).toBe("incomplete");
			expect(seen.has(page.cursor)).toBe(false);
			seen.add(page.cursor);
			after = page.cursor;
			if (pages > 4) throw Error("cursor did not reach the end");
		}
		const code = (promise: Promise<unknown>) =>
			promise.then(
				() => "success",
				(error) => (error instanceof ListError ? error.code : "other"),
			);
		const count = await code(budget.count({ context }));
		const pageWithTotal = await code(budget.pageWithTotal({ context, size: 25 }));
		evidence({ fixture: "budget", seed: 0, plan: "checked", pages, count, pageWithTotal });
		expect(pages).toBe(2);
		expect(count).toBe("BUDGET_EXCEEDED");
		expect(pageWithTotal).toBe("BUDGET_EXCEEDED");
	},
	"reader",
);

postgres(
	"wider parity: seeds 1 through 8 on checked, domain and occurring",
	async ({ schema, pool, admin }) => {
		await admin.query(ddl);
		const { paths, use, registered } = await register(schema, pool);
		const deadline = registered + 15_000;
		const failed: {
			seed: number;
			scenario: string;
			code: string;
			rows: ReturnType<typeof describeRows>;
			bounded: boolean;
		}[] = [];
		const unrun: number[] = [];
		const timedOut: number[] = [];
		const refused: { seed: number; scenario: string; code: string }[] = [];
		const passed: number[] = [];
		for (let seed = 1; seed <= 8; seed++) {
			if (Date.now() >= deadline) {
				unrun.push(seed);
				for (const path of paths) evidence({ fixture: "seed", seed, plan: path.name, unrun: true });
				continue;
			}
			const rows = generate(seed);
			let ok = true;
			let started = false;
			let late = false;
			for (const path of paths) {
				const key = { fixture: "seed", seed, plan: path.name };
				if (Date.now() >= deadline) {
					late = true;
					evidence({ ...key, unrun: true });
					continue;
				}
				started = true;
				evidence({ ...key, started: true });
				await seedRows(admin, rows);
				if (Date.now() >= deadline) {
					late = true;
					evidence({ ...key, timedOut: true });
					continue;
				}
				use(rows);
				const outcome = await compareWider(path.probe, rows);
				const expired = Date.now() >= deadline;
				late ||= expired;
				evidence({ ...key, ...evidenceCodes(outcome), timedOut: expired });
				for (const r of outcome.refusals)
					refused.push({ seed, scenario: r.scenario, code: r.code });
				if (outcome.refusals.length) ok = false;
				const first = outcome.findings[0];
				if (!first) continue;
				ok = false;
				const shrunk = await shrink(
					rows,
					async (candidate) => {
						await seedRows(admin, candidate);
						if (Date.now() >= deadline) return false;
						use(candidate);
						const again = await compareWider(path.probe, candidate);
						return again.findings.some(
							(f) => f.scenario === first.scenario && f.code === first.code,
						);
					},
					deadline,
				);
				const failure = {
					seed,
					scenario: first.scenario,
					code: first.code,
					rows: describeRows(shrunk.rows),
					bounded: shrunk.bounded,
				};
				failed.push(failure);
				console.info(`WIDE_SHRINK ${JSON.stringify({ ...failure, plan: path.name })}`);
			}
			// A started seed may time out even during its last comparison. Keep any
			// observed failures or refusals, and never count it as passed or unrun.
			if (!started) unrun.push(seed);
			else if (late) timedOut.push(seed);
			else if (ok) passed.push(seed);
		}
		console.info(
			JSON.stringify({
				suite: "wider-parity",
				refused,
				timedOut,
				passed,
				failed: failed.map(({ seed, scenario, code }) => ({ seed, scenario, code })),
				unrun,
			}),
		);
		if (failed.length) console.info(`Failed seeds: ${JSON.stringify(failed)}.`);
		if (unrun.length) console.info(`Unrun seeds: ${JSON.stringify(unrun)}.`);
		expect(failed).toEqual([]);
		expect(refused).toEqual([]);
		expect(unrun).toEqual([]);
		expect(timedOut).toEqual([]);
		expect(passed).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
	},
	"reader",
);
