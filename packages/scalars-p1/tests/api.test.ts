import { describe, expect, test } from "bun:test";
import {
	P1_ERROR_CODES,
	P1_MAX_EXPONENT_DIGITS,
	P1_MAX_MAGNITUDE,
	P1_MAX_NUMBER_TOKEN_BYTES,
	P1_SCALAR_PROFILE,
	type P1Limits,
	type P1Result,
	parseP1,
} from "../src/index.js";
import { copyInput } from "../src/input.js";

const LIMITS: P1Limits = {
	maxBytes: 1 << 20,
	maxDepth: 32,
	maxValues: 65536,
	maxObjectMembers: 4096,
	maxArrayEntries: 4096,
	maxStringBytes: 1 << 20,
};

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const parse = (input: unknown, limits: unknown = LIMITS): P1Result =>
	parseP1(input as Uint8Array, limits as P1Limits);
const code = (result: P1Result): string | undefined => (result.ok ? undefined : result.error.code);

describe("public constants", () => {
	test("the agreed error codes, in order", () => {
		expect([...P1_ERROR_CODES]).toEqual([
			"input_type",
			"invalid_limits",
			"byte_limit",
			"invalid_utf8",
			"invalid_json",
			"duplicate_key",
			"invalid_unicode",
			"number_limit",
			"number_range",
			"number_underflow",
			"depth_limit",
			"value_limit",
			"member_limit",
			"array_limit",
			"string_limit",
		]);
		expect(Object.isFrozen(P1_ERROR_CODES)).toBe(true);
	});

	test("profile identifier and numeric caps", () => {
		expect(P1_SCALAR_PROFILE).toBe("rolebook/scalars-p1/v1");
		expect(P1_MAX_NUMBER_TOKEN_BYTES).toBe(256);
		expect(P1_MAX_EXPONENT_DIGITS).toBe(6);
		expect(P1_MAX_MAGNITUDE).toBe(2 ** 53 - 1);
	});
});

describe("input type", () => {
	const rejected: [string, unknown][] = [
		["a string", "[]"],
		["a number array", [0x5b, 0x5d]],
		["an ArrayBuffer", new ArrayBuffer(2)],
		["a DataView", new DataView(new ArrayBuffer(2))],
		["an Int8Array", new Int8Array([0x5b, 0x5d])],
		["a Uint8ClampedArray", new Uint8ClampedArray([0x5b, 0x5d])],
		["a Uint16Array", new Uint16Array([0x5b, 0x5d])],
		["null", null],
		["undefined", undefined],
		["a plain object", { length: 0 }],
		["a spoofed toStringTag", { [Symbol.toStringTag]: "Uint8Array", length: 2, 0: 0x5b, 1: 0x5d }],
		["a proxy of a Uint8Array", new Proxy(encode("[]"), {})],
		["an object inheriting from Uint8Array.prototype", Object.create(Uint8Array.prototype)],
	];

	test.each(rejected)("%s is input_type", (_name, input) => {
		expect(code(parse(input))).toBe("input_type");
	});

	test("input type is checked before limits", () => {
		expect(code(parse("[]", null))).toBe("input_type");
	});

	test("a Buffer and a Uint8Array subclass are accepted", () => {
		class Bytes extends Uint8Array {}
		expect(parse(Buffer.from("[1]"))).toEqual({ ok: true, value: [1] });
		expect(parse(Bytes.from(encode("[2]")))).toEqual({ ok: true, value: [2] });
	});

	test("only the view's own window is read", () => {
		const backing = encode('xx["in"]yy');
		expect(parse(backing.subarray(2, 8))).toEqual({ ok: true, value: ["in"] });
	});

	function detachedView(): Uint8Array {
		const buffer = new ArrayBuffer(2);
		const view = new Uint8Array(buffer);
		view.set([0x5b, 0x5d]);
		(buffer as unknown as { transfer(): ArrayBuffer }).transfer();
		return view;
	}

	test("a detached input is input_type, never a crash", () => {
		expect(code(parse(detachedView()))).toBe("input_type");
		expect(code(parse(detachedView(), { ...LIMITS, maxBytes: 0 }))).toBe("input_type");
	});

	test("detachment is found at the copy, after limits: invalid limits win", () => {
		expect(code(parse(detachedView(), null))).toBe("invalid_limits");
		expect(code(parse(detachedView(), { ...LIMITS, maxDepth: -1 }))).toBe("invalid_limits");
	});

	test("copyInput reports a catchable allocation failure as undefined", () => {
		// A negative length throws RangeError from the constructor without allocating anything.
		expect(copyInput(encode("[]"), -1)).toBeUndefined();
	});

	test("an own length property or overridden prototype method cannot change what is read", () => {
		const bytes = encode("[1]");
		Object.defineProperty(bytes, "length", { value: 1 });
		Object.defineProperty(bytes, "set", { value: () => undefined });
		expect(parse(bytes)).toEqual({ ok: true, value: [1] });
	});
});

describe("limits validation", () => {
	test("a null-prototype limits object is accepted", () => {
		const limits = Object.assign(Object.create(null) as object, LIMITS);
		expect(parse(encode("1"), limits)).toEqual({ ok: true, value: 1 });
	});

	test("accessors are rejected without being invoked", () => {
		let reads = 0;
		const limits = { ...LIMITS };
		Object.defineProperty(limits, "maxDepth", {
			enumerable: true,
			get() {
				reads += 1;
				return 32;
			},
		});
		expect(code(parse(encode("1"), limits))).toBe("invalid_limits");
		expect(reads).toBe(0);
	});

	test("an accessor is rejected even when Object.prototype.value is polluted", () => {
		let reads = 0;
		const limits = { ...LIMITS };
		// Defined before the pollution: defineProperty would otherwise see the inherited `value`.
		Object.defineProperty(limits, "maxDepth", {
			enumerable: true,
			get() {
				reads += 1;
				return 32;
			},
		});
		let result: P1Result | undefined;
		Object.defineProperty(Object.prototype, "value", {
			value: 32,
			configurable: true,
			writable: true,
			enumerable: false,
		});
		try {
			result = parse(encode("1"), limits);
		} finally {
			delete (Object.prototype as Record<string, unknown>)["value"];
		}
		expect(Object.hasOwn(Object.prototype, "value")).toBe(false);
		expect(result === undefined ? "missing" : code(result)).toBe("invalid_limits");
		expect(reads).toBe(0);
	});

	test("a symbol key is an extra field", () => {
		expect(code(parse(encode("1"), { ...LIMITS, [Symbol("extra")]: 1 }))).toBe("invalid_limits");
	});

	test("a class instance is rejected", () => {
		class Budgets {
			maxBytes = 10;
			maxDepth = 1;
			maxValues = 1;
			maxObjectMembers = 1;
			maxArrayEntries = 1;
			maxStringBytes = 1;
		}
		expect(code(parse(encode("1"), new Budgets()))).toBe("invalid_limits");
	});

	test("a proxy whose traps throw is rejected, not propagated", () => {
		const hostile = new Proxy(
			{ ...LIMITS },
			{
				ownKeys() {
					throw new Error("trap");
				},
			},
		);
		expect(code(parse(encode("1"), hostile))).toBe("invalid_limits");
	});

	test.each([
		["Infinity", Number.POSITIVE_INFINITY],
		["NaN", Number.NaN],
		["a bigint", 10n],
		["a boxed number", Object(10)],
	])("%s as a budget is rejected", (_name, budget) => {
		expect(code(parse(encode("1"), { ...LIMITS, maxBytes: budget }))).toBe("invalid_limits");
	});

	test("negative zero is a zero budget", () => {
		expect(code(parse(encode("[]"), { ...LIMITS, maxDepth: -0 }))).toBe("depth_limit");
	});
});

describe("decoded values", () => {
	test("objects are fresh, null-prototype and keep prototype-named keys as own data", () => {
		const bytes = encode('{"__proto__":{"polluted":true},"constructor":1}');
		const first = parse(bytes);
		const second = parse(bytes);
		if (!first.ok || !second.ok) throw new Error("expected values");
		expect(first.value).not.toBe(second.value);
		const value = first.value as Record<string, unknown>;
		expect(Object.getPrototypeOf(value)).toBeNull();
		expect(Object.keys(value)).toEqual(["__proto__", "constructor"]);
		const protoMember = Reflect.getOwnPropertyDescriptor(value, "__proto__");
		expect(protoMember).toBeDefined();
		const protoValue: unknown = protoMember?.value;
		if (protoValue === null || typeof protoValue !== "object")
			throw new Error("the __proto__ member is not an object");
		expect(Object.getPrototypeOf(protoValue)).toBeNull();
		expect(Reflect.getOwnPropertyDescriptor(protoValue, "polluted")?.value).toBe(true);
		expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
		value["constructor"] = 2;
		expect(value["constructor"]).toBe(2);
	});

	test("the result does not observe later changes to the input bytes", () => {
		const bytes = encode('["ab"]');
		const result = parse(bytes);
		bytes.fill(0x20);
		expect(result).toEqual({ ok: true, value: ["ab"] });
	});

	test("deep nesting is iterative and bounded only by maxDepth", () => {
		const depth = 100_000;
		const deep = encode(`${"[".repeat(depth)}${"]".repeat(depth)}`);
		const limits = { ...LIMITS, maxBytes: deep.length, maxDepth: depth, maxValues: depth };
		const result = parse(deep, limits);
		expect(result.ok).toBe(true);
		expect(code(parse(deep, { ...limits, maxDepth: depth - 1 }))).toBe("depth_limit");
	});

	test("long strings decode exactly across internal chunk boundaries", () => {
		const text = `${"a".repeat(8191)}\u{1F600}${"é".repeat(9000)}${"€".repeat(5000)}`;
		const escaped = `${"b".repeat(8190)}\\uD83D\\uDE00${"\\u00e9".repeat(3)}`;
		expect(parse(encode(JSON.stringify(text)))).toEqual({ ok: true, value: text });
		expect(parse(encode(`"${escaped}"`))).toEqual({
			ok: true,
			value: `${"b".repeat(8190)}\u{1F600}${"é".repeat(3)}`,
		});
	});
});

describe("robustness and differential sanity against the host JSON parser", () => {
	/** Deep equality that ignores prototypes and distinguishes -0 from +0. */
	function same(left: unknown, right: unknown): boolean {
		if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
			return Object.is(left, right);
		if (Array.isArray(left) !== Array.isArray(right)) return false;
		const leftKeys = Object.keys(left);
		const rightKeys = Object.keys(right);
		if (leftKeys.length !== rightKeys.length) return false;
		return leftKeys.every(
			(key) =>
				Object.hasOwn(right, key) &&
				same((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
		);
	}

	function generator(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state / 4294967296;
		};
	}

	test("random byte strings never throw and always return a typed outcome", () => {
		const random = generator(0x88_10);
		for (let count = 0; count < 3000; count++) {
			const bytes = new Uint8Array(Math.floor(random() * 24));
			for (let index = 0; index < bytes.length; index++) bytes[index] = Math.floor(random() * 256);
			const result = parse(bytes);
			if (!result.ok) expect(P1_ERROR_CODES as readonly string[]).toContain(result.error.code);
		}
	});

	test("JSON-like text: P1 never accepts what the host rejects, and agrees on what both accept", () => {
		const alphabet = [
			"[",
			"]",
			"{",
			"}",
			'"',
			'"a"',
			'"\\u0061"',
			'"\\ud800"',
			":",
			",",
			" ",
			"0",
			"1",
			"-",
			".",
			"e",
			"5",
			"9007199254740993",
			"1e-400",
			"true",
			"null",
			"x",
			"\\",
		];
		const random = generator(0x88_11);
		const allowedExtraRejections = new Set([
			"duplicate_key",
			"invalid_unicode",
			"number_limit",
			"number_range",
			"number_underflow",
		]);
		for (let count = 0; count < 20000; count++) {
			let text = "";
			const length = 1 + Math.floor(random() * 10);
			for (let index = 0; index < length; index++)
				text += alphabet[Math.floor(random() * alphabet.length)];
			let host: { ok: true; value: unknown } | { ok: false };
			try {
				host = { ok: true, value: JSON.parse(text) };
			} catch {
				host = { ok: false };
			}
			const result = parse(encode(text));
			if (!host.ok) {
				expect({ text, ok: result.ok }).toEqual({ text, ok: false });
			} else if (result.ok) {
				expect({ text, same: same(result.value, host.value) }).toEqual({ text, same: true });
			} else {
				expect({ text, allowed: allowedExtraRejections.has(result.error.code) }).toEqual({
					text,
					allowed: true,
				});
			}
		}
	});
});
