import { describe, expect, test } from "bun:test";
import { P1_ERROR_CODES, type P1Limits, P1_SCALAR_PROFILE, parseP1 } from "../src/index.js";
import {
	type FixtureCase,
	evaluateCase,
	loadFixtures,
	numberToken,
	specBytes,
} from "./fixture-loader.js";
import {
	exceedsBound,
	isCorrectlyRounded,
	oracleCanCheck,
	roundsToZero,
	tokenToRational,
} from "./oracle.js";

const file = loadFixtures();
const LIMIT_FIELDS = [
	"maxBytes",
	"maxDepth",
	"maxValues",
	"maxObjectMembers",
	"maxArrayEntries",
	"maxStringBytes",
];

describe("fixture file format", () => {
	test("names this profile and a known format", () => {
		expect(file.profile).toBe(P1_SCALAR_PROFILE);
		expect(file.fixtureFormat).toBe(1);
		expect(Object.keys(file.limitProfiles)).toContain(file.defaultLimits);
	});

	test("limit profiles carry exactly the six budgets", () => {
		for (const profile of Object.values(file.limitProfiles)) {
			expect(Object.keys(profile).sort()).toEqual([...LIMIT_FIELDS].sort());
			for (const value of Object.values(profile)) expect(Number.isSafeInteger(value)).toBe(true);
		}
	});

	test("case ids are unique and every case is well formed", () => {
		const ids = new Set<string>();
		for (const fixture of file.cases) {
			expect(ids.has(fixture.id)).toBe(false);
			ids.add(fixture.id);
			expect(fixture.id).toMatch(/^[a-z0-9-]+\.[a-z0-9-]+$/);
			expect(() => specBytes(fixture.input)).not.toThrow();
			expect(Object.keys(fixture.expect)).toHaveLength(1);
			if ("limitsRaw" in fixture) {
				expect(fixture.limits).toBeUndefined();
				expect(fixture.limitsOverride).toBeUndefined();
				expect(fixture.id.startsWith("invalid-limits.")).toBe(true);
			}
			for (const key of Object.keys(fixture.limitsOverride ?? {}))
				expect(LIMIT_FIELDS).toContain(key);
		}
	});

	test("every error code except input_type is exercised by bytes", () => {
		// input_type concerns the JavaScript argument, not bytes; tests/api.test.ts covers it.
		const used = new Set(
			file.cases.flatMap((fixture) => ("error" in fixture.expect ? [fixture.expect.error] : [])),
		);
		for (const code of P1_ERROR_CODES) if (code !== "input_type") expect(used).toContain(code);
		for (const code of used) expect(P1_ERROR_CODES as readonly string[]).toContain(code);
	});
});

describe("shared fixture conformance", () => {
	test.each(file.cases.map((fixture) => [fixture.id, fixture] as const))(
		"%s",
		(_id, fixture: FixtureCase) => {
			expect(evaluateCase(parseP1, file, fixture)).toBeUndefined();
		},
	);
});

describe("real-profile boundaries the byte-spec format cannot express", () => {
	// 4096 distinct member names need a counter that byte specs lack, so these are generated here.
	const body = file.limitProfiles.body as P1Limits;
	const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

	/** The 4096 distinct two-character ASCII names, plus `extra` when given. */
	function memberNames(extra?: string): string[] {
		const names: string[] = [];
		for (const first of ALPHABET) for (const second of ALPHABET) names.push(first + second);
		if (extra !== undefined) names.push(extra);
		return names;
	}

	function objectBytes(names: readonly string[]): Uint8Array {
		return new TextEncoder().encode(`{${names.map((name) => `"${name}":0`).join(",")}}`);
	}

	test("the body profile has the budgets these cases isolate", () => {
		expect(body.maxObjectMembers).toBe(4096);
		expect(body.maxValues).toBeGreaterThan(4098);
		expect(body.maxBytes).toBeGreaterThan(objectBytes(memberNames("xyz")).length);
	});

	test("4096 members in one object are admitted under the body profile", () => {
		const names = memberNames();
		expect(new Set(names).size).toBe(4096);
		const bytes = objectBytes(names);
		// 4096 members of 6 bytes, 4095 commas and two braces.
		expect(bytes.length).toBe(4096 * 6 + 4095 + 2);
		const result = parseP1(bytes, body);
		if (!result.ok) throw new Error(`expected a value, got ${result.error.code}`);
		const value = result.value as Record<string, unknown>;
		expect(Object.getPrototypeOf(value)).toBeNull();
		expect(Object.keys(value).sort()).toEqual([...names].sort());
		for (const name of names) expect(Object.is(value[name], 0)).toBe(true);
	});

	test("a distinct 4097th member is member_limit under the body profile", () => {
		const names = memberNames("xyz");
		expect(new Set(names).size).toBe(4097);
		expect(parseP1(objectBytes(names), body)).toEqual({
			ok: false,
			error: { code: "member_limit" },
		});
	});
});

describe("fixture expectations agree with the independent oracle", () => {
	// Bare number tokens under the default budgets, where only numeric rules can apply.
	const numeric = file.cases.flatMap((fixture) => {
		const token = numberToken(fixture);
		const defaultBudgets =
			!("limitsRaw" in fixture) &&
			fixture.limitsOverride === undefined &&
			fixture.limits === undefined;
		return token === undefined || !defaultBudgets ? [] : [{ fixture, token }];
	});

	test("the corpus has many bare number tokens", () => {
		expect(numeric.length).toBeGreaterThan(80);
	});

	test.each(numeric.map(({ fixture, token }) => [fixture.id, fixture, token] as const))(
		"%s",
		(_id, fixture: FixtureCase, token: string) => {
			const expectation = fixture.expect;
			const tooLong =
				token.length > 256 || (/[eE][+-]?([0-9]+)$/.exec(token)?.[1]?.length ?? 0) > 6;
			if ("error" in expectation) {
				if (expectation.error === "number_limit") return expect(tooLong).toBe(true);
				expect(tooLong).toBe(false);
				if (expectation.error === "invalid_json" || !oracleCanCheck(token)) return;
				if (expectation.error === "number_range") return expect(exceedsBound(token)).toBe(true);
				if (expectation.error === "number_underflow") {
					expect(exceedsBound(token)).toBe(false);
					return expect(roundsToZero(token)).toBe(true);
				}
				throw new Error(`unexpected numeric error ${expectation.error}`);
			}
			if (!("value" in expectation) || !("number" in expectation.value))
				throw new Error("numeric case without a number expectation");
			expect(tooLong).toBe(false);
			const bits = BigInt(`0x${expectation.value.number}`);
			const exact = tokenToRational(token);
			if (exact.numerator === 0n) {
				// A zero mantissa is signed zero whatever its exponent.
				expect(bits).toBe(token.startsWith("-") ? 1n << 63n : 0n);
				return;
			}
			expect(exceedsBound(token)).toBe(false);
			expect(roundsToZero(token)).toBe(false);
			expect(isCorrectlyRounded(token, bits)).toBe(true);
			// The oracle discriminates: neither neighbouring bit pattern is accepted.
			expect(isCorrectlyRounded(token, bits + 1n)).toBe(false);
			if ((bits & ((1n << 63n) - 1n)) > 1n)
				expect(isCorrectlyRounded(token, bits - 1n)).toBe(false);
		},
	);
});

describe("ROLEBOOK-88 required raw tokens are present with the specified outcome", () => {
	const admitted = [
		"0",
		"-0",
		"-0.0",
		"0e999999",
		"0.1",
		"5e-324",
		"9007199254740991",
		"9007199254740991.0",
		"90071992547409910e-1",
		"2.4703282292062328e-324",
	];
	const rejected: readonly [string, string][] = [
		["1e999", "number_range"],
		["-1e999", "number_range"],
		["1e300", "number_range"],
		["-1e300", "number_range"],
		["1e-9999", "number_underflow"],
		["-1e-9999", "number_underflow"],
		["9007199254740993", "number_range"],
		["-9007199254740993", "number_range"],
		["9007199254740991.4", "number_range"],
		["-9007199254740991.4", "number_range"],
		["90071992547409915e-1", "number_range"],
		["-90071992547409915e-1", "number_range"],
		["2.4703282292062327e-324", "number_underflow"],
		["-2.4703282292062327e-324", "number_underflow"],
	];
	const byToken = new Map<string, FixtureCase>();
	for (const fixture of file.cases) {
		const token = numberToken(fixture);
		if (token !== undefined && !("limitsRaw" in fixture) && fixture.limitsOverride === undefined)
			byToken.set(token, fixture);
	}

	test.each(admitted)("%s is admitted", (token) => {
		const fixture = byToken.get(token);
		expect(fixture).toBeDefined();
		expect("value" in (fixture as FixtureCase).expect).toBe(true);
	});

	test.each(rejected)("%s is rejected as %s", (token, code) => {
		expect(byToken.get(token)?.expect).toEqual({ error: code });
	});

	test("normal ties of both signs and both rounding directions are present", () => {
		const ids = file.cases.map((fixture) => fixture.id);
		for (const id of [
			"number.tie-one-to-even-down",
			"number.tie-one-to-even-up",
			"number.negative-tie-one-to-even-down",
			"number.negative-tie-one-to-even-up",
			"number.tie-two-pow-52-to-even-down",
			"number.tie-two-pow-52-to-even-up",
			"number.negative-tie-two-pow-52-to-even-down",
			"number.negative-tie-two-pow-52-to-even-up",
		])
			expect(ids).toContain(id);
	});
});
