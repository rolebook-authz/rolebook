import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

const root = join(import.meta.dir, "../verification/acceptance");
const bytes = (file: string) => readFileSync(join(root, file));
const parse = (file: string): unknown => JSON.parse(bytes(file).toString("utf8"));
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

/**
 * Rolebook canonical JSON, written for this test and independent of `src`: keys sorted by UTF-16
 * code unit and written directly, arrays in order, no whitespace, safe integers only.
 * `JSON.stringify` escapes a lone surrogate as lowercase hex (ECMA-262, QuoteJSONString).
 */
function encode(value: Json): string {
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value)) throw new TypeError("not a safe integer");
		return String(value);
	}
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (isArray(value)) return `[${value.map(encode).join(",")}]`;
	const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${encode(item)}`).join(",")}}`;
}

function isArray(value: Json): value is readonly Json[] {
	return Array.isArray(value);
}

/** The same value with every object's keys inserted in the opposite order. */
function reverseKeys(value: Json): Json {
	if (value === null || typeof value !== "object") return value;
	if (isArray(value)) return value.map(reverseKeys);
	return Object.fromEntries(
		Object.entries(value)
			.reverse()
			.map(([key, item]) => [key, reverseKeys(item)]),
	);
}

interface Case {
	id: string;
	title: string;
	calls: {
		operation: string;
		request: object;
		record?: object;
		result: Record<string, unknown>;
	}[];
}

// Computed outside this repository from the reviewed case text. A changed expectation must change
// this digest in the same commit.
const CASES: Record<string, string> = {
	inv100: "fd503ed461217d250c7861ca5bd84c1beba1111c1906e091aef189a99f86634a",
	inv110: "6adbdc5e1dba8024d8f1e19fe8b1d91e3a7f0e131a0adea273cdaa1fa85a58db",
	inv90: "ea36f1d0723f4eb5a7c4cac170d6c531834ce3ee8d5b119fb5561e0df464ae50",
	invCorrupted: "e4b12f7d19b1e044c7691044db22af31c6c36ef77efdd90e789e9f70a3e99220",
	invDeniedParent: "496a5a68c5713cbda78849d29cf4a38c64e7b082f57ec41e663bbd6a1d329c17",
	invInherited: "60371a718cf5c8cccbb995b8aa210fcdc9fec9a3bca76c0bb2d9ac4b2f6ea7ee",
	invNull: "71c35e5291044876b0df25e76d166b3edb8e0ab0e74d3050aa8e5bb21d348c50",
	invOverflow: "d37cb0c4b7f8e1e5e224298da539a0e1704fa2594b3fa4633582f87772a35e28",
	invOverflowReordered: "145e45a820006c568821c1ff8eac02c126f8e4c8f6868648d6e888cfbcfe6174",
	invOverlayLimit: "cae9d732951dc934cbdb155f51df872d39e42a1d28789f64f3e380ace622bbe0",
	invRedacted: "0cdd6491215dc4586a88801119acc5294dbe3b4319744c6723cd4e4d83765cb2",
	invSuspended: "da55a38de10e39c8f01a1d4f3da105e49d6649df62a90cf3292982c1be2418c0",
	invWholeRead: "598ece4379f3b10bbfed3f8df7d3eb1b9afd6f1019ad250e00ecdea66a91fce6",
};

const REASONS: Record<string, string> = {
	ALLOWED: "An allow rule matched.",
	EXPLICIT_DENY: "A deny rule matched.",
	NOT_GRANTED: "No allow rule matched.",
};

/** Core's fixed text for each trace outcome. */
const TRACE_REASONS: Record<string, string> = {
	matched: "Rule matched all constraints.",
	not_matched: "Rule did not match all constraints.",
};

const INPUT_VECTOR = {
	file: "vectors/enabled/input.json",
	length: 333,
	digest: "5296bb24d38bd1bf0984bc1efffa23bb67206db7e096f67512b0868799c8a342",
};
const PROGRAM_VECTOR = {
	file: "vectors/enabled/program.json",
	length: 370,
	digest: "5c9150174a77e44e003719ea1a000a6051e96dae83904fb53a201d04c996776b",
};
const ORIGINS_VECTOR = {
	file: "vectors/enabled/origins.json",
	length: 113,
	digest: "0c6ed2bdf54ba2932bf9b5613774bb37efeee2f7064e6fd8004a2831d1f61e61",
};
const VECTORS = [INPUT_VECTOR, PROGRAM_VECTOR, ORIGINS_VECTOR];
const SCHEMA_DIGEST = "b85a0c0be6b2904c1e7ce43b22effe785d00007a6f608454b83023b237e7d2ee";
// Computed outside this repository from the document in ROLEBOOK-189.
const INVOICE_DIGEST = "7dd916a60a3ddcacb0bec9630efb1178e902d7a6d71f959d745ec86b5f1eb605";
// Computed outside this repository from the document in ROLEBOOK-189.
const INVOICE_SCHEMA = {
	length: 561,
	digest: "5eea761a1ab68c63cb10714b1b0aa6fd80e129eeb868a4f2e5e33fa67e5b6226",
};

describe("typed policy acceptance fixtures", () => {
	test("the fixture set is exactly the committed one", () => {
		const files = readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => !entry.isDirectory())
			.map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll(sep, "/"));
		expect(files.sort()).toEqual(
			[
				"README.md",
				"invoice.json",
				...Object.keys(CASES).map((id) => `cases/${id}.json`),
				...VECTORS.map(({ file }) => file),
			].sort(),
		);
	});

	test("the invoice policy is the frozen document", () => {
		expect(sha256(encode(parse("invoice.json") as Json))).toBe(INVOICE_DIGEST);
	});

	test("the bare invoice schema has its own digest", () => {
		const invoice = parse("invoice.json") as { schema: Json };
		const schema = encode(invoice.schema);
		expect(Buffer.byteLength(schema)).toBe(INVOICE_SCHEMA.length);
		expect(sha256(schema)).toBe(INVOICE_SCHEMA.digest);
	});

	test.each(Object.entries(CASES))("case %s is the reviewed document", (id, digest) => {
		expect(sha256(encode(parse(`cases/${id}.json`) as Json))).toBe(digest);
	});

	test("every case is well formed and its unique ID is its file name", () => {
		const text = expect.any(String);
		const object = expect.any(Object);
		for (const name of Object.keys(CASES)) {
			const fixture = parse(`cases/${name}.json`) as Case;
			expect(fixture).toEqual({ id: name, title: text, calls: expect.any(Array) });
			expect(fixture.calls.length).toBeGreaterThan(0);
			for (const call of fixture.calls) {
				const { operation, request, result } = call;
				const principals = "principals" in request ? { principals: expect.any(Array) } : {};
				const field = "field" in request ? { field: text } : {};
				expect(request).toEqual({
					subject: { type: "user", id: "u" },
					...principals,
					assignments: expect.any(Array),
					context: object,
					permission: expect.stringMatching(/^invoice:(approve|read)$/),
					resource: {
						ref: { type: "invoice", id: "d" },
						ancestors: [{ type: "workspace", id: "w" }],
						attributes: object,
					},
					...field,
				});
				if (operation === "project") {
					expect(call).toEqual({ operation, request, record: object, result });
					expect(result).toEqual({ projected: object });
					continue;
				}
				expect(["check", "explain"]).toContain(operation);
				expect(call).toEqual({ operation, request, result });
				if (result.kind === "refused") {
					expect(result).toEqual({
						kind: "refused",
						code: "FACTS_INVALID",
						reason: expect.stringMatching(/^(INVALID_DATA|COMPUTATION_INVALID)$/),
					});
					continue;
				}
				const { permission } = request as { permission: string };
				const { code } = result.decision as { code: string };
				expect(Object.keys(REASONS)).toContain(code);
				const allowed = code === "ALLOWED";
				const matched = code === "NOT_GRANTED" ? {} : { matched: object };
				const review = allowed && permission === "invoice:approve";
				expect(result).toEqual({
					kind: "decision",
					decision: { allowed, code, reason: REASONS[code], permission, ...matched },
					output: review ? { labels: [], obligations: ["review"] } : null,
					...(operation === "explain" ? { trace: expect.any(Array), traceTruncated: false } : {}),
				});
				if (operation !== "explain") continue;
				for (const entry of result.trace as { outcome: string }[]) {
					expect(Object.keys(TRACE_REASONS)).toContain(entry.outcome);
					expect(entry).toEqual({
						outcome: entry.outcome,
						effect: expect.stringMatching(/^(allow|deny)$/),
						role: text,
						permission: expect.stringMatching(/^invoice:(approve|read)$/),
						reason: TRACE_REASONS[entry.outcome],
					});
				}
			}
		}
	});

	test("the redacted explanation discloses no fact value", () => {
		const { calls } = parse("cases/invRedacted.json") as Case;
		const result = JSON.stringify(calls.map((call) => call.result));
		const facts = ["60", "50", "110", "100", "2026-06-15", "2026-06-01", "2026-06-30"];
		expect(facts.filter((fact) => result.includes(fact))).toEqual([]);
	});

	test.each(VECTORS)("$file holds the frozen canonical bytes", ({ file, length, digest }) => {
		const committed = bytes(file);
		expect(encode(parse(file) as Json)).toBe(committed.toString("utf8"));
		expect(committed.length).toBe(length);
		expect(sha256(committed)).toBe(digest);
	});

	test("the bare schema has its own digest and is carried unchanged into the program", () => {
		const input = parse(INPUT_VECTOR.file) as { schema: Json };
		const program = parse(PROGRAM_VECTOR.file) as { env: { schema: Json } };
		const schema = encode(input.schema);
		expect(Buffer.byteLength(schema)).toBe(108);
		expect(sha256(schema)).toBe(SCHEMA_DIGEST);
		expect(encode(program.env.schema)).toBe(schema);
	});

	test("canonical form sorts keys by UTF-16 code unit and escapes lone surrogates", () => {
		// U+1F600 starts with the code unit D83D, so it sorts before U+FF5E although its code point
		// is higher. Integer-like keys sort as strings.
		const value = { "\uff5e": 1, "\u{1f600}": 2, b: [3, -0, null], a: "\udfff\ud8AB", 9: 4, 10: 5 };
		expect(encode(value)).toBe(
			'{"10":5,"9":4,"a":"\\udfff\\ud8ab","b":[3,0,null],"\u{1f600}":2,"\uff5e":1}',
		);
		expect(() => encode(0.5)).toThrow("not a safe integer");
		expect(() => encode(2 ** 53)).toThrow("not a safe integer");
	});

	test("key insertion order changes no digest", () => {
		for (const { file, digest } of VECTORS) {
			const reversed = reverseKeys(parse(file) as Json);
			expect(sha256(JSON.stringify(reversed))).not.toBe(digest);
			expect(sha256(encode(reversed))).toBe(digest);
		}
	});

	test("changing only an origin pointer changes the origin digest, not the semantic digest", () => {
		const origins = bytes(ORIGINS_VECTOR.file).toString("utf8");
		const pointers = [...origins.matchAll(/"\/[^"]*"/g)];
		expect(pointers).toHaveLength(4);
		for (const { 0: pointer, index } of pointers) {
			const moved = `${origins.slice(0, index)}"/moved"${origins.slice(index + pointer.length)}`;
			expect(encode(JSON.parse(moved))).toBe(moved);
			expect(sha256(moved)).not.toBe(ORIGINS_VECTOR.digest);
		}
		// The semantic digest cannot follow a pointer, because the program holds none.
		const program = bytes(PROGRAM_VECTOR.file).toString("utf8");
		expect(sha256(program)).toBe(PROGRAM_VECTOR.digest);
		expect(program).not.toContain('"/');
	});
});
