import { describe, expect, test } from "bun:test";
import { BUNDLE_COMPACT_MAX, LEASE_COMPACT_MAX } from "../src/constants.js";
import { Refusal } from "../src/failure.js";
import type { OfflineFailure, OfflineResult } from "../src/index.js";
import { BUNDLE_FRAME, decodeCompact, type Frame, LEASE_FRAME } from "../src/jws.js";
import { signBytes } from "./support/ed25519.js";
import { sha256 } from "./support/simulated.js";
import {
	ascii,
	b64u,
	bundleHeader,
	compactJws,
	createWorld,
	type Json,
	snapshotObject,
	type World,
} from "./support/world.js";

const MALFORMED = {
	kind: "no_decision",
	mode: "enforcement",
	reason: "malformed_bundle",
} as const satisfies OfflineResult;

/** A snapshot whose context carries a placeholder replaced by an exact raw JSON token. */
function withContext(world: World, context: Json): string {
	const snapshot = snapshotObject();
	const binding = snapshot.binding as Json;
	return JSON.stringify(world.bundlePayload({ ...snapshot, binding: { ...binding, context } }));
}

async function verifyText(world: World, payload: string | Uint8Array) {
	return world
		.verifier()
		.verifySnapshot(
			compactJws(bundleHeader(world.signer.kid), payload, world.signer),
			world.enforcement,
		);
}

describe("acceptance 2: P1 numbers at the raw-token boundary", () => {
	test.each([
		["0.1", "decision"],
		["-0.0", "decision"],
		["-0", "decision"],
		["5e-324", "decision"],
		["9007199254740991", "decision"],
		["90071992547409910e-1", "decision"],
		["0e999999", "decision"],
		["1e-9999", "malformed_bundle"],
		["9007199254740993", "malformed_bundle"],
		["9007199254740991.4", "malformed_bundle"],
		["-9007199254740993", "malformed_bundle"],
		["1e999", "malformed_bundle"],
		["1e300", "malformed_bundle"],
		["2.4703282292062327e-324", "malformed_bundle"],
		["2.4703282292062328e-324", "decision"],
		["01", "malformed_bundle"],
		["NaN", "malformed_bundle"],
	])("context number %s is %s", async (token, expected) => {
		const world = createWorld();
		const text = withContext(world, { n: "__N__" }).replace('"__N__"', token);
		const result = await verifyText(world, text);
		if (expected === "decision") expect(result.kind).toBe("decision");
		else expect(result).toEqual(MALFORMED);
	});

	test("administrative integers reject negative zero and fractions, admit 0.0", async () => {
		// Each token gets its own world: distinct exact bytes at one finalized coordinate would be
		// (correctly) issuer equivocation, which is not what this test measures.
		async function verifyToken(field: "notBeforeMs" | "sequence", token: string) {
			const world = createWorld({ base: 0 });
			const text = JSON.stringify(world.bundlePayload());
			const placeholder = field === "notBeforeMs" ? '"notBeforeMs":0,' : '"sequence":1,';
			expect(text).toContain(placeholder);
			return verifyText(world, text.replace(placeholder, `"${field}":${token},`));
		}
		for (const [token, expected] of [
			["0", "decision"],
			["0.0", "decision"],
			["0e5", "decision"],
			["-0", "malformed_bundle"],
			["-0.0", "malformed_bundle"],
			["0.5", "malformed_bundle"],
		] as const) {
			const result = await verifyToken("notBeforeMs", token);
			if (expected === "decision") expect(result.kind).toBe("decision");
			else expect(result).toEqual(MALFORMED);
		}
		for (const token of ["1.0", "1e0", "10e-1"])
			expect((await verifyToken("sequence", token)).kind).toBe("decision");
		for (const token of ["1.5", "0", "-1", "9007199254740992"])
			expect(await verifyToken("sequence", token)).toEqual(MALFORMED);
	});
});

describe("acceptance 2: P1 text and structure", () => {
	test("invalid UTF-8, BOM, duplicate decoded keys and lone surrogates are malformed", async () => {
		const world = createWorld();
		const text = withContext(world, { s: "__S__" });
		const [before = "", after = ""] = text.split("__S__");
		const invalidUtf8 = Buffer.concat([
			Buffer.from(before),
			Buffer.from([0xc3, 0x28]),
			Buffer.from(after),
		]);
		expect(await verifyText(world, invalidUtf8)).toEqual(MALFORMED);
		const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
		expect(await verifyText(world, bom)).toEqual(MALFORMED);
		const duplicate = text.replace("{", '{"\\u006bind":"rolebook/offline-snapshot/v1",');
		expect(await verifyText(world, duplicate)).toEqual(MALFORMED);
		const surrogate = withContext(world, { s: "\ud800" });
		expect(surrogate).toContain("\\ud800");
		expect(await verifyText(world, surrogate)).toEqual(MALFORMED);
		const paired = withContext(world, { s: "\ud83d\ude00" });
		expect((await verifyText(world, paired)).kind).toBe("decision");
		expect(await verifyText(world, `${text}x`)).toEqual(MALFORMED);
	});

	test("unknown members at every closed level are malformed", async () => {
		const world = createWorld();
		const snapshot = snapshotObject();
		const binding = snapshot.binding as Json;
		const resource = snapshot.resource as Json;
		const payloads = [
			{ ...world.bundlePayload(), extra: 1 },
			world.bundlePayload({ ...snapshot, extra: 1 }),
			world.bundlePayload({ ...snapshot, binding: { ...binding, roles: [] } }),
			world.bundlePayload({ ...snapshot, resource: { ...resource, owner: "x" } }),
			world.bundlePayload({ ...snapshot, request: { permission: "document:read", action: "x" } }),
			{ ...world.bundlePayload(), snapshot: { ...snapshot, binding: [] } },
			{ ...world.bundlePayload(), snapshot: { ...snapshot, resource: "d1" } },
			{ ...world.bundlePayload(), snapshot: { ...snapshot, request: { permission: 7 } } },
			{
				...world.bundlePayload(),
				snapshot: { ...snapshot, request: { permission: "document:read", field: null } },
			},
			{ ...world.bundlePayload(), snapshot: { ...snapshot, request: {} } },
		];
		for (const payload of payloads)
			expect(await verifyText(world, JSON.stringify(payload))).toEqual(
				expect.objectContaining({ reason: "malformed_bundle" }),
			);
		const { policy: _policy, ...noPolicy } = snapshot;
		const missingPolicy = { ...world.bundlePayload(), snapshot: noPolicy };
		expect(await verifyText(world, JSON.stringify(missingPolicy))).toEqual(
			expect.objectContaining({ reason: "malformed_bundle" }),
		);
		const { sequence: _sequence, ...noSequence } = world.bundlePayload();
		expect(await verifyText(world, JSON.stringify(noSequence))).toEqual(MALFORMED);
		expect(await verifyText(world, "[]")).toEqual(MALFORMED);
		const wrongKind = world.bundlePayload(snapshot, { kind: "rolebook/offline-snapshot/v2" });
		expect(await verifyText(world, JSON.stringify(wrongKind))).toEqual(MALFORMED);
	});

	test("identity members present but not strings are malformed; absent ones incomplete", async () => {
		const world = createWorld();
		const snapshot = snapshotObject();
		const resource = snapshot.resource as Json;
		const cases: [Json, string][] = [
			[
				{ ...snapshot, binding: { ...(snapshot.binding as Json), subject: "u1" } },
				"malformed_bundle",
			],
			[
				{ ...snapshot, binding: { ...(snapshot.binding as Json), subject: { type: 1, id: "u1" } } },
				"malformed_bundle",
			],
			[
				{ ...snapshot, binding: { ...(snapshot.binding as Json), subject: { id: "u1" } } },
				"incomplete_snapshot",
			],
			[{ ...snapshot, resource: { ...resource, ref: [] } }, "malformed_bundle"],
			[
				{ ...snapshot, resource: { ...resource, ref: { type: "document" } } },
				"incomplete_snapshot",
			],
		];
		for (const [variant, reason] of cases) {
			const payload = { ...world.bundlePayload(), snapshot: variant };
			expect(await verifyText(world, JSON.stringify(payload))).toEqual(
				expect.objectContaining({ reason }),
			);
		}
	});

	test("structural budgets: depth, values, members, entries and string bytes", async () => {
		const world = createWorld();
		const nested = (levels: number) => `${"[".repeat(levels)}${"]".repeat(levels)}`;
		const deep = (levels: number) =>
			withContext(world, { deep: "__D__" }).replace('"__D__"', nested(levels));
		// The context's member value sits at depth 5 for one array; 60 arrays reach depth 64.
		expect(await verifyText(world, deep(61))).toEqual(MALFORMED);
		expect(await verifyText(world, deep(60))).toEqual(
			expect.objectContaining({ reason: "incomplete_snapshot" }),
		);
		const tooManyValues = Array.from({ length: 9 }, () => new Array(4_000).fill(0));
		expect(await verifyText(world, withContext(world, { v: tooManyValues }))).toEqual(MALFORMED);
		const members = (count: number) =>
			Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, 0]));
		expect(await verifyText(world, withContext(world, members(8_193)))).toEqual(MALFORMED);
		expect(await verifyText(world, withContext(world, members(8_192)))).toEqual(
			expect.objectContaining({ reason: "incomplete_snapshot" }),
		);
		expect(await verifyText(world, withContext(world, { a: new Array(4_097).fill(0) }))).toEqual(
			MALFORMED,
		);
		expect(await verifyText(world, withContext(world, { a: new Array(4_096).fill(0) }))).toEqual(
			expect.objectContaining({ reason: "incomplete_snapshot" }),
		);
		expect(await verifyText(world, withContext(world, { s: "a".repeat(16_385) }))).toEqual(
			MALFORMED,
		);
		// 8,193 two-byte characters: under the cap in UTF-16 units, over it in UTF-8 bytes.
		expect(await verifyText(world, withContext(world, { s: "\u00e9".repeat(8_193) }))).toEqual(
			MALFORMED,
		);
		const atCap = await verifyText(world, withContext(world, { s: "a".repeat(16_384) }));
		expect(atCap).not.toEqual(MALFORMED);
	});

	test("decoded payload cap is exact", async () => {
		const world = createWorld();
		const text = JSON.stringify(world.bundlePayload());
		const exact = text + " ".repeat(1_048_576 - Buffer.byteLength(text));
		expect((await verifyText(world, exact)).kind).toBe("decision");
		expect(await verifyText(world, `${exact} `)).toEqual(MALFORMED);
	});
});

describe("acceptance 2: compact framing", () => {
	test("protected header cap and closed members", async () => {
		const world = createWorld();
		const payload = JSON.stringify(world.bundlePayload());
		const header = bundleHeader(world.signer.kid);
		const sign = (headerText: string) =>
			world
				.verifier()
				.verifySnapshot(compactJws(headerText, payload, world.signer), world.enforcement);
		const exact = header + " ".repeat(1_024 - header.length);
		expect((await sign(exact)).kind).toBe("decision");
		expect(await sign(`${exact} `)).toEqual(MALFORMED);
		const fields = JSON.parse(header) as Json;
		for (const variant of [
			{ ...fields, crit: ["b64"] },
			{ ...fields, b64: false },
			{ alg: "EdDSA", kid: world.signer.kid, typ: "rolebook/offline-snapshot+jws" },
			{ ...fields, v: 2 },
			{ ...fields, typ: "JWT" },
			{ ...fields, typ: "rolebook/offline-trust-lease+jws" },
			{ ...fields, kid: "bad kid" },
			{ ...fields, kid: "" },
			{ ...fields, alg: "none" },
		])
			expect(await sign(JSON.stringify(variant))).toEqual(MALFORMED);
		expect(await sign("[]")).toEqual(MALFORMED);
		expect(await sign("")).toEqual(MALFORMED);
	});

	test("components must be exact canonical base64url with nothing around them", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const good = Buffer.from(world.bundle()).toString("latin1");
		const [h = "", p = "", s = ""] = good.split(".");
		const signature = Buffer.from(s, "base64url");
		const lastIndex = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".indexOf(
			s.at(-1) ?? "",
		);
		const altered = `${s.slice(0, -1)}${"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[lastIndex | 1]}`;
		const variants = [
			`${good}\n`,
			` ${good}`,
			`${good}.`,
			`${h}.${p}`,
			`${h}.${p}.${s}=`,
			`${h}.${p}.${altered}`,
			`${h}.${p}.${b64u(signature.subarray(0, 63))}`,
			`${h}.${p}.${b64u(Buffer.concat([signature, Buffer.from([0])]))}`,
			`${h}..${s}`,
			`${h}.${p.replace(/-/g, "+")}.${s}`,
			`${h}.${p}.${s.slice(0, -1)}`,
			"A".repeat(1_400_001),
		];
		for (const variant of variants) {
			if (variant === good) continue;
			expect(await verifier.verifySnapshot(ascii(variant), world.enforcement)).toEqual(MALFORMED);
		}
		expect(await verifier.verifySnapshot(ascii(good), world.enforcement)).toEqual(
			expect.objectContaining({ kind: "decision" }),
		);
		const nonAscii = new Uint8Array([...ascii(good), 0xc3, 0xa9]);
		expect(await verifier.verifySnapshot(nonAscii, world.enforcement)).toEqual(MALFORMED);
	});

	test("only genuine Uint8Array input is admitted, and it is copied first", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const bytes = world.bundle();
		const spoof = { length: bytes.length, [Symbol.toStringTag]: "Uint8Array" };
		const lying = new Uint16Array(4);
		Object.defineProperty(lying, Symbol.toStringTag, { value: "Uint8Array" });
		for (const input of [
			Buffer.from(bytes).toString("latin1"),
			Array.from(bytes),
			new Uint16Array(bytes),
			new DataView(bytes.buffer),
			spoof,
			lying,
			undefined,
		])
			expect(await verifier.verifySnapshot(input as never, world.enforcement)).toEqual(MALFORMED);
		const mutable = bytes.slice();
		const pending = verifier.verifySnapshot(mutable, world.enforcement);
		mutable.fill(0x41);
		expect((await pending).kind).toBe("decision");
		expect((await verifier.verifySnapshot(Buffer.from(bytes), world.enforcement)).kind).toBe(
			"decision",
		);
	});

	test("an Ed25519 signature over different signing input fails before payload parsing", async () => {
		const world = createWorld();
		const header = bundleHeader(world.signer.kid);
		const garbage = "not json";
		const signature = signBytes(world.signer, ascii(`${b64u(header)}.${b64u("other")}`));
		const bytes = compactJws(header, garbage, world.signer, signature);
		expect(await world.verifier().verifySnapshot(bytes, world.enforcement)).toEqual({
			kind: "no_decision",
			mode: "enforcement",
			reason: "signature_invalid",
		});
		// The same garbage, validly signed, reaches P1 and is malformed.
		expect(await verifyText(world, garbage)).toEqual(MALFORMED);
	});
});

describe("compact separator count", () => {
	/** Inputs with a wrong separator count, or two separators around invalid components. */
	function badSeparators(valid: Uint8Array, max: number): [string, Uint8Array][] {
		const good = Buffer.from(valid).toString("latin1");
		return [
			["0 dots", ascii("AAAA")],
			["1 dot", ascii("AAAA.AAAA")],
			["2 dots", ascii("AAAA.AAAA.AAAA")],
			["2 dots alone", ascii("..")],
			["3 dots", ascii("AAAA.AAAA.AAAA.AAAA")],
			["3 dots alone", ascii("...")],
			["a valid frame, then a 3rd dot", ascii(`${good}.`)],
			["a valid frame, then dots up to the limit", ascii(good.padEnd(max, "."))],
			["a 3rd dot, then a byte outside base64url", ascii(`${good}.\n`)],
			["a byte outside base64url, then a 3rd dot", ascii(`${good}\n.`)],
			["one dot below the limit", new Uint8Array(max - 1).fill(0x2e)],
			["dots at the limit", new Uint8Array(max).fill(0x2e)],
			["dots over the limit", new Uint8Array(max + 1).fill(0x2e)],
		];
	}

	test("a bundle is malformed_bundle", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		for (const [name, bytes] of badSeparators(world.bundle(), BUNDLE_COMPACT_MAX))
			expect([name, await verifier.verifySnapshot(bytes, world.enforcement)]).toEqual([
				name,
				MALFORMED,
			]);
	});

	test("a lease to install is malformed_bundle", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		for (const [name, bytes] of badSeparators(world.lease({ revision: 2 }), LEASE_COMPACT_MAX))
			expect([name, await verifier.installTrustLease(bytes)]).toEqual([
				name,
				{ kind: "no_decision", reason: "malformed_bundle" },
			]);
		expect(world.store.installCalls).toBe(0);
	});

	test("an installed lease is trust_unavailable", async () => {
		const world = createWorld();
		const verifier = world.verifier();
		const installed = world.store.lease;
		if (installed === undefined) throw new Error("the world starts with a lease");
		for (const [name, bytes] of badSeparators(installed.bytes, LEASE_COMPACT_MAX)) {
			// The store port itself refuses a lease over the limit, before any framing.
			const reason = bytes.length > LEASE_COMPACT_MAX ? "state_unavailable" : "trust_unavailable";
			world.store.lease = { ...installed, bytes, digest: sha256(bytes) };
			expect([name, await verifier.verifySnapshot(world.bundle(), world.enforcement)]).toEqual([
				name,
				{ kind: "no_decision", mode: "enforcement", reason },
			]);
		}
	});

	/** Decodes through a proxy that records the highest index and the number of byte reads. */
	function observe(bytes: Uint8Array, frame: Frame, fail: OfflineFailure) {
		let reads = 0;
		let highest = -1;
		const watched = new Proxy(bytes, {
			get(target, key) {
				if (typeof key === "string" && /^\d+$/.test(key)) {
					reads++;
					highest = Math.max(highest, Number(key));
				}
				// The typed array is the receiver, because its getters need its internal slots.
				return Reflect.get(target, key, target);
			},
		});
		let thrown: unknown;
		try {
			decodeCompact(watched, frame, fail);
		} catch (error) {
			thrown = error;
		}
		return { reads, highest, thrown };
	}

	test("decoding reads nothing past the 3rd dot", () => {
		for (const [frame, fail] of [
			[BUNDLE_FRAME, "malformed_bundle"],
			[LEASE_FRAME, "trust_unavailable"],
		] as const) {
			const flood = new Uint8Array(frame.compactMax).fill(0x2e);
			const prefixed = flood.slice();
			prefixed.set(ascii("AAAA.AAAA.AAAA."));
			for (const [bytes, expected] of [
				[flood, 3],
				[prefixed, 15],
			] as const) {
				const { reads, highest, thrown } = observe(bytes, frame, fail);
				// Three separators seen in total, so nothing kept per separator can grow with the input.
				expect({ reads, highest }).toEqual({ reads: expected, highest: expected - 1 });
				expect(thrown).toEqual(new Refusal(fail));
				expect((thrown as Refusal).reason).toBe(fail);
			}
		}
	});
});
