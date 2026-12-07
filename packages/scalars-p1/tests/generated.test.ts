import { describe, expect, test } from "bun:test";
import { type P1Limits, parseP1 } from "../src/index.js";
import { bitsHex } from "./fixture-loader.js";
import { exceedsBound, isCorrectlyRounded, roundsToZero } from "./oracle.js";

const LIMITS: P1Limits = {
	maxBytes: 4096,
	maxDepth: 4,
	maxValues: 16,
	maxObjectMembers: 16,
	maxArrayEntries: 16,
	maxStringBytes: 256,
};

/** mulberry32: a small deterministic generator, so failures reproduce exactly. */
function generator(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

function integer(random: () => number, low: number, high: number): number {
	return low + Math.floor(random() * (high - low + 1));
}

function digits(random: () => number, count: number): string {
	let text = "";
	for (let index = 0; index < count; index++) text += String(integer(random, 0, 9));
	return text;
}

function parseBits(token: string): bigint | string {
	const result = parseP1(new TextEncoder().encode(token), LIMITS);
	if (!result.ok) return result.error.code;
	if (typeof result.value !== "number") throw new Error(`${token} decoded to a non-number`);
	return BigInt(`0x${bitsHex(result.value)}`);
}

/** The exact decimal expansion of `numerator / 2^shift`, with no exponent. */
function binaryFractionDecimal(numerator: bigint, shift: number): string {
	if (shift <= 0) return (numerator << BigInt(-shift)).toString();
	const scaled = (numerator * 5n ** BigInt(shift)).toString().padStart(shift + 1, "0");
	return `${scaled.slice(0, -shift)}.${scaled.slice(-shift)}`;
}

describe("generated exact midpoints between adjacent normal binary64 values", () => {
	// x = significand * 2^(e - 52) with 2^52 <= significand < 2^53 and -20 <= e <= 51, so every
	// midpoint is below 2^53 - 1 and its exact decimal expansion fits well inside 256 bytes.
	const random = generator(0x88_01);
	const cases: { token: string; tie: bigint; above: string; below: string; upper: bigint }[] = [];
	for (let count = 0; count < 1500; count++) {
		const exponent = integer(random, -20, 51);
		const fraction =
			(BigInt(integer(random, 0, 2 ** 26 - 1)) << 26n) | BigInt(integer(random, 0, 2 ** 26 - 1));
		const significand = (1n << 52n) | fraction;
		const negative = random() < 0.5;
		const sign = negative ? 1n << 63n : 0n;
		const lowerBits = sign | (BigInt(exponent + 1023) << 52n) | fraction;
		const upperBits = lowerBits + 1n;
		// Midpoint = (2 * significand + 1) * 2^(e - 53).
		const decimal = binaryFractionDecimal(2n * significand + 1n, 53 - exponent);
		const prefix = negative ? "-" : "";
		const pointed = decimal.includes(".") ? decimal : `${decimal}.0`;
		cases.push({
			token: `${prefix}${decimal}`,
			tie: (fraction & 1n) === 0n ? lowerBits : upperBits,
			above: `${prefix}${pointed}1`,
			below: `${prefix}${pointed.slice(0, -1)}${String(Number(pointed.at(-1)) - 1)}9`,
			upper: upperBits,
		});
	}

	test("each tie rounds to the even neighbour", () => {
		for (const item of cases)
			expect({ token: item.token, bits: parseBits(item.token) }).toEqual({
				token: item.token,
				bits: item.tie,
			});
	});

	test("just above each tie rounds away from zero, just below rounds towards zero", () => {
		for (const item of cases) {
			expect({ token: item.above, bits: parseBits(item.above) }).toEqual({
				token: item.above,
				bits: item.upper,
			});
			expect({ token: item.below, bits: parseBits(item.below) }).toEqual({
				token: item.below,
				bits: item.upper - 1n,
			});
		}
	});

	test("the oracle accepts every generated expectation", () => {
		for (const item of cases.slice(0, 300)) {
			expect(isCorrectlyRounded(item.token, item.tie)).toBe(true);
			expect(isCorrectlyRounded(item.above, item.upper)).toBe(true);
			expect(isCorrectlyRounded(item.below, item.upper - 1n)).toBe(true);
		}
	});
});

describe("generated tokens across the admitted range", () => {
	function check(token: string): void {
		const outcome = parseBits(token);
		if (exceedsBound(token)) {
			expect({ token, outcome }).toEqual({ token, outcome: "number_range" });
			return;
		}
		if (roundsToZero(token)) {
			expect({ token, outcome }).toEqual({ token, outcome: "number_underflow" });
			return;
		}
		if (typeof outcome !== "bigint") throw new Error(`${token} was rejected as ${outcome}`);
		expect({ token, correct: isCorrectlyRounded(token, outcome) }).toEqual({
			token,
			correct: true,
		});
		// Host agreement is a secondary signal only; the oracle above is the correctness check.
		expect(bitsHex(Number(token))).toBe(outcome.toString(16).padStart(16, "0"));
	}

	test("random decimal tokens", () => {
		const random = generator(0x88_02);
		for (let count = 0; count < 3000; count++) {
			const length = integer(random, 1, 40);
			const mantissa = String(integer(random, 1, 9)) + digits(random, length - 1);
			const point = integer(random, 1, length);
			const body =
				point === length ? mantissa : `${mantissa.slice(0, point)}.${mantissa.slice(point)}`;
			const exponent = integer(random, -60, 20);
			check(`${random() < 0.5 ? "-" : ""}${body}e${exponent}`);
		}
	});

	test("tokens near the subnormal range and the underflow threshold", () => {
		const random = generator(0x88_03);
		for (let count = 0; count < 2000; count++) {
			const length = integer(random, 1, 24);
			const mantissa = String(integer(random, 1, 9)) + digits(random, length - 1);
			const exponent = integer(random, -345, -300) - (length - 1);
			check(`${random() < 0.5 ? "-" : ""}${mantissa}e${exponent}`);
		}
	});

	test("tokens near the magnitude bound 2^53 - 1", () => {
		const random = generator(0x88_04);
		for (let count = 0; count < 2000; count++) {
			const delta = BigInt(integer(random, -50, 50));
			const base = (9007199254740991n + delta).toString();
			const suffix = random() < 0.5 ? "" : digits(random, integer(random, 1, 30));
			const shift = random() < 0.7 ? 0 : integer(random, 1, 20);
			const token = `${base}${suffix}e${shift - suffix.length}`;
			check(`${random() < 0.5 ? "-" : ""}${token}`);
		}
	});
});
