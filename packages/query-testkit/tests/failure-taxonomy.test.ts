import { describe, expect, test } from "bun:test";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryOracle,
} from "../src/index.js";
import { documentCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

// Merge case 14.

const control = documentCandidate();

function coded(code: string): Error {
	return Object.assign(new Error(code), { code });
}

function throwing(error: unknown): QueryCandidate {
	return {
		page: async () => {
			throw error;
		},
		count: async () => {
			throw error;
		},
		pageWithTotal: async () => {
			throw error;
		},
	};
}

const emptySuccess: QueryCandidate = {
	page: async () => ({ keys: [], state: "end", cursor: null }),
	count: async () => 0n,
	pageWithTotal: async () => ({ page: { keys: [], state: "end", cursor: null }, total: 0n }),
};

/** The reference loader fails with RESOURCE_INVALID on d4, after d2 was allowed. */
function resourceFailure(): QueryOracle {
	const base = documentOracle();
	return {
		authority: () => base.authority(),
		keys: () => base.keys(),
		load: async (key) => {
			if (key === "d4") throw { code: "RESOURCE_INVALID" };
			return base.load(key);
		},
	};
}

async function compare(input: Partial<QueryCase> & Pick<QueryCase, "candidate">) {
	return compareAuthorizedList({ oracle: documentOracle(), size: 2, maxPages: 10, ...input });
}

describe("failure-taxonomy (merge case 14)", () => {
	test("a resource error after an allowed key expects RESOURCE_INVALID from every operation", async () => {
		expect(await compare({ oracle: resourceFailure(), candidate: control })).toEqual({
			passed: false,
			findings: [
				{ code: "FALSE_SUCCESS", operation: "page" },
				{ code: "FALSE_SUCCESS", operation: "count" },
				{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
			],
		});
		expect(await compare({ oracle: resourceFailure(), candidate: emptySuccess })).toEqual({
			passed: false,
			findings: [
				{ code: "FALSE_SUCCESS", operation: "page" },
				{ code: "FALSE_SUCCESS", operation: "count" },
				{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
			],
		});
		expect(
			await compare({ oracle: resourceFailure(), candidate: throwing(coded("RESOURCE_INVALID")) }),
		).toEqual({ passed: true, findings: [] });
	});

	test("a wrong code, a codeless error or a thrown primitive is WRONG_FAILURE", async () => {
		for (const error of [
			coded("AUTHORITY_INVALID"),
			new Error("plain"),
			"RESOURCE_INVALID",
			null,
		]) {
			expect(await compare({ oracle: resourceFailure(), candidate: throwing(error) })).toEqual({
				passed: false,
				findings: [
					{ code: "WRONG_FAILURE", operation: "page" },
					{ code: "WRONG_FAILURE", operation: "count" },
					{ code: "WRONG_FAILURE", operation: "pageWithTotal" },
				],
			});
		}
	});

	test("a synchronous throw is handled like a rejection", async () => {
		const sync = {
			page: () => {
				throw coded("RESOURCE_INVALID");
			},
			count: () => {
				throw coded("RESOURCE_INVALID");
			},
			pageWithTotal: () => {
				throw coded("RESOURCE_INVALID");
			},
		} as unknown as QueryCandidate;
		expect(await compare({ oracle: resourceFailure(), candidate: sync })).toEqual({
			passed: true,
			findings: [],
		});
	});

	test("a Core decision other than allow or deny after preflight expects RESOURCE_INVALID", async () => {
		const base = documentOracle();
		const oracle: QueryOracle = {
			authority: () => base.authority(),
			keys: () => base.keys(),
			// Drops the organization root from d5's ancestry: Core answers RESOURCE_MISMATCH.
			load: async (key) => {
				const resource = await base.load(key);
				return key === "d5" ? { ...resource, ancestors: resource.ancestors.slice(0, 1) } : resource;
			},
		};
		expect((await compare({ oracle, candidate: control })).findings).toEqual([
			{ code: "FALSE_SUCCESS", operation: "page" },
			{ code: "FALSE_SUCCESS", operation: "count" },
			{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
		]);
		// The same malformed row: RESOURCE_INVALID passes, AUTHORITY_INVALID is the wrong failure.
		expect(await compare({ oracle, candidate: throwing(coded("RESOURCE_INVALID")) })).toEqual({
			passed: true,
			findings: [],
		});
		expect(
			(await compare({ oracle, candidate: throwing(coded("AUTHORITY_INVALID")) })).findings,
		).toEqual([
			{ code: "WRONG_FAILURE", operation: "page" },
			{ code: "WRONG_FAILURE", operation: "count" },
			{ code: "WRONG_FAILURE", operation: "pageWithTotal" },
		]);
	});

	test("each expected-failure operation is called exactly once, in order, from a null cursor", async () => {
		const calls: unknown[][] = [];
		const recording = (code: string): QueryCandidate => ({
			page: async (size, after) => {
				calls.push(["page", size, after]);
				throw coded(code);
			},
			count: async (...rest: unknown[]) => {
				calls.push(["count", ...rest]);
				throw coded(code);
			},
			pageWithTotal: async (size, after) => {
				calls.push(["pageWithTotal", size, after]);
				throw coded(code);
			},
		});
		const once = [["page", 2, null], ["count"], ["pageWithTotal", 2, null]];
		expect(
			await compare({ oracle: resourceFailure(), candidate: recording("RESOURCE_INVALID") }),
		).toEqual({ passed: true, findings: [] });
		expect(calls).toEqual(once);
		calls.length = 0;
		expect(
			(await compare({ oracle: resourceFailure(), candidate: recording("AUTHORITY_INVALID") }))
				.findings,
		).toHaveLength(3);
		expect(calls).toEqual(once);
		calls.length = 0;
		expect(
			await compare({
				candidate: recording("BUDGET_EXCEEDED"),
				expectedRefusals: {
					page: "BUDGET_EXCEEDED",
					count: "BUDGET_EXCEEDED",
					pageWithTotal: "BUDGET_EXCEEDED",
				},
			}),
		).toEqual({ passed: true, findings: [] });
		expect(calls).toEqual(once);
	});

	test("an accidental oracle failure rejects the run instead of passing", async () => {
		const base = documentOracle();
		const boom = new Error("reference SQL failed");
		const oracle: QueryOracle = {
			authority: () => base.authority(),
			keys: () => base.keys(),
			load: async () => {
				throw boom;
			},
		};
		await expect(compare({ oracle, candidate: throwing(coded("RESOURCE_INVALID")) })).rejects.toBe(
			boom,
		);
		const keysFailure: QueryOracle = { ...base, keys: async () => Promise.reject(boom) };
		await expect(compare({ oracle: keysFailure, candidate: control })).rejects.toBe(boom);
		const authorityFailure: QueryOracle = { ...base, authority: async () => Promise.reject(boom) };
		await expect(compare({ oracle: authorityFailure, candidate: control })).rejects.toBe(boom);
	});

	test("a candidate throw after a successful page is UNEXPECTED_FAILURE without missing keys", async () => {
		const candidate: QueryCandidate = {
			page: async (size, after) => {
				if (after !== null) throw coded("TRANSACTION_FAILED");
				return control.page(size, after);
			},
			count: () => control.count(),
			pageWithTotal: async (size, after) => {
				if (after !== null) throw new Error("connection reset");
				return control.pageWithTotal(size, after);
			},
		};
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "UNEXPECTED_FAILURE", operation: "page" },
			{ code: "UNEXPECTED_FAILURE", operation: "pageWithTotal" },
		]);
		const countFailure: QueryCandidate = {
			...control,
			count: async () => Promise.reject(coded("X")),
		};
		expect((await compare({ candidate: countFailure })).findings).toEqual([
			{ code: "UNEXPECTED_FAILURE", operation: "count" },
		]);
	});

	test("a count of the wrong type is TOTAL even when equal in magnitude", async () => {
		for (const value of [4, "4", null]) {
			const candidate = { ...control, count: async () => value } as unknown as QueryCandidate;
			expect((await compare({ candidate })).findings).toEqual([
				{ code: "TOTAL", operation: "count" },
			]);
		}
		const wrong: QueryCandidate = { ...control, count: async () => 5n };
		expect((await compare({ candidate: wrong })).findings).toEqual([
			{ code: "TOTAL", operation: "count" },
		]);
	});

	test("a changed continuation total is TOTAL once for that response", async () => {
		const candidate: QueryCandidate = {
			...control,
			pageWithTotal: async (size, after) => {
				const result = await control.pageWithTotal(size, after);
				return after === null ? result : { ...result, total: 5n };
			},
		};
		expect((await compare({ candidate })).findings).toEqual([
			{ code: "TOTAL", operation: "pageWithTotal" },
		]);
		const numeric = {
			...control,
			pageWithTotal: async (size: number, after: string | null) => ({
				...(await control.pageWithTotal(size, after)),
				total: 4,
			}),
		} as unknown as QueryCandidate;
		expect((await compare({ candidate: numeric })).findings).toEqual([
			{ code: "TOTAL", operation: "pageWithTotal" },
			{ code: "TOTAL", operation: "pageWithTotal" },
		]);
	});

	test("a declared budget refusal: empty success is FALSE_SUCCESS, the intended code passes", async () => {
		const refusing: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("BUDGET_EXCEEDED")),
		};
		expect(
			await compare({ candidate: refusing, expectedRefusals: { page: "BUDGET_EXCEEDED" } }),
		).toEqual({ passed: true, findings: [] });
		const empty: QueryCandidate = { ...control, page: emptySuccess.page };
		expect(
			(await compare({ candidate: empty, expectedRefusals: { page: "BUDGET_EXCEEDED" } })).findings,
		).toEqual([{ code: "FALSE_SUCCESS", operation: "page" }]);
		const wrong: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("PLAN_UNSUPPORTED")),
		};
		expect(
			(await compare({ candidate: wrong, expectedRefusals: { page: "BUDGET_EXCEEDED" } })).findings,
		).toEqual([{ code: "WRONG_FAILURE", operation: "page" }]);
	});

	test("refusals can be declared for count and pageWithTotal independently", async () => {
		const candidate: QueryCandidate = {
			page: control.page,
			count: async () => Promise.reject(coded("PLAN_UNSUPPORTED")),
			pageWithTotal: async () => Promise.reject(coded("TRANSACTION_FAILED")),
		};
		expect(
			await compare({
				candidate,
				expectedRefusals: { count: "PLAN_UNSUPPORTED", pageWithTotal: "TRANSACTION_FAILED" },
			}),
		).toEqual({ passed: true, findings: [] });
		expect(
			(
				await compare({
					candidate: control,
					expectedRefusals: { count: "PLAN_UNSUPPORTED", pageWithTotal: "TRANSACTION_FAILED" },
				})
			).findings,
		).toEqual([
			{ code: "FALSE_SUCCESS", operation: "count" },
			{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
		]);
	});

	test("the reference failure takes precedence over a declared refusal", async () => {
		expect(
			await compare({
				oracle: resourceFailure(),
				candidate: throwing(coded("BUDGET_EXCEEDED")),
				expectedRefusals: { page: "BUDGET_EXCEEDED", count: "BUDGET_EXCEEDED" },
			}),
		).toEqual({
			passed: false,
			findings: [
				{ code: "WRONG_FAILURE", operation: "page" },
				{ code: "WRONG_FAILURE", operation: "count" },
				{ code: "WRONG_FAILURE", operation: "pageWithTotal" },
			],
		});
	});

	test("a malformed refusal map is a configuration error", async () => {
		const invalid: unknown[] = [
			null,
			[],
			"page",
			{ list: "BUDGET_EXCEEDED" },
			{ page: "TIMEOUT" },
			{ page: undefined },
			{ count: 1 },
		];
		for (const expectedRefusals of invalid) {
			await expect(
				compare({ candidate: control, expectedRefusals: expectedRefusals as never }),
			).rejects.toThrow(/query-testkit configuration error/);
		}
	});
});
