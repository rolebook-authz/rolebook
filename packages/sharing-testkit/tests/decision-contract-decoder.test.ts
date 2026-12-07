import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CHECK_ENVELOPE_MEMBERS,
	DECISION_CONTRACT_ID,
	decodeContractBytes,
	decodeJsonDocument,
	isJsonObject,
	MAX_WIRE_BYTES,
	MAX_WIRE_DEPTH,
	readContractEnvelope,
	scanJsonText,
	WIRE_REJECTION_CLASSES,
} from "../prototypes/decision-contract/decoder.js";
import { LEGACY_SUITE_PATH } from "../prototypes/decision-contract/generate.js";
import { MAX_FIXTURE_BYTES, parseFixtureSuiteBytes } from "../src/core-decision-fixtures.js";
import { REPO_ROOT, sameJsonValue } from "./decision-contract-helpers.js";

setDefaultTimeout(60_000);

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);
const rejection = (input: Uint8Array | string) => {
	const result = decodeJsonDocument(typeof input === "string" ? bytes(input) : input);
	return result.ok ? "admitted" : result.rejection;
};
const decoded = (text: string): unknown => {
	const result = decodeJsonDocument(bytes(text));
	if (!result.ok)
		throw new Error(`expected ${JSON.stringify(text)} to decode, got ${result.rejection}`);
	return result.value;
};
const arrays = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;

describe("ROLEBOOK-72 strict decoder (test-only, unexported)", () => {
	test("admitted documents equal JSON.parse without reserialization (R6, R11, R31)", () => {
		const samples = [
			'{"a":1,"b":[true,false,null],"c":{"d":"e"},"e":{},"f":[]}',
			'{"n":-0,"m":-0.0,"o":0,"p":-0e7}',
			"[1e999,-1e999,1e-999,-1e-999,5e-324,9007199254740993,1E21,0.1,-2.50e+3,1.5E-3,0e0]",
			`["\\ud800","\\udc00","\\ud83d\\ude00","\\u0000","\\"\\\\\\/\\b\\f\\n\\r\\t","${String.fromCodePoint(0xe9, 0x1f600)}"]`,
			'["\\u00E9\\u00e9\\u004A\\u004a"]',
			'{"__proto__":{"x":1},"constructor":2,"prototype":3,"toString":4}',
			'{"b":1,"2":2,"a":3,"1":4,"10":5,"01":6,"4294967295":7}',
			'"string root"',
			"42",
			"null",
			"true",
			"false",
			' \t\n{ "a" : [ 1 , { "b" : null } ] } \r\n',
			'{"\\u0061":1,"\\ud800":2}',
			arrays(MAX_WIRE_DEPTH),
		];
		for (const text of samples) {
			const value = decoded(text);
			expect(sameJsonValue(value, JSON.parse(text))).toBe(true);
		}
		// The comparator itself keeps the distinctions JSON reserialization would erase.
		expect(sameJsonValue(-0, 0)).toBe(false);
		expect(sameJsonValue(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY)).toBe(false);
		expect(sameJsonValue("\ud800", String.fromCharCode(0xfffd))).toBe(false);
		expect(sameJsonValue({ a: 1 }, [1])).toBe(false);
		expect(sameJsonValue({ a: 1 }, null)).toBe(false);
		expect(sameJsonValue({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(false);
		expect(sameJsonValue({ a: 1 }, { a: 1, b: 2 })).toBe(false);
		expect(sameJsonValue(Object.create(null), {})).toBe(false);
		const frozen = Object.freeze({ a: 1 });
		expect(sameJsonValue(frozen, { a: 1 })).toBe(false);
		const hidden = Object.defineProperty({}, "a", { value: 1, enumerable: false });
		expect(sameJsonValue(hidden, { a: 1 })).toBe(false);
		const accessor = Object.defineProperty({}, "a", { get: () => 1, enumerable: true });
		expect(sameJsonValue(accessor, { a: 1 })).toBe(false);
	});

	test("scalars keep their host conversion before Core (H1-H5)", () => {
		const numbers = decoded("[-0,1e999,-1e999,1e-999,-1e-999,5e-324,9007199254740993]") as number[];
		expect(Object.is(numbers[0], -0)).toBe(true);
		expect(numbers[1]).toBe(Number.POSITIVE_INFINITY);
		expect(numbers[2]).toBe(Number.NEGATIVE_INFINITY);
		expect(Object.is(numbers[3], 0)).toBe(true);
		expect(Object.is(numbers[4], -0)).toBe(true);
		expect(numbers[5]).toBe(5e-324);
		expect(numbers[6]).toBe(9007199254740992);
		const strings = decoded(
			`["\\ud800","\\uDC00x","e\\u0301","${String.fromCharCode(0xe9)}"]`,
		) as string[];
		expect(strings[0]).toBe("\ud800");
		expect(strings[0]?.length).toBe(1);
		expect(strings[1]).toBe("\udc00x");
		expect(strings[2]).not.toBe(strings[3]);
		const result = decodeJsonDocument(
			bytes('{"a":"\\ud800","b":[-0,1e999,1e-999,5e-324,9007199254740993]}'),
		);
		expect(result.ok && result.scalars).toEqual({
			unsafeInteger: true,
			overflow: true,
			underflow: true,
			subnormal: true,
			negativeZero: true,
			loneSurrogate: true,
		});
		const plain = decodeJsonDocument(
			bytes('{"a":"\\ud83d\\ude00","b":[0,0.0,1e-7,2.2250738585072014e-308,9007199254740991]}'),
		);
		expect(plain.ok && plain.scalars).toEqual({
			unsafeInteger: false,
			overflow: false,
			underflow: false,
			subnormal: false,
			negativeZero: false,
			loneSurrogate: false,
		});
		// Lexical underflow to zero and a subnormal result are distinct observations (H3).
		const observe = (text: string) => {
			const document = decodeJsonDocument(bytes(text));
			return document.ok && [document.scalars.underflow, document.scalars.subnormal];
		};
		expect(observe("[1e-999]")).toEqual([true, false]);
		expect(observe("[-1e-400]")).toEqual([true, false]);
		expect(observe("[5e-324]")).toEqual([false, true]);
		expect(observe("[-4.9406564584124654e-324]")).toEqual([false, true]);
		expect(observe("[2.225073858507201e-308]")).toEqual([false, true]);
		expect(observe("[2.2250738585072014e-308]")).toEqual([false, false]);
		expect(observe("[0e-999]")).toEqual([false, false]);
	});

	test("members are own data properties; unsafe names never reach a setter (H6, R7)", () => {
		const value = decoded('{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":null}');
		const object = value as Record<string, unknown>;
		expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(Object.keys(object)).toEqual(["__proto__", "constructor", "prototype"]);
		const descriptor = Object.getOwnPropertyDescriptor(object, "__proto__");
		expect(descriptor).toEqual({
			value: { polluted: true },
			writable: true,
			enumerable: true,
			configurable: true,
		});
		const nullProto = decoded('{"__proto__":null}') as Record<string, unknown>;
		expect(Object.getPrototypeOf(nullProto)).toBe(Object.prototype);
		expect(Object.hasOwn(nullProto, "__proto__")).toBe(true);
		const scalarProto = decoded('{"__proto__":1}') as Record<string, unknown>;
		expect(Object.getOwnPropertyDescriptor(scalarProto, "__proto__")?.value).toBe(1);
		// Integer-like names enumerate first, as for JSON.parse; no document-order promise.
		expect(Object.keys(decoded('{"b":1,"1":2,"a":3,"0":4}') as object)).toEqual([
			"0",
			"1",
			"b",
			"a",
		]);
	});

	test("too_large and encoding come first (W1, W2, W6)", () => {
		expect(rejection(new Uint8Array(MAX_WIRE_BYTES + 1))).toBe("too_large");
		expect(rejection(bytes(`[${" ".repeat(MAX_WIRE_BYTES - 2)}]`))).toBe("admitted");
		const bom = Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]);
		expect(rejection(bom)).toBe("encoding");
		for (const bad of [
			[0xff],
			[0xc0, 0xaf],
			[0xed, 0xa0, 0x80],
			[0xe2, 0x82],
			[0x80],
			[0xf4, 0x90, 0x80, 0x80],
			[0xef, 0xbb],
		])
			expect(rejection(Uint8Array.from([0x22, ...bad, 0x22]))).toBe("encoding");
		expect(rejection(Uint8Array.from([0x7b, 0xff]))).toBe("encoding");
		const bomCharacter = String.fromCharCode(0xfeff);
		expect(rejection(bytes(`"${bomCharacter}"`))).toBe("admitted");
		expect(rejection(bytes(`${bomCharacter}1`))).toBe("encoding");
	});

	test("syntax covers the whole JSON grammar (W3)", () => {
		const invalid = [
			"",
			" ",
			"{",
			"}",
			"[",
			"]",
			"{,}",
			"[,]",
			'{"a"}',
			'{"a":}',
			'{"a" 1}',
			'{"a":1,}',
			'{"a":1 "b":2}',
			"[1,]",
			"[1 2]",
			"{1:2}",
			'{"\\x":1}',
			"tru",
			"nul",
			"fals",
			"True",
			"01",
			"-",
			"-a",
			"1.",
			"1.e5",
			"1e",
			"1e+",
			".5",
			"+1",
			"0x1",
			'"\\x"',
			'"\\u12"',
			'"\\u12G4"',
			'"\\uZZZZ"',
			'"abc',
			'"\\',
			'"a\u0001"',
			'"a\nb"',
			"[1}",
			'{"a":1]',
			"1 2",
			"{} x",
			"\f1",
			`${String.fromCharCode(0xa0)}1`,
			"NaN",
			"Infinity",
			"/**/1",
		];
		for (const text of invalid) expect([text, rejection(text)]).toEqual([text, "syntax"]);
	});

	test("depth counts containers only and is bounded without recursion (W4, W7)", () => {
		expect(rejection(arrays(MAX_WIRE_DEPTH))).toBe("admitted");
		expect(rejection(arrays(MAX_WIRE_DEPTH + 1))).toBe("too_deep");
		expect(rejection(`${'{"a":'.repeat(127)}{"b":"scalar"}${"}".repeat(127)}`)).toBe("admitted");
		expect(rejection(`${'{"a":'.repeat(128)}{"b":1}${"}".repeat(128)}`)).toBe("too_deep");
		const result = decodeJsonDocument(bytes(`{"x":${arrays(10)}}`));
		expect(result.ok && result.depth).toBe(11);
		// Half a mebibyte of nesting: an explicit stack, not recursion, so no stack overflow.
		const half = MAX_WIRE_BYTES / 2;
		expect(rejection(arrays(half))).toBe("too_deep");
		expect(rejection("[".repeat(MAX_WIRE_BYTES))).toBe("syntax");
		expect(scanJsonText(arrays(3)).ok).toBe(true);
	});

	test("duplicates are compared after escape decoding at any depth (W5)", () => {
		expect(rejection('{"a":1,"a":2}')).toBe("duplicate_key");
		expect(rejection('{"a":1,"\\u0061":2}')).toBe("duplicate_key");
		expect(rejection('{"x":{"y":[{"z":1,"z":1}]}}')).toBe("duplicate_key");
		expect(rejection('[{"a":1},{"a":1}]')).toBe("admitted");
		expect(rejection('{"a":1,"A":2,"\\u00e9":3,"e\\u0301":4}')).toBe("admitted");
	});

	test("the class order holds wherever each fault sits (W6, W7)", () => {
		const deep = arrays(MAX_WIRE_DEPTH + 1);
		expect(rejection(`[${deep},1,]`)).toBe("syntax");
		expect(rejection(`{"a":1,"a":2,"b":[1,]}`)).toBe("syntax");
		expect(rejection(`{"a":1,"a":2,"b":${deep}}`)).toBe("too_deep");
		expect(rejection(`{"b":${deep},"a":1,"a":2}`)).toBe("too_deep");
		const bomAndTooLarge = new Uint8Array(MAX_WIRE_BYTES + 1);
		bomAndTooLarge.set([0xef, 0xbb, 0xbf, 0xff]);
		expect(rejection(bomAndTooLarge)).toBe("too_large");
		expect(WIRE_REJECTION_CLASSES).toEqual([
			"too_large",
			"encoding",
			"syntax",
			"too_deep",
			"duplicate_key",
			"envelope",
		]);
	});

	test("envelopes are closed; inner members must be objects; request.resource is refused (W8-W11)", () => {
		const check = {
			contract: DECISION_CONTRACT_ID,
			policy: {},
			binding: {},
			resource: {},
			request: {},
		};
		expect(readContractEnvelope(check)?.kind).toBe("check");
		expect(readContractEnvelope({ policy: {}, contract: DECISION_CONTRACT_ID })?.kind).toBe(
			"policy",
		);
		const refused: unknown[] = [
			[],
			null,
			"x",
			{ contract: DECISION_CONTRACT_ID },
			{ ...check, extra: {} },
			{ ...check, contract: "rolebook/decision-contract/v2" },
			{ ...check, binding: [] },
			{ ...check, resource: null },
			{ ...check, request: { resource: {} } },
			{ contract: DECISION_CONTRACT_ID, policy: "x" },
			{ contract: DECISION_CONTRACT_ID, binding: {} },
			Object.fromEntries(CHECK_ENVELOPE_MEMBERS.map((member) => [member, {}])),
		];
		for (const value of refused) expect(readContractEnvelope(value)).toBeUndefined();
		expect(isJsonObject([])).toBe(false);
		expect(decodeContractBytes(bytes("[]"))).toEqual({ ok: false, rejection: "envelope" });
		expect(decodeContractBytes(bytes("{"))).toEqual({ ok: false, rejection: "syntax" });
		const admitted = decodeContractBytes(bytes(JSON.stringify(check)));
		expect(admitted.ok && admitted.envelope.kind).toBe("check");
	});

	test("legacy suite parser and this decoder agree on their shared lexical domain only (R9)", () => {
		const legacyBytes = readFileSync(join(REPO_ROOT, LEGACY_SUITE_PATH));
		const shared = [
			legacyBytes,
			bytes('{"a":[1,2.5,-0,"x",true,null],"b":{"c":{}},"__proto__":{"d":"\\u00e9"}}'),
			bytes('{"b":1,"1":2,"a":[{"x":"\\ud83d\\ude00"}]}'),
		];
		for (const input of shared) {
			const legacy = parseFixtureSuiteBytes(input).root;
			const current = decodeJsonDocument(input);
			expect(current.ok).toBe(true);
			expect(current.ok && sameJsonValue(current.value, legacy)).toBe(true);
		}
		// Admitted here, refused by the legacy profile: no inclusion either way is claimed.
		for (const text of [
			'{"a":"\\ud800"}',
			'{"a":9007199254740993}',
			'{"a":1e-400}',
			'{"a":1e400}',
			`{"a":${arrays(32)}}`,
		]) {
			expect(rejection(text)).toBe("admitted");
			expect(() => parseFixtureSuiteBytes(bytes(text))).toThrow();
		}
		// Admitted by the legacy 4 MiB profile, too_large here.
		const big = bytes(`{"pad":"${"a".repeat(MAX_WIRE_BYTES)}"}`);
		expect(big.byteLength).toBeLessThan(MAX_FIXTURE_BYTES);
		expect(() => parseFixtureSuiteBytes(big)).not.toThrow();
		expect(rejection(big)).toBe("too_large");
	});
});
