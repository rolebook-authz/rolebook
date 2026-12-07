import { afterEach, describe, expect, test } from "bun:test";
import { parseP1, type P1Limits } from "@rolebook/scalars-p1";
import fixtures from "@rolebook/scalars-p1/fixtures/p1-v1.json";
import { BATCH_BODY_LIMITS, DOCUMENT_LIMITS, SINGLE_BODY_LIMITS } from "../src/constants.js";
import {
	batchEnvelope,
	batchPath,
	checkPath,
	cleanup,
	documentObject,
	encoder,
	envelope,
	HEADER,
	item,
	send,
	setup,
	type Harness,
} from "./helpers.js";

afterEach(cleanup);

type ByteSpec =
	| { readonly ascii: string; readonly repeat?: number }
	| { readonly hex: string; readonly repeat?: number }
	| { readonly parts: readonly ByteSpec[] };

/** An independent decoder for the shared corpus byte specs. */
function specBytes(spec: ByteSpec): number[] {
	if ("parts" in spec) return spec.parts.flatMap(specBytes);
	const chunk =
		"ascii" in spec
			? Array.from(spec.ascii, (character) => character.charCodeAt(0))
			: (spec.hex.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16));
	const out: number[] = [];
	for (let index = 0; index < (spec.repeat ?? 1); index++) out.push(...chunk);
	return out;
}

describe("S05 the service's budgets are the shared P1 profiles, exactly", () => {
	test("constants equal the corpus limit profiles", () => {
		expect({ ...SINGLE_BODY_LIMITS }).toEqual(fixtures.limitProfiles.body);
		expect({ ...BATCH_BODY_LIMITS }).toEqual(fixtures.limitProfiles["batch-body"]);
		expect({ ...DOCUMENT_LIMITS }).toEqual(fixtures.limitProfiles.document);
	});

	test("every corpus case on a named profile has the expected outcome under the service budgets", () => {
		const budgets: Record<string, P1Limits> = {
			body: SINGLE_BODY_LIMITS,
			"batch-body": BATCH_BODY_LIMITS,
			document: DOCUMENT_LIMITS,
		};
		let checked = 0;
		for (const fixture of fixtures.cases as unknown as readonly Record<string, unknown>[]) {
			if ("limitsRaw" in fixture || "limitsOverride" in fixture) continue;
			const limits = budgets[(fixture["limits"] as string | undefined) ?? fixtures.defaultLimits];
			const result = parseP1(
				Uint8Array.from(specBytes(fixture["input"] as ByteSpec)),
				limits as P1Limits,
			);
			const expectation = fixture["expect"] as Record<string, unknown>;
			if ("error" in expectation)
				expect(result.ok ? "ok" : result.error.code).toBe(expectation["error"] as never);
			else expect(result.ok).toBe(true);
			checked++;
		}
		expect(checked).toBeGreaterThan(50);
	});
});

function documentWithToken(harness: Harness, token: string): (input: never) => unknown {
	return (input) => {
		const text = JSON.stringify(
			documentObject(
				input,
				{ resourceAttributes: { archived: false, n: "__TOKEN__" } },
				harness.clock,
			),
		).replace('"__TOKEN__"', token);
		return { kind: "complete", bytes: encoder.encode(text) };
	};
}

describe("S05 raw P1 numbers through an authority document", () => {
	const admitted = [
		"0",
		"-0",
		"-0.0",
		"0e999999",
		"0.1",
		"5e-324",
		"9007199254740991",
		"-9007199254740991",
		"9007199254740991.0",
		"90071992547409910e-1",
		"2.4703282292062328e-324",
		"-2.4703282292062328e-324",
		"1E2",
		"1e+2",
		"0.0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
		"4503599627370496.5",
	];
	const rejected = [
		"1e999",
		"1e300",
		"1e-9999",
		"9007199254740993",
		"9007199254740991.4",
		"-1e999",
		"-1e300",
		"-9007199254740993",
		"-9007199254740991.4",
		"90071992547409915e-1",
		"2.4703282292062327e-324",
		"-2.4703282292062327e-324",
		"0e1000000",
		`1${"0".repeat(256)}`,
		"01",
		"1.",
		"+1",
		".5",
		"NaN",
	];
	for (const token of admitted)
		test(`admits ${token.length > 24 ? `${token.slice(0, 24)}...` : token}`, async () => {
			const harness = setup();
			harness.answer = documentWithToken(harness, token) as never;
			const { status, body } = await send(harness, checkPath(), envelope());
			expect(status).toBe(200);
			expect(body["code"]).toBe("ALLOWED");
		});
	for (const token of rejected)
		test(`rejects ${token.length > 24 ? `${token.slice(0, 24)}...` : token}`, async () => {
			const harness = setup();
			harness.answer = documentWithToken(harness, token) as never;
			const { status, body } = await send(harness, checkPath(), envelope());
			expect(status).toBe(503);
			expect(body["error"]).toBe("authority_invalid");
		});

	test("the token cap is exact: 256 bytes admitted, 257 rejected", async () => {
		const harness = setup();
		const exact = `0.${"0".repeat(253)}1`;
		expect(exact.length).toBe(256);
		harness.answer = documentWithToken(harness, exact) as never;
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
		harness.answer = documentWithToken(harness, `0.${"0".repeat(254)}1`) as never;
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("authority_invalid");
	});

	test("an admitted fraction can round to an integer inside the admitted range", () => {
		const parsed = parseP1(encoder.encode("4503599627370496.5"), DOCUMENT_LIMITS);
		expect(parsed).toEqual({ ok: true, value: 4503599627370496 });
	});
});

function raw(text: string): Uint8Array {
	return encoder.encode(text);
}

function bodyText(extra: string): string {
	const base = JSON.stringify(envelope());
	return `${base.slice(0, -1)},"x":${extra}}`;
}

describe("S05 raw P1 bodies", () => {
	test("duplicate decoded member names, including escaped spellings, are malformed", async () => {
		const harness = setup();
		const base = JSON.stringify(envelope());
		for (const body of [
			`${base.slice(0, -1)},"contract":"rolebook/decision-service/v1"}`,
			`${base.slice(0, -1)},"\\u0063ontract":"rolebook/decision-service/v1"}`,
			bodyText('{"a":1,"\\u0061":2}'),
		]) {
			const { status, body: response } = await send(harness, checkPath(), raw(body));
			expect([status, response["error"]]).toEqual([400, "malformed_input"]);
		}
		expect(harness.calls).toHaveLength(0);
	});

	test("an equivalent escaped spelling of a known member is the same member", async () => {
		const harness = setup();
		const text = JSON.stringify(envelope()).replace('"contract"', '"\\u0063ontract"');
		expect((await send(harness, checkPath(), raw(text))).status).toBe(200);
	});

	test("BOM, invalid UTF-8, lone surrogates and trailing bytes are malformed", async () => {
		const harness = setup();
		const text = JSON.stringify(envelope());
		const bodies = [
			Uint8Array.from([0xef, 0xbb, 0xbf, ...raw(text)]),
			raw(text.replace('"alice"', '"al\\ud800ice"')),
			// An overlong encoding of "/" inside a string.
			Uint8Array.from([...raw(text.slice(0, 2)), 0xc0, 0xaf, ...raw(text.slice(2))]),
			Uint8Array.from([...raw(text.slice(0, 2)), 0xff, ...raw(text.slice(2))]),
			raw(`${text} x`),
			raw(`${text}${text}`),
			raw(""),
		];
		for (const body of bodies) {
			const { status, body: response } = await send(harness, checkPath(), body);
			expect([status, response["error"]]).toEqual([400, "malformed_input"]);
		}
	});

	test("a valid escaped surrogate pair is admitted as one scalar", async () => {
		const harness = setup();
		const text = JSON.stringify(envelope(item({ subject: { type: "user", id: "__" } }))).replace(
			'"__"',
			'"\\ud83d\\ude00"',
		);
		const { status } = await send(harness, checkPath(), raw(text));
		expect(status).toBe(200);
		expect(harness.calls[0]?.subject.id).toBe("\u{1f600}");
	});

	test("the single body cap is exact; one byte over is 413", async () => {
		const harness = setup();
		const base = JSON.stringify(envelope());
		const exact = raw(base + " ".repeat(65536 - base.length));
		expect(exact.length).toBe(65536);
		expect((await send(harness, checkPath(), exact)).status).toBe(200);
		const over = await send(harness, checkPath(), raw(base + " ".repeat(65537 - base.length)));
		expect([over.status, over.body["error"]]).toEqual([413, "request_too_large"]);
	});

	test("the batch body cap is exact; one byte over is 413", async () => {
		const harness = setup();
		const base = JSON.stringify(batchEnvelope([{ id: "a", check: item() }]));
		expect(
			(await send(harness, batchPath(), raw(base + " ".repeat(262144 - base.length)))).status,
		).toBe(200);
		expect(
			(await send(harness, batchPath(), raw(base + " ".repeat(262145 - base.length)))).status,
		).toBe(413);
	});

	test("decoded limits are exact: at the limit the closed schema refuses (400), one over is 413", async () => {
		const harness = setup();
		const zeros = (count: number): string => `[${Array(count).fill("0").join(",")}]`;
		const members = (count: number): string =>
			`{${Array.from({ length: count }, (_, index) => `"k${index}":0`).join(",")}}`;
		const pairs: [string, string][] = [
			// Root object is depth 1, so 31 nested arrays reach depth 32.
			[
				bodyText(`${"[".repeat(31)}${"]".repeat(31)}`),
				bodyText(`${"[".repeat(32)}${"]".repeat(32)}`),
			],
			// Decoded UTF-8 bytes: 8192 two-byte scalars are 16384 bytes.
			[bodyText(`"${"\u00e9".repeat(8192)}"`), bodyText(`"${"\u00e9".repeat(8192)}a"`)],
			[bodyText(members(4096)), bodyText(members(4097))],
			[bodyText(zeros(4096)), bodyText(zeros(4097))],
			// 1 root + 4 arrays + 16379 zeros = 16384 values.
			[
				`[${zeros(4095)},${zeros(4095)},${zeros(4095)},${zeros(4094)}]`,
				`[${zeros(4095)},${zeros(4095)},${zeros(4095)},${zeros(4095)}]`,
			],
		];
		for (const [exact, over] of pairs) {
			const atLimit = await send(harness, checkPath(), raw(exact));
			expect([atLimit.status, atLimit.body["error"]]).toEqual([400, "malformed_input"]);
			const beyond = await send(harness, checkPath(), raw(over));
			expect([beyond.status, beyond.body["error"]]).toEqual([413, "request_too_large"]);
		}
		expect(harness.calls).toHaveLength(0);
	});

	test("a batch longer than 100 items is malformed; 100 is admitted", async () => {
		const harness = setup();
		const checks = (count: number): unknown[] =>
			Array.from({ length: count }, (_, index) => ({ id: `i${index}`, check: item() }));
		const hundred = await send(harness, batchPath(), batchEnvelope(checks(100)));
		expect(hundred.status).toBe(200);
		expect((hundred.body["results"] as unknown[]).length).toBe(100);
		const over = await send(harness, batchPath(), batchEnvelope(checks(101)));
		expect([over.status, over.body["error"]]).toEqual([400, "malformed_input"]);
		const empty = await send(harness, batchPath(), batchEnvelope([]));
		expect(empty.status).toBe(400);
		expect(HEADER.contract).toBe("rolebook/decision-service/v1");
	});
});

describe("S05 authority document budgets", () => {
	test("a 1 MiB document is admitted; one byte over is authority_invalid", async () => {
		const harness = setup();
		const sized = (size: number) => (input: never) => {
			const text = JSON.stringify(documentObject(input, {}, harness.clock));
			return { kind: "complete", bytes: encoder.encode(text + " ".repeat(size - text.length)) };
		};
		harness.answer = sized(1024 * 1024) as never;
		expect((await send(harness, checkPath(), envelope())).status).toBe(200);
		harness.answer = sized(1024 * 1024 + 1) as never;
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("authority_invalid");
	});

	test("duplicate escaped keys in a document are authority_invalid", async () => {
		const harness = setup();
		harness.answer = ((input: never) => {
			const text = JSON.stringify(documentObject(input, {}, harness.clock));
			return {
				kind: "complete",
				bytes: encoder.encode(`${text.slice(0, -1)},"\\u0073copeId":"acme"}`),
			};
		}) as never;
		expect((await send(harness, checkPath(), envelope())).body["error"]).toBe("authority_invalid");
	});
});
