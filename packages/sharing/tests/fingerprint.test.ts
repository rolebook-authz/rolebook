import { describe, expect, test } from "bun:test";
import {
	fingerprint,
	fingerprintMultiset,
	MAX_FINGERPRINT_ARRAY_LENGTH,
	MAX_FINGERPRINT_DEPTH,
	MAX_FINGERPRINT_NODES,
} from "../src/fingerprint.js";

/** `depth` objects nested inside each other, the innermost holding `leaf`. */
function nested(depth: number, leaf: unknown = 1): unknown {
	let value = leaf;
	for (let level = 0; level < depth; level += 1) value = { next: value };
	return value;
}

describe("fingerprints are equal only for the same value", () => {
	const hole: unknown[] = [];
	hole.length = 1;
	const distinct: readonly [string, unknown][] = [
		["null", null],
		["undefined", undefined],
		["true", true],
		["false", false],
		["0", 0],
		["-0", -0],
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
		["-Infinity", Number.NEGATIVE_INFINITY],
		["1.5", 1.5],
		['"1.5"', "1.5"],
		["7", 7],
		['"7"', "7"],
		['"007"', "007"],
		['"null"', "null"],
		['""', ""],
		["[]", []],
		["[null]", [null]],
		["[undefined]", [undefined]],
		["[hole]", hole],
		["[[]]", [[]]],
		["{}", {}],
		["{a: undefined}", { a: undefined }],
		["{a: null}", { a: null }],
		['{a: "u"}', { a: "u" }],
		["null-prototype {}", Object.create(null)],
		["Date(0)", new Date(0)],
		["Date(1)", new Date(1)],
		["invalid Date", new Date(Number.NaN)],
		["10n", 10n],
		["10", 10],
		['"10"', "10"],
		["lone high surrogate", "\uD800"],
		["lone low surrogate", "\uDC00"],
		["replacement character", "�"],
		["[1, 2]", [1, 2]],
		["[2, 1]", [2, 1]],
		['{a: 1, b: "x"}', { a: 1, b: "x" }],
		['{a: "1", b: "x"}', { a: "1", b: "x" }],
		["{ab: 1}", { ab: 1 }],
		["{a: {b: 1}}", { a: { b: 1 } }],
		// Boundary pairs: each pair would encode to the same text without the length prefixes.
		// Between two elements: a2: + sa + ssb and a2: + sas + sb both read "a2:sassb".
		['["a", "sb"]', ["a", "sb"]],
		['["as", "b"]', ["as", "b"]],
		// Between two members: o2: + a + s1b + c + s2 and o2: + a + s1 + bc + s2 both read
		// "o2:as1bcs2".
		['{a: "1b", c: "2"}', { a: "1b", c: "2" }],
		['{a: "1", bc: "2"}', { a: "1", bc: "2" }],
		// Between a key and its value: o1: + as + sx and o1: + a + ssx both read "o1:assx".
		['{as: "x"}', { as: "x" }],
		['{a: "sx"}', { a: "sx" }],
		// A nested array against a flat one: a2: + sx + a1:sy and a2: + sxa1: + sy both read
		// "a2:sxa1:sy".
		['["x", ["y"]]', ["x", ["y"]]],
		['["xa1:", "y"]', ["xa1:", "y"]],
	];

	test("every value of the table has a fingerprint, and all differ pairwise", () => {
		const prints = distinct.map(([label, value]) => {
			const print = fingerprint(value);
			expect([label, typeof print]).toEqual([label, "string"]);
			return [label, print] as const;
		});
		for (let left = 0; left < prints.length; left += 1)
			for (let right = left + 1; right < prints.length; right += 1) {
				const [leftLabel, leftPrint] = prints[left] as (typeof prints)[number];
				const [rightLabel, rightPrint] = prints[right] as (typeof prints)[number];
				expect([leftLabel, rightLabel, leftPrint === rightPrint]).toEqual([
					leftLabel,
					rightLabel,
					false,
				]);
			}
	});

	test("the same value written differently has the same fingerprint", () => {
		const nullPrototype = (entries: [string, unknown][]) =>
			Object.assign(Object.create(null), Object.fromEntries(entries));
		for (const [left, right] of [
			[
				{ a: 1, b: 2 },
				{ b: 2, a: 1 },
			],
			[
				{ x: { c: [1, { e: null, d: "q" }], b: true } },
				{ x: { b: true, c: [1, { d: "q", e: null }] } },
			],
			[
				nullPrototype([
					["a", 1],
					["b", 2],
				]),
				nullPrototype([
					["b", 2],
					["a", 1],
				]),
			],
			[new Date(5), new Date(5)],
			[Object.freeze({ a: [1] }), { a: [1] }],
			[[Number.NaN], [Number.NaN]],
		] as const)
			expect(fingerprint(left)).toBe(fingerprint(right) as string);
		// A multiset ignores element order but not multiplicity.
		expect(fingerprintMultiset([{ a: 1 }, { b: 2 }])).toBe(
			fingerprintMultiset([{ b: 2 }, { a: 1 }]) as string,
		);
		expect(fingerprintMultiset([{ a: 1 }, { a: 1 }])).not.toBe(
			fingerprintMultiset([{ a: 1 }]) as string,
		);
	});
});

describe("a value that cannot be represented faithfully has no fingerprint", () => {
	class Point {
		constructor(readonly x: number) {}
	}
	const withSymbol = { a: 1, [Symbol("k")]: 2 };
	const nonEnumerable = Object.defineProperty({ a: 1 }, "hidden", { value: 2, enumerable: false });
	const accessor = Object.defineProperty({}, "a", { get: () => 1, enumerable: true });
	const cycle: Record<string, unknown> = {};
	cycle.self = cycle;
	const arrayWithKey = Object.assign([1], { extra: true });
	const dateWithKey = Object.assign(new Date(0), { extra: true });
	class LaterDate extends Date {}
	class List extends Array<number> {}
	const sparse: unknown[] = [];
	sparse.length = MAX_FINGERPRINT_ARRAY_LENGTH + 1;
	const unrepresentable: readonly [string, unknown][] = [
		["a function", () => 1],
		["a symbol", Symbol("s")],
		["a Map", new Map([["a", 1]])],
		["a Set", new Set([1])],
		["a class instance", new Point(1)],
		["a boxed number", Object(1)],
		["a typed array", new Uint8Array(1)],
		["an accessor property", accessor],
		["a symbol-keyed property", withSymbol],
		["a non-enumerable property", nonEnumerable],
		["a cycle", cycle],
		["an array with an extra key", arrayWithKey],
		["a Date with an own property", dateWithKey],
		["a Date subclass", new LaterDate(0)],
		["an Array subclass", List.from([1])],
		["an array over the length bound", sparse],
		["a proxy of an object", new Proxy({ a: 1 }, {})],
		["a proxy of an array", new Proxy([1], {})],
		["a proxy of a Date", new Proxy(new Date(0), {})],
		["a function nested in an object", { a: { b: () => 1 } }],
		["nesting beyond the depth bound", nested(MAX_FINGERPRINT_DEPTH + 1)],
	];

	for (const [label, value] of unrepresentable)
		test(label, () => {
			expect(fingerprint(value)).toBeUndefined();
			expect(fingerprint([value])).toBeUndefined();
			expect(fingerprintMultiset([value])).toBeUndefined();
		});

	test("nesting exactly at the depth bound is represented", () => {
		expect(typeof fingerprint(nested(MAX_FINGERPRINT_DEPTH))).toBe("string");
		expect(fingerprintMultiset({ a: 1 })).toBeUndefined();
		const withHole: unknown[] = [1];
		withHole[2] = 2;
		expect(fingerprintMultiset(withHole)).toBeUndefined();
	});
});

describe("element boundaries in a multiset", () => {
	test("elements whose texts would join to the same text stay different", () => {
		// Sorted, the element fingerprints are sa, ssb and sas, sb: both read "m2:sassb" without
		// the length prefixes.
		expect(fingerprintMultiset(["a", "sb"])).not.toBe(fingerprintMultiset(["as", "b"]) as string);
		// Nested arrays: elements a1:sx and a1:sya1:sz against a1:sxa1:sy and a1:sz, sorted and
		// joined, both read "a1:sxa1:sya1:sz" without the prefixes. The helper below computes that
		// unprefixed text, so the test proves the collision is real.
		const left = [["x"], ["ya1:sz"]];
		const right = [["xa1:sy"], ["z"]];
		const unprefixed = (value: readonly (readonly string[])[]) =>
			value
				.map((element) => `a${element.length}:${element.map((item) => `s${item}`).join("")}`)
				.sort()
				.join("");
		expect(unprefixed(left)).toBe(unprefixed(right));
		expect(fingerprintMultiset(left)).not.toBe(fingerprintMultiset(right) as string);
	});
});

describe("the node budget", () => {
	/** An array of `arrays` arrays holding `total` numbers in all: 1 + arrays + total nodes. */
	function wide(arrays: number, total: number): unknown[] {
		const outer: unknown[] = [];
		let left = total;
		for (let index = 0; index < arrays; index += 1) {
			const size = Math.min(left, MAX_FINGERPRINT_ARRAY_LENGTH);
			outer.push(Array.from({ length: size }, () => 0));
			left -= size;
		}
		return outer;
	}

	test("a value of exactly the budget is fingerprinted, and one node more is not", () => {
		const arrays = 10;
		const atBudget = wide(arrays, MAX_FINGERPRINT_NODES - 1 - arrays);
		expect(typeof fingerprint(atBudget)).toBe("string");
		const pastBudget = wide(arrays, MAX_FINGERPRINT_NODES - arrays);
		expect(fingerprint(pastBudget)).toBeUndefined();
		expect(fingerprintMultiset(pastBudget)).toBeUndefined();
	});

	test("a shared subtree counts each time it is reached", () => {
		// 1,001 nodes, referenced from 1,000 places: about a million nodes walked.
		const shared = { values: Array.from({ length: 999 }, () => 1) };
		const fine = Array.from({ length: 100 }, () => shared);
		expect(typeof fingerprint(fine)).toBe("string");
		const tooMuch = Array.from({ length: 1_000 }, () => shared);
		expect(fingerprint(tooMuch)).toBeUndefined();
	});
});

describe("fingerprinting runs no user code", () => {
	test("no getter, toJSON, valueOf, toPrimitive or proxy trap is called", () => {
		const calls: string[] = [];
		const record = (name: string) => () => {
			calls.push(name);
			throw new Error(`${name} must not run`);
		};
		const getter = Object.defineProperty({}, "secret", { get: record("getter"), enumerable: true });
		const withToJSON = { a: 1, toJSON: record("toJSON") };
		const withValueOf = { valueOf: record("valueOf"), [Symbol.toPrimitive]: record("toPrimitive") };
		const traps = new Proxy(
			{ a: 1 },
			{
				get: record("get trap"),
				getOwnPropertyDescriptor: record("descriptor trap"),
				ownKeys: record("ownKeys trap"),
				getPrototypeOf: record("prototype trap"),
			},
		);
		const proxiedDate = new Proxy(new Date(0), { getPrototypeOf: record("date trap") });
		for (const value of [
			getter,
			withToJSON,
			withValueOf,
			traps,
			proxiedDate,
			[traps],
			{ a: getter },
		])
			expect(fingerprint(value)).toBeUndefined();
		expect(calls).toEqual([]);
	});
});
