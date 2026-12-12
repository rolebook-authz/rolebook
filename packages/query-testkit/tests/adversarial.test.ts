import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryFinding,
	type QueryOracle,
} from "../src/index.js";
import { documentCandidate, listedCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

// Regressions for the PR 1A review and the normative clarifications of 2026-12-11: own data
// only, the authority envelope, every loaded row checked, exact pages by reference position, shape
// before content and candidate failure codes. Each case names the clarification it pins.

const control = documentCandidate();
const base = documentOracle();

function coded(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function throwing(error: unknown): QueryCandidate {
	const fail = async () => Promise.reject(error);
	return { page: fail, count: fail, pageWithTotal: fail };
}

function compare(input: Partial<QueryCase>) {
	return compareAuthorizedList({
		oracle: base,
		candidate: control,
		size: 2,
		maxPages: 10,
		...input,
	});
}

function withPage(page: (size: number, after: string | null) => Promise<unknown>): QueryCandidate {
	return { ...control, page } as unknown as QueryCandidate;
}

function withExact(
	pageWithTotal: (size: number, after: string | null) => Promise<unknown>,
): QueryCandidate {
	return { ...control, pageWithTotal } as unknown as QueryCandidate;
}

/** A two-slot array whose index 0 is inherited from its prototype, not an own entry. */
function inheritedFirst(first: string, second: string): string[] {
	const prototype = Object.assign(Object.create(Array.prototype) as object, { 0: first });
	const keys = new Array<string>(2);
	Object.setPrototypeOf(keys, prototype);
	keys[1] = second;
	return keys;
}

const authorityRefusal = throwing(coded("AUTHORITY_INVALID"));
const resourceRefusal = throwing(coded("RESOURCE_INVALID"));
const WRONG_FAILURE_ALL: QueryFinding[] = [
	{ code: "WRONG_FAILURE", operation: "page" },
	{ code: "WRONG_FAILURE", operation: "count" },
	{ code: "WRONG_FAILURE", operation: "pageWithTotal" },
];

describe("clarification 1: own data only", () => {
	test("a candidate key list with an inherited entry is PAGE_SHAPE, not a dense page", async () => {
		const sparse = withPage(async (size, after) =>
			after === null
				? { keys: inheritedFirst("d2", "d4"), state: "more", cursor: "row:2" }
				: control.page(size, after),
		);
		expect(Array.isArray(inheritedFirst("d2", "d4"))).toBe(true);
		expect((await compare({ candidate: sparse })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
		]);
		const exact = withExact(async (size, after) => {
			const result = await control.pageWithTotal(size, after);
			return after === null
				? { ...result, page: { ...result.page, keys: inheritedFirst("d2", "d4") } }
				: result;
		});
		expect((await compare({ candidate: exact })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("a hole filled from a polluted Array.prototype is still PAGE_SHAPE", async () => {
		const candidate = withPage(async (size, after) => {
			if (after !== null) return control.page(size, after);
			const keys = new Array<string>(2);
			keys[1] = "d4";
			return { keys, state: "more", cursor: "row:2" };
		});
		const prototype = Array.prototype as unknown as Record<number, unknown>;
		prototype[0] = "d2";
		try {
			expect((await compare({ candidate })).findings).toEqual([
				{ code: "PAGE_SHAPE", operation: "page" },
			]);
		} finally {
			delete prototype[0];
		}
	});

	test("an oracle enumeration with an inherited entry rejects the run", async () => {
		const keys = Object.assign(inheritedFirst("d3", "d2"), { length: 2 });
		const oracle: QueryOracle = { ...base, keys: async () => keys };
		await expect(compare({ oracle })).rejects.toThrow(/hole at index 0/);
	});

	test("an undeclared refusal is UNEXPECTED_FAILURE even with a polluted Object.prototype", async () => {
		const refusing: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("BUDGET_EXCEEDED")),
		};
		const prototype = Object.prototype as unknown as Record<string, unknown>;
		prototype.page = "BUDGET_EXCEEDED";
		try {
			expect((await compare({ candidate: refusing })).findings).toEqual([
				{ code: "UNEXPECTED_FAILURE", operation: "page" },
			]);
			expect((await compare({ candidate: refusing, expectedRefusals: {} })).findings).toEqual([
				{ code: "UNEXPECTED_FAILURE", operation: "page" },
			]);
		} finally {
			delete prototype.page;
		}
	});

	test("an inherited expectedRefusals map declares nothing", async () => {
		const refusing: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("BUDGET_EXCEEDED")),
		};
		const input = Object.assign(Object.create({ expectedRefusals: { page: "BUDGET_EXCEEDED" } }), {
			oracle: base,
			candidate: refusing,
			size: 2,
			maxPages: 10,
		}) as QueryCase;
		expect((await compareAuthorizedList(input)).findings).toEqual([
			{ code: "UNEXPECTED_FAILURE", operation: "page" },
		]);
	});
});

describe("clarification 2: authority envelope", () => {
	const authority = async () => base.authority();

	test("a missing policy or binding rejects instead of expecting AUTHORITY_INVALID", async () => {
		const withoutPolicy = {
			...base,
			authority: async () => {
				const { policy: _policy, ...rest } = await authority();
				return rest;
			},
		} as unknown as QueryOracle;
		await expect(compare({ oracle: withoutPolicy, candidate: authorityRefusal })).rejects.toThrow(
			/own policy property/,
		);
		const withoutBinding = {
			...base,
			authority: async () => {
				const { binding: _binding, ...rest } = await authority();
				return rest;
			},
		} as unknown as QueryOracle;
		await expect(compare({ oracle: withoutBinding, candidate: authorityRefusal })).rejects.toThrow(
			/own binding property/,
		);
		const withoutPermission = {
			...base,
			authority: async () => {
				const { permission: _permission, ...rest } = await authority();
				return rest;
			},
		} as unknown as QueryOracle;
		await expect(compare({ oracle: withoutPermission })).rejects.toThrow(/own permission property/);
	});

	test("an inherited authority member is missing", async () => {
		const oracle = {
			...base,
			authority: async () => {
				const { policy, ...rest } = await authority();
				return Object.assign(Object.create({ policy }) as object, rest);
			},
		} as unknown as QueryOracle;
		await expect(compare({ oracle, candidate: authorityRefusal })).rejects.toThrow(
			/own policy property/,
		);
	});

	test("present but invalid values are classified by Core as AUTHORITY_INVALID", async () => {
		for (const override of [{ policy: undefined }, { binding: undefined }, { binding: null }]) {
			const oracle: QueryOracle = {
				...base,
				authority: async () => ({ ...(await authority()), ...override }) as never,
			};
			expect(await compare({ oracle, candidate: authorityRefusal })).toEqual({
				passed: true,
				findings: [],
			});
			expect((await compare({ oracle, candidate: control })).passed).toBe(false);
		}
	});

	test("AUTHORITY_INVALID from a later row takes precedence over an earlier RESOURCE_INVALID", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => {
				if (key === "d3") throw { code: "RESOURCE_INVALID" };
				if (key === "d4") throw { code: "AUTHORITY_INVALID" };
				return base.load(key);
			},
		};
		expect(await compare({ oracle, candidate: authorityRefusal })).toEqual({
			passed: true,
			findings: [],
		});
		expect((await compare({ oracle, candidate: resourceRefusal })).findings).toEqual(
			WRONG_FAILURE_ALL,
		);
	});

	test("otherwise the first failure wins", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => {
				if (key === "d4") throw { code: "AUTHORITY_INVALID" };
				if (key === "d5") throw { code: "RESOURCE_INVALID" };
				return base.load(key);
			},
		};
		expect((await compare({ oracle, candidate: authorityRefusal })).passed).toBe(true);
	});
});

describe("clarification 3: every loaded row is checked", () => {
	// Core snapshots every input it is given (the resource passes through trustedResource, policy and
	// binding are copied at compile and bind time) and the precedence rule fixes the outcome once a
	// row has failed, so whether Core checked a later row leaves no trace in the data or the report.
	// The observation therefore needs a module mock of Core, and contract rule 8 forbids one that
	// other tests can see: it runs in its own `bun test` process.
	test("Core checks every loaded row after an earlier row failed (separate process)", () => {
		const result = spawnSync(
			process.execPath,
			["test", "./tests/isolated/core-checks.isolated.ts"],
			{ cwd: join(import.meta.dir, ".."), encoding: "utf8" },
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(output).toContain("1 pass");
		expect(output).toContain("0 fail");
		expect(result.status).toBe(0);
	});
});

describe("clarification 4: exact pages follow the reference position", () => {
	test("a correctly shaped end page with an outside key reports UNEXPECTED_KEY and MISSING_KEY", async () => {
		// Reference [d2, d4, d5, d1], size 2: the second slice is [d5, d1] and ends the reference.
		const candidate = withExact(async (_size, after) =>
			after === null
				? { page: { keys: ["d2", "d4"], state: "more", cursor: "x1" }, total: 4n }
				: { page: { keys: ["d5", "outside"], state: "end", cursor: null }, total: 4n },
		);
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "outside" },
			{ code: "MISSING_KEY", operation: "pageWithTotal", key: "d1" },
		]);
	});

	test("the same keys tagged more where the reference ends are PAGE_SHAPE", async () => {
		let calls = 0;
		const candidate = withExact(async (_size, after) => {
			calls += 1;
			if (after === null)
				return { page: { keys: ["d2", "d4"], state: "more", cursor: "x1" }, total: 4n };
			if (after === "x1")
				return { page: { keys: ["d5", "outside"], state: "more", cursor: "x2" }, total: 4n };
			return { page: { keys: ["d1"], state: "end", cursor: null }, total: 4n };
		});
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "pageWithTotal", key: "outside" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		expect(calls).toBe(2);
	});

	test("an early end of the right length for its slice is PAGE_SHAPE whatever its keys", async () => {
		const candidate = withExact(async () => ({
			page: { keys: ["d4", "d2"], state: "end", cursor: null },
			total: 4n,
		}));
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "ORDER", operation: "pageWithTotal", key: "d2" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("a duplicated key on a correctly shaped page is DUPLICATE plus MISSING_KEY", async () => {
		const candidate = withExact(async (_size, after) =>
			after === null
				? { page: { keys: ["d2", "d4"], state: "more", cursor: "x1" }, total: 4n }
				: { page: { keys: ["d4", "d1"], state: "end", cursor: null }, total: 4n },
		);
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "DUPLICATE", operation: "pageWithTotal", key: "d4" },
			{ code: "MISSING_KEY", operation: "pageWithTotal", key: "d5" },
		]);
	});

	test("an empty reference requires a single empty end page", async () => {
		const oracle: QueryOracle = { ...base, keys: async () => [] };
		expect(await compare({ oracle, candidate: listedCandidate([]) })).toEqual({
			passed: true,
			findings: [],
		});
		const more = withExact(async () => ({
			page: { keys: [], state: "more", cursor: "x" },
			total: 0n,
		}));
		expect(
			(
				await compare({
					oracle,
					candidate: { ...listedCandidate([]), pageWithTotal: more.pageWithTotal },
				})
			).findings,
		).toEqual([{ code: "PAGE_SHAPE", operation: "pageWithTotal" }]);
	});
});

describe("clarification 5: shape before content", () => {
	const throwingTotal = (page: unknown) => {
		const envelope = { page };
		Object.defineProperty(envelope, "total", {
			get() {
				throw new Error("total read");
			},
		});
		return envelope;
	};

	test("a null page with a throwing total is PAGE_SHAPE, not a rejected run", async () => {
		const candidate = withExact(async () => throwingTotal(null));
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("an incomplete exact page is rejected before its keys or total are read", async () => {
		const page = { state: "incomplete", cursor: "z" };
		Object.defineProperty(page, "keys", {
			get() {
				throw new Error("keys read");
			},
		});
		const candidate = withExact(async () => throwingTotal(page));
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("a throwing page getter or key list getter is PAGE_SHAPE", async () => {
		const envelope = { total: 4n };
		Object.defineProperty(envelope, "page", {
			get() {
				throw new Error("page read");
			},
		});
		expect((await compare({ candidate: withExact(async () => envelope) })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		const page = { state: "more", cursor: "c" };
		Object.defineProperty(page, "keys", {
			get() {
				throw new Error("keys read");
			},
		});
		expect((await compare({ candidate: withPage(async () => page) })).findings).toEqual([
			{ code: "PAGE_SHAPE", operation: "page" },
		]);
	});

	test("a structurally valid page with an unreadable total is TOTAL and the traversal continues", async () => {
		const candidate = withExact(async (size, after) => {
			const result = await control.pageWithTotal(size, after);
			return after === null ? throwingTotal(result.page) : result;
		});
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "TOTAL", operation: "pageWithTotal" },
		]);
	});

	test("a wrong-length page still has its total compared before PAGE_SHAPE", async () => {
		const candidate = withExact(async () => ({
			page: { keys: ["d2"], state: "end", cursor: null },
			total: 1n,
		}));
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "TOTAL", operation: "pageWithTotal" },
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});
});

describe("clarification 6: ORDER and incomplete pages", () => {
	test("ORDER compares with the previously observed expected key, across unexpected keys", async () => {
		const findings = (await compare({ candidate: listedCandidate(["d4", "x", "d2", "d5", "d1"]) }))
			.findings;
		expect(findings.filter((finding) => finding.operation === "page")).toEqual([
			{ code: "UNEXPECTED_KEY", operation: "page", key: "x" },
			{ code: "ORDER", operation: "page", key: "d2" },
		]);
	});

	test("an incomplete ordinary page may hold zero to size keys", async () => {
		const pages = [
			{ keys: [], state: "incomplete", cursor: "c1" },
			{ keys: ["d2"], state: "incomplete", cursor: "c2" },
			{ keys: ["d4", "d5"], state: "incomplete", cursor: "c3" },
			{ keys: ["d1"], state: "end", cursor: null },
		];
		let call = 0;
		expect(await compare({ candidate: withPage(async () => pages[call++]) })).toEqual({
			passed: true,
			findings: [],
		});
	});
});

describe("clarification 7: candidate failure codes", () => {
	const unreadable = new Proxy(
		{},
		{
			get() {
				throw new Error("code read");
			},
		},
	);

	test("a thrown value whose code cannot be read is WRONG_FAILURE when a failure was expected", async () => {
		const oracle: QueryOracle = {
			...base,
			authority: async () => Promise.reject({ code: "AUTHORITY_INVALID" }),
		};
		expect((await compare({ oracle, candidate: throwing(unreadable) })).findings).toEqual(
			WRONG_FAILURE_ALL,
		);
		expect(
			(
				await compare({
					candidate: { ...control, count: throwing(unreadable).count },
					expectedRefusals: { count: "PLAN_UNSUPPORTED" },
				})
			).findings,
		).toEqual([{ code: "WRONG_FAILURE", operation: "count" }]);
	});

	test("a code on a plain thrown object is compared without requiring Error", async () => {
		expect(
			await compare({
				candidate: { ...control, count: async () => Promise.reject({ code: "PLAN_UNSUPPORTED" }) },
				expectedRefusals: { count: "PLAN_UNSUPPORTED" },
			}),
		).toEqual({ passed: true, findings: [] });
	});

	test("a codeless or unreadable throw on an ordinary operation is UNEXPECTED_FAILURE", async () => {
		expect((await compare({ candidate: throwing(unreadable) })).findings).toEqual([
			{ code: "UNEXPECTED_FAILURE", operation: "page" },
			{ code: "UNEXPECTED_FAILURE", operation: "count" },
			{ code: "UNEXPECTED_FAILURE", operation: "pageWithTotal" },
		]);
	});
});

describe("adversarial probes", () => {
	test("frozen and sealed pages and key lists are accepted from a correct candidate", async () => {
		const candidate: QueryCandidate = {
			page: async (size, after) => Object.freeze({ ...(await control.page(size, after)) }),
			count: () => control.count(),
			pageWithTotal: async (size, after) => {
				const result = await control.pageWithTotal(size, after);
				return Object.seal({
					page: Object.freeze({ ...result.page, keys: Object.freeze([...result.page.keys]) }),
					total: result.total,
				});
			},
		};
		expect(await compare({ candidate })).toEqual({ passed: true, findings: [] });
	});

	test("array-likes, wrong tags and non-string cursors never pass", async () => {
		const pages: unknown[] = [
			{ keys: { 0: "d2", 1: "d4", length: 2 }, state: "more", cursor: "c" },
			{ keys: ["d2", "d4"], state: "MORE", cursor: "c" },
			{ keys: ["d2", "d4", "d5", "d1"], state: "End", cursor: null },
			{ keys: ["d2", "d4"], state: "more", cursor: 1 },
			{ keys: ["d2", "d4", "d5", "d1"], state: "end", cursor: undefined },
			{ keys: ["d2", "d4", "d5", "d1"], state: "end" },
		];
		for (const page of pages) {
			const report = await compare({ candidate: withPage(async () => page), size: 4 });
			expect(report.findings).toEqual([{ code: "PAGE_SHAPE", operation: "page" }]);
		}
	});

	test("a key list proxy whose descriptor trap throws is PAGE_SHAPE", async () => {
		const keys = new Proxy(["d2", "d4"], {
			getOwnPropertyDescriptor() {
				throw new Error("trap");
			},
		});
		const report = await compare({
			candidate: withPage(async () => ({ keys, state: "more", cursor: "c" })),
		});
		expect(report.findings).toEqual([{ code: "PAGE_SHAPE", operation: "page" }]);
	});

	test("numeric and string totals are TOTAL on every exact page", async () => {
		for (const total of [4, "4", 4.0, { valueOf: () => 4n }]) {
			const candidate = withExact(async (size, after) => ({
				page: (await control.pageWithTotal(size, after)).page,
				total,
			}));
			expect((await compare({ candidate })).findings).toEqual([
				{ code: "TOTAL", operation: "pageWithTotal" },
				{ code: "TOTAL", operation: "pageWithTotal" },
			]);
		}
	});
});
