import { describe, expect, test } from "bun:test";
import { convertNumber, type NumberOutcome, scanNumber } from "../src/number.js";
import { bitsHex } from "./fixture-loader.js";
import { exceedsBound, isCorrectlyRounded } from "./oracle.js";

const encoder = new TextEncoder();

function convert(text: string): NumberOutcome {
	const bytes = encoder.encode(text);
	const token = scanNumber(bytes, 0);
	if (token === undefined || token.end !== bytes.length) throw new Error(`not a number: ${text}`);
	return convertNumber(bytes, token);
}

/** The raw binary64 bit pattern as 16 hex digits, or the error code. */
function outcomeBits(text: string): string {
	const outcome = convert(text);
	return typeof outcome === "number" ? bitsHex(outcome) : outcome;
}

/** The same exact value spelled with a fraction or an exponent always takes the BigInt path. */
function expectMatchesExactPath(text: string): void {
	const bits = outcomeBits(text);
	expect({ text, bits }).toEqual({ text, bits: outcomeBits(`${text}.0`) });
	expect({ text, bits }).toEqual({ text, bits: outcomeBits(`${text}e0`) });
	if (/^-?0$/.test(text)) return;
	if (exceedsBound(text)) expect({ text, bits }).toEqual({ text, bits: "number_range" });
	else
		expect({ text, correct: isCorrectlyRounded(text, BigInt(`0x${bits}`)) }).toEqual({
			text,
			correct: true,
		});
}

function signed(magnitudes: readonly string[]): string[] {
	return magnitudes.flatMap((magnitude) => [magnitude, `-${magnitude}`]);
}

describe("short plain integers equal the exact BigInt conversion bit for bit", () => {
	test("fixed bit patterns", () => {
		const expected: readonly (readonly [string, string])[] = [
			["0", "0000000000000000"],
			["-0", "8000000000000000"],
			["1", "3ff0000000000000"],
			["-1", "bff0000000000000"],
			["10", "4024000000000000"],
			["999999999999999", "430c6bf52633fff8"],
			["-999999999999999", "c30c6bf52633fff8"],
			["9007199254740991", "433fffffffffffff"],
			["-9007199254740991", "c33fffffffffffff"],
			["9007199254740992", "number_range"],
			["-9007199254740992", "number_range"],
			["0.1", "3fb999999999999a"],
			["-1.5", "bff8000000000000"],
			["1e-1", "3fb999999999999a"],
		];
		for (const [text, bits] of expected)
			expect({ text, bits: outcomeBits(text) }).toEqual({ text, bits });
		expect(Object.is(convert("-0"), -0)).toBe(true);
		expect(Object.is(convert("0"), 0)).toBe(true);
	});

	test("every single digit, in both signs", () => {
		for (const text of signed(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]))
			expectMatchesExactPath(text);
	});

	test("powers of ten and their neighbours, from 1 to 17 digits", () => {
		for (let power = 0n; power <= 16n; power++) {
			const value = 10n ** power;
			for (const text of signed([value, value - 1n, value + 1n].filter((n) => n > 0n).map(String)))
				expectMatchesExactPath(text);
		}
	});

	test("the 15 and 16 digit boundary and the magnitude bound", () => {
		const bound = 2n ** 53n;
		for (const text of signed(
			[10n ** 15n - 1n, 10n ** 15n, 10n ** 15n + 1n, bound - 1n, bound, bound + 1n].map(String),
		))
			expectMatchesExactPath(text);
	});

	test("many digit patterns at every length from 1 to 16", () => {
		// A fixed multiplicative sequence: deterministic, and it varies every digit position.
		let state = 1n;
		for (let length = 1; length <= 16; length++) {
			const low = 10n ** BigInt(length - 1);
			for (let count = 0; count < 200; count++) {
				state = (state * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n;
				for (const text of signed([(low + (state % (9n * low))).toString()]))
					expectMatchesExactPath(text);
			}
		}
	});
});

describe("work done per number", () => {
	/** How often one conversion builds an ArrayBuffer or DataView, or calls BigInt. */
	function work(text: string): { buffers: number; views: number; bigints: number } {
		const bytes = encoder.encode(text);
		const token = scanNumber(bytes, 0);
		if (token === undefined) throw new Error(`not a number: ${text}`);
		const counts = { buffers: 0, views: 0, bigints: 0 };
		const original = { ArrayBuffer, DataView, BigInt };
		try {
			globalThis.ArrayBuffer = new Proxy(original.ArrayBuffer, {
				construct(target, args) {
					counts.buffers += 1;
					return Reflect.construct(target, args) as object;
				},
			});
			globalThis.DataView = new Proxy(original.DataView, {
				construct(target, args) {
					counts.views += 1;
					return Reflect.construct(target, args) as object;
				},
			});
			globalThis.BigInt = new Proxy(original.BigInt, {
				apply(target, self, args) {
					counts.bigints += 1;
					return Reflect.apply(target, self, args) as bigint;
				},
			});
			convertNumber(bytes, token);
		} finally {
			Object.assign(globalThis, original);
		}
		return counts;
	}

	test("a plain integer of 1 to 15 digits allocates no buffer, view or BigInt", () => {
		for (const text of signed(["0", "1", "42", "1000000", "999999999999999"]))
			expect({ text, ...work(text) }).toEqual({ text, buffers: 0, views: 0, bigints: 0 });
	});

	test("16 digits, a fraction or an exponent still use the exact path", () => {
		for (const text of signed(["1000000000000000", "9007199254740991", "1.5", "1.0", "1e0"])) {
			const { buffers, views, bigints } = work(text);
			expect({ text, buffers, views }).toEqual({ text, buffers: 1, views: 1 });
			expect(bigints).toBeGreaterThan(0);
		}
	});
});
