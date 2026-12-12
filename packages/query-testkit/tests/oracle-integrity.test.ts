import { describe, expect, test } from "bun:test";
import { type BindInput, trustedResource } from "@rolebook/core";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryFinding,
	type QueryOracle,
} from "../src/index.js";
import { documentCandidate, listedCandidate } from "./candidates.js";
import { DOCUMENT_BINDING, documentOracle } from "./reference.js";

// Merge case 15.

const control = documentCandidate();
const base = documentOracle();

function coded(code: string): Error {
	return Object.assign(new Error(code), { code });
}

const emptySuccess = listedCandidate([]);
const authorityRefusal: QueryCandidate = {
	page: async () => Promise.reject(coded("AUTHORITY_INVALID")),
	count: async () => Promise.reject(coded("AUTHORITY_INVALID")),
	pageWithTotal: async () => Promise.reject(coded("AUTHORITY_INVALID")),
};
const FALSE_SUCCESS_ALL: QueryFinding[] = [
	{ code: "FALSE_SUCCESS", operation: "page" },
	{ code: "FALSE_SUCCESS", operation: "count" },
	{ code: "FALSE_SUCCESS", operation: "pageWithTotal" },
];

function compare(input: Partial<QueryCase>) {
	return compareAuthorizedList({
		oracle: base,
		candidate: control,
		size: 2,
		maxPages: 10,
		...input,
	});
}

const emptyUniverse = (overrides: Partial<QueryOracle>): QueryOracle => ({
	...base,
	keys: async () => [],
	...overrides,
});

describe("oracle-integrity (merge case 15)", () => {
	test("a swapped resource identity rejects", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => base.load(key === "d2" ? "d4" : key),
		};
		await expect(compare({ oracle })).rejects.toThrow(/another id/);
	});

	test("a resource of the wrong type rejects", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => trustedResource({ type: "project", id: key }),
		};
		await expect(compare({ oracle })).rejects.toThrow(/type is not "document"/);
	});

	test("a load without a resource reference rejects", async () => {
		for (const value of [null, "d2", {}, { ref: null }]) {
			const oracle = { ...base, load: async () => value } as unknown as QueryOracle;
			await expect(compare({ oracle })).rejects.toThrow(/no resource reference/);
		}
	});

	test("a duplicated or malformed enumeration rejects", async () => {
		const cases: Array<[unknown, RegExp]> = [
			[["d2", "d4", "d2"], /twice/],
			[["d2", 4], /is not a string/],
			[Object.assign(new Array<string>(2), { 0: "d2" }), /hole/],
			["d2", /result is not an array/],
		];
		for (const [keys, message] of cases) {
			const oracle = { ...base, keys: async () => keys } as unknown as QueryOracle;
			await expect(compare({ oracle })).rejects.toThrow(message);
		}
	});

	test("a malformed authority result rejects", async () => {
		const missing = { ...base, authority: async () => null } as unknown as QueryOracle;
		await expect(compare({ oracle: missing })).rejects.toThrow(/must resolve to an object/);
		const permission = {
			...base,
			authority: async () => ({ ...(await base.authority()), permission: 7 }),
		} as unknown as QueryOracle;
		await expect(compare({ oracle: permission })).rejects.toThrow(/string permission/);
	});

	test("an invalid size or maxPages rejects", async () => {
		for (const size of [0, 101, 1.5, Number.NaN, "2", -1]) {
			await expect(compare({ size: size as number })).rejects.toThrow(/size must be/);
		}
		for (const maxPages of [0, 1_000_001, 2 ** 53, Number.POSITIVE_INFINITY]) {
			await expect(compare({ maxPages })).rejects.toThrow(/maxPages must be/);
		}
		expect((await compare({ size: 100, maxPages: 1_000_000 })).passed).toBe(true);
		expect((await compare({ size: 1, maxPages: 4 })).passed).toBe(true);
	});

	test("adapters without the listed functions reject", async () => {
		await expect(compareAuthorizedList(null as never)).rejects.toThrow(/case must be an object/);
		await expect(compare({ oracle: null as never })).rejects.toThrow(/oracle must be an object/);
		await expect(compare({ oracle: { ...base, load: undefined } as never })).rejects.toThrow(
			/oracle\.load must be a function/,
		);
		await expect(compare({ candidate: { ...control, count: 0n } as never })).rejects.toThrow(
			/candidate\.count must be a function/,
		);
	});

	test("a policy error on an empty universe expects AUTHORITY_INVALID", async () => {
		const oracle = emptyUniverse({
			authority: async () => ({
				policy: { resources: {}, roles: { broken: { scope: "nowhere", rules: [] } } } as never,
				binding: DOCUMENT_BINDING,
				permission: "document:read",
			}),
		});
		expect(await compare({ oracle, candidate: emptySuccess })).toEqual({
			passed: false,
			findings: FALSE_SUCCESS_ALL,
		});
		expect(await compare({ oracle, candidate: authorityRefusal })).toEqual({
			passed: true,
			findings: [],
		});
	});

	test("an unrelated unknown-role assignment on an empty universe expects AUTHORITY_INVALID", async () => {
		const binding: BindInput = {
			...DOCUMENT_BINDING,
			assignments: [
				...DOCUMENT_BINDING.assignments,
				{
					subject: { type: "user", id: "someone-else" },
					role: "ghost",
					scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
				},
			],
		};
		const oracle = emptyUniverse({
			authority: async () => ({ ...(await base.authority()), binding }),
		});
		expect((await compare({ oracle, candidate: emptySuccess })).findings).toEqual(
			FALSE_SUCCESS_ALL,
		);
	});

	test("an undeclared permission is part of the authority expectation", async () => {
		const oracle = emptyUniverse({
			authority: async () => ({ ...(await base.authority()), permission: "document:delete" }),
		});
		expect((await compare({ oracle, candidate: authorityRefusal })).passed).toBe(true);
	});

	test("deliberate oracle failures are expectations, not harness errors", async () => {
		const authority = emptyUniverse({
			authority: async () => Promise.reject({ code: "AUTHORITY_INVALID" }),
		});
		expect((await compare({ oracle: authority, candidate: authorityRefusal })).passed).toBe(true);
		const keys = emptyUniverse({ keys: async () => Promise.reject({ code: "RESOURCE_INVALID" }) });
		const resourceRefusal = {
			page: async () => Promise.reject(coded("RESOURCE_INVALID")),
			count: async () => Promise.reject(coded("RESOURCE_INVALID")),
			pageWithTotal: async () => Promise.reject(coded("RESOURCE_INVALID")),
		};
		expect((await compare({ oracle: keys, candidate: resourceRefusal })).passed).toBe(true);
	});

	test("every load is still validated after a deliberate resource failure", async () => {
		const oracle: QueryOracle = {
			...base,
			load: async (key) => {
				if (key === "d3") throw { code: "RESOURCE_INVALID" };
				return base.load(key === "d1" ? "d2" : key);
			},
		};
		await expect(compare({ oracle })).rejects.toThrow(/another id/);
	});

	test("reports are deeply frozen and repeatable", async () => {
		const mutant = listedCandidate(["d4", "x"]);
		const first = await compare({ candidate: mutant });
		const second = await compare({ candidate: mutant });
		expect(second).toEqual(first);
		expect(first.passed).toBe(false);
		expect(Object.isFrozen(first)).toBe(true);
		expect(Object.isFrozen(first.findings)).toBe(true);
		expect(first.findings.every((finding) => Object.isFrozen(finding))).toBe(true);
		const passing = await compare({});
		expect(Object.isFrozen(passing) && Object.isFrozen(passing.findings)).toBe(true);
		expect(await compare({})).toEqual(passing);
	});
});
