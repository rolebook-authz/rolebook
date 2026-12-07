import { describe, expect, test } from "bun:test";
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import {
	createCursorSealers,
	createNamedQueryCursorSealer,
	type NamedQueryCursorScope,
} from "../src/cursors.js";
import {
	openNamedQueryCursor,
	parseCursorPayload,
	policyAndTimeCompatible,
	sealNamedQueryCursor,
} from "../src/named-query-cursor.js";
import { compileRegistry } from "../src/named-query-registry.js";
import { binding, createLab, CURSOR_KEY, sortDefinition } from "./named-query-harness.js";

const scope: NamedQueryCursorScope = Object.freeze({
	environmentId: "env",
	tenantId: "tenant_a",
	actor: { type: "user", id: "alice" },
});
const digest = (character: string) => character.repeat(64);

/** Seal exactly like the documented format, independently of `cursors.ts`. */
function referenceSeal(
	label: string,
	units: number,
	lengthBytes: 1 | 2,
	position: string,
	aad: readonly unknown[],
): string {
	const key = Buffer.from(
		hkdfSync("sha256", new TextEncoder().encode(CURSOR_KEY), "rolebook/sharing", label, 32),
	);
	const nonce = randomBytes(24);
	const subkey = createHmac("sha256", key).update(nonce.subarray(0, 12)).digest();
	const plaintext = Buffer.alloc(lengthBytes + units * 2);
	plaintext.writeUIntBE(position.length, 0, lengthBytes);
	plaintext.write(position, lengthBytes, "utf16le");
	const cipher = createCipheriv("aes-256-gcm", subkey, nonce.subarray(12), { authTagLength: 16 });
	cipher.setAAD(Buffer.from(JSON.stringify(aad), "utf8"));
	const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([Buffer.of(1), nonce, ciphertext, cipher.getAuthTag()]).toString(
		"base64url",
	);
}

function referenceOpen(
	label: string,
	lengthBytes: 1 | 2,
	cursor: string,
	aad: readonly unknown[],
): string {
	const key = Buffer.from(
		hkdfSync("sha256", new TextEncoder().encode(CURSOR_KEY), "rolebook/sharing", label, 32),
	);
	const bytes = Buffer.from(cursor, "base64url");
	const nonce = bytes.subarray(1, 25);
	const decipher = createDecipheriv(
		"aes-256-gcm",
		createHmac("sha256", key).update(nonce.subarray(0, 12)).digest(),
		nonce.subarray(12),
		{ authTagLength: 16 },
	);
	decipher.setAAD(Buffer.from(JSON.stringify(aad), "utf8"));
	decipher.setAuthTag(bytes.subarray(bytes.length - 16));
	const plain = Buffer.concat([
		decipher.update(bytes.subarray(25, bytes.length - 16)),
		decipher.final(),
	]);
	const length = plain.readUIntBE(0, lengthBytes);
	return plain.toString("utf16le", lengthBytes, lengthBytes + length * 2);
}

describe("existing cursor formats are unchanged", () => {
	const listingScope = {
		tenantId: "t",
		subject: { type: "user", id: "u" },
		type: "project",
		action: "read",
		permission: "project:read",
	};
	const auditScope = {
		tenantId: "t",
		subject: { type: "user", id: "u" },
		resource: { type: "project", id: "p" },
	};

	test("listing cursors keep their label, associated data and 398-character length", () => {
		const sealers = createCursorSealers(CURSOR_KEY);
		const label = "rolebook/sharing/listing-cursor/v1";
		const aad = [label, 1, "t", "user", "u", "project", "read", "project:read"];
		const sealed = sealers.listing.seal("resource-9", listingScope);
		expect(sealed).toHaveLength(398);
		expect(referenceOpen(label, 1, sealed, aad)).toBe("resource-9");
		expect(
			sealers.listing.unseal(referenceSeal(label, 128, 1, "resource-9", aad), listingScope),
		).toBe("resource-9");
	});

	test("audit cursors keep their label, associated data and 1423-character length", () => {
		const sealers = createCursorSealers(CURSOR_KEY);
		const label = "rolebook/sharing/audit-cursor/v1";
		const aad = [label, 1, "t", "user", "u", "project", "p", "audit"];
		const sealed = sealers.audit.seal('["2026-01-01T00:00:00.000000Z","e1"]', auditScope);
		expect(sealed).toHaveLength(1_423);
		expect(referenceOpen(label, 2, sealed, aad)).toBe('["2026-01-01T00:00:00.000000Z","e1"]');
		expect(sealers.audit.unseal(referenceSeal(label, 512, 2, "x", aad), auditScope)).toBe("x");
	});

	test("named-query cursors use their own label and the specified associated data", () => {
		const sealer = createNamedQueryCursorSealer(CURSOR_KEY);
		const label = "rolebook/named-query/v1";
		const aad = [label, 1, "env", "tenant_a", "user", "alice"];
		const sealed = sealer.seal('{"a":1}', scope);
		expect(sealed).toHaveLength(10_980);
		expect(referenceOpen(label, 2, sealed, aad)).toBe('{"a":1}');
		expect(sealer.unseal(referenceSeal(label, 4_096, 2, "p", aad), scope)).toBe("p");
		// The formats never open as one another, even under the same secret.
		const listing = createCursorSealers(CURSOR_KEY).listing;
		expect(() =>
			listing.unseal(sealed, {
				tenantId: "tenant_a",
				subject: { type: "user", id: "alice" },
				type: "env",
				action: "a",
				permission: "p",
			}),
		).toThrow();
		expect(() =>
			sealer.unseal(
				listing.seal("x", {
					tenantId: "tenant_a",
					subject: { type: "user", id: "alice" },
					type: "t",
					action: "a",
					permission: "p",
				}),
				scope,
			),
		).toThrow();
	});

	test("the named-query sealer has no random default and caps the plaintext", () => {
		expect(() => createNamedQueryCursorSealer(undefined)).toThrow();
		const sealer = createNamedQueryCursorSealer([CURSOR_KEY]);
		expect(() => sealer.seal("x".repeat(4_097), scope)).toThrow(RangeError);
		expect(() => sealer.seal("", scope)).toThrow(RangeError);
		expect(sealer.seal("x".repeat(4_096), scope)).toHaveLength(10_980);
	});
});

describe("payload stages", () => {
	async function expectation() {
		const lab = await createLab();
		const { getVersionedTransactionRuntime } =
			await import("../src/internal/transaction-runtime.js");
		const registry = compileRegistry(
			[sortDefinition()],
			getVersionedTransactionRuntime(lab.sharing).definitionResources,
		);
		const compiled = registry?.get("documents");
		if (!compiled) throw new Error("registry");
		return {
			compiled,
			filterDigest: digest("1"),
			contextDigest: digest("2"),
			sessionDigest: digest("3"),
		};
	}
	const sealer = createNamedQueryCursorSealer(CURSOR_KEY);

	async function basePayload() {
		const expected = await expectation();
		return {
			expected,
			payload: {
				version: 1,
				queryName: "documents",
				queryVersion: "v1",
				schemaVersion: "s1",
				profile: "sql-binary-v1",
				queryDigest: expected.compiled.queryDigest,
				filterDigest: digest("1"),
				contextDigest: digest("2"),
				sessionDigest: digest("3"),
				policyDigest: digest("4"),
				position: { null: false, value: 5, id: "d1" } as Record<string, unknown>,
				issuedAt: 1_000,
				expiresAt: 901_000,
			} as Record<string, unknown>,
		};
	}
	const open = (expected: Awaited<ReturnType<typeof expectation>>, payload: unknown) =>
		openNamedQueryCursor(sealer, sealer.seal(canonicalValueJson(payload), scope), scope, expected);

	test("a well-formed payload opens", async () => {
		const { expected, payload } = await basePayload();
		expect(open(expected, payload)).toMatchObject({ ok: true });
		expect(open(expected, { ...payload, position: { null: true, id: "d1" } })).toMatchObject({
			ok: true,
		});
	});

	const invalid: [string, (payload: Record<string, unknown>) => unknown][] = [
		["an unknown field", (p) => ({ ...p, extra: 1 })],
		["a missing field", (p) => ({ ...p, issuedAt: undefined })],
		["another payload version", (p) => ({ ...p, version: 2 })],
		["a malformed digest", (p) => ({ ...p, filterDigest: "ABC" })],
		["an uppercase digest", (p) => ({ ...p, policyDigest: "A".repeat(64) })],
		["a bad query name", (p) => ({ ...p, queryName: "1x" })],
		["expiresAt not issuedAt + 900000", (p) => ({ ...p, expiresAt: 901_001 })],
		["negative issuedAt", (p) => ({ ...p, issuedAt: -1, expiresAt: 899_999 })],
		["fractional issuedAt", (p) => ({ ...p, issuedAt: 1.5, expiresAt: 900_001.5 })],
		[
			"a position value with null true",
			(p) => ({ ...p, position: { null: true, value: 1, id: "d" } }),
		],
		["a missing position value", (p) => ({ ...p, position: { null: false, id: "d" } })],
		[
			"a position with an extra key",
			(p) => ({ ...p, position: { null: false, value: 1, id: "d", x: 1 } }),
		],
		[
			"a position ID with a control character",
			(p) => ({ ...p, position: { null: false, value: 1, id: "d\n" } }),
		],
		["an empty position ID", (p) => ({ ...p, position: { null: false, value: 1, id: "" } })],
		[
			"a position ID over 128 units",
			(p) => ({ ...p, position: { null: false, value: 1, id: "x".repeat(129) } }),
		],
		[
			"a fractional position value",
			(p) => ({ ...p, position: { null: false, value: 1.5, id: "d" } }),
		],
		["an object position value", (p) => ({ ...p, position: { null: false, value: {}, id: "d" } })],
		[
			"a position string over 512 units",
			(p) => ({ ...p, position: { null: false, value: "x".repeat(513), id: "d" } }),
		],
		[
			"a position of the wrong registered type",
			(p) => ({ ...p, position: { null: false, value: "5", id: "d" } }),
		],
		[
			"a boolean position for an integer sort",
			(p) => ({ ...p, position: { null: false, value: true, id: "d" } }),
		],
		["a non-object payload", () => [1]],
	];
	for (const [name, mutate] of invalid)
		test(`INVALID_CURSOR for ${name}`, async () => {
			const { expected, payload } = await basePayload();
			const changed = mutate(payload) as Record<string, unknown>;
			if (changed && !Array.isArray(changed))
				for (const key of Object.keys(changed)) if (changed[key] === undefined) delete changed[key];
			expect(open(expected, changed)).toEqual({ ok: false, code: "INVALID_CURSOR" });
		});

	test("INVALID_CURSOR for a non-JSON or non-canonical payload", async () => {
		const { expected, payload } = await basePayload();
		for (const text of ["not json", JSON.stringify(payload, null, 1)])
			expect(openNamedQueryCursor(sealer, sealer.seal(text, scope), scope, expected)).toEqual({
				ok: false,
				code: "INVALID_CURSOR",
			});
		expect(parseCursorPayload("null")).toBeUndefined();
	});

	const stale: [string, (payload: Record<string, unknown>) => unknown][] = [
		["another query name", (p) => ({ ...p, queryName: "other" })],
		["another query version", (p) => ({ ...p, queryVersion: "v2" })],
		["another schema version", (p) => ({ ...p, schemaVersion: "s2" })],
		["another profile", (p) => ({ ...p, profile: "sql-binary-v2" })],
		["another query digest", (p) => ({ ...p, queryDigest: digest("9") })],
		["another filter digest", (p) => ({ ...p, filterDigest: digest("9") })],
		["another context digest", (p) => ({ ...p, contextDigest: digest("9") })],
		["another session digest", (p) => ({ ...p, sessionDigest: digest("9") })],
		// Registry mismatch wins over a position that would be invalid for the selected sort.
		[
			"a digest mismatch with a wrong-type position",
			(p) => ({
				...p,
				filterDigest: digest("9"),
				position: { null: false, value: "text", id: "d" },
			}),
		],
	];
	for (const [name, mutate] of stale)
		test(`CURSOR_STALE_RESTART for ${name}`, async () => {
			const { expected, payload } = await basePayload();
			expect(open(expected, mutate(payload))).toEqual({ ok: false, code: "CURSOR_STALE_RESTART" });
		});

	test("generic validation precedes compatibility", async () => {
		const { expected, payload } = await basePayload();
		expect(open(expected, { ...payload, queryName: "other", expiresAt: 5 })).toEqual({
			ok: false,
			code: "INVALID_CURSOR",
		});
	});

	test("policy and time window", async () => {
		const { payload } = await basePayload();
		const parsed = parseCursorPayload(canonicalValueJson(payload));
		if (!parsed) throw new Error("payload");
		expect(policyAndTimeCompatible(parsed, digest("4"), 1_000)).toBe(true);
		expect(policyAndTimeCompatible(parsed, digest("4"), 900_999)).toBe(true);
		expect(policyAndTimeCompatible(parsed, digest("4"), 901_000)).toBe(false);
		expect(policyAndTimeCompatible(parsed, digest("4"), 999)).toBe(false);
		expect(policyAndTimeCompatible(parsed, digest("5"), 1_000)).toBe(false);
	});

	test("maximum-value payloads with worst-case escaping fit; overruns are refused, not truncated", async () => {
		const { expected } = await basePayload();
		const longest = {
			queryName: `q${"-".repeat(63)}`,
			queryVersion: `v${"_".repeat(63)}`,
			schemaVersion: `s${"9".repeat(63)}`,
			queryDigest: digest("a"),
			filterDigest: digest("b"),
			contextDigest: digest("c"),
			sessionDigest: digest("d"),
			policyDigest: digest("e"),
			position: { null: false, value: '"\\'.repeat(256), id: '\\"'.repeat(64) },
			evaluatedAt: Number.MAX_SAFE_INTEGER - 900_000,
		};
		const sealed = sealNamedQueryCursor(sealer, scope, longest);
		expect(sealed).toHaveLength(10_980);
		expect(() =>
			sealNamedQueryCursor(sealer, scope, { ...longest, evaluatedAt: Number.MAX_SAFE_INTEGER }),
		).toThrow(RangeError);
		expect(() =>
			sealNamedQueryCursor(sealer, scope, {
				...longest,
				position: { null: false, value: "x".repeat(5_000), id: "d" },
			}),
		).toThrow(RangeError);
		expect(expected.compiled.definition.name).toBe("documents");
	});

	test("binding digests follow the exact recipes", async () => {
		const { captureQueryBinding, sha256Json } = await import("../src/named-query-registry.js");
		const captured = captureQueryBinding(binding({ context: { region: "eu", n: -0 } }));
		expect(captured?.contextDigest).toBe(
			sha256Json({ tenantId: "tenant_a", context: { region: "eu", n: 0 } }),
		);
		expect(captured?.sessionDigest).toBe(sha256Json("session-1"));
		const { createHash } = await import("node:crypto");
		expect(sha256Json("session-1")).toBe(
			createHash("sha256").update(canonicalValueJson("session-1"), "utf8").digest("hex"),
		);
	});
});
