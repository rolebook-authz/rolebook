import { describe, expect, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { runInNewContext } from "node:vm";
import { createHmacInvitationTokens, generateInvitationTokenKey } from "../src/index.js";

describe("HMAC invitation tokens", () => {
	test("rejects unsupported key inputs instead of coercing them", () => {
		for (const key of [
			new ArrayBuffer(32),
			{ length: 64 },
			Array(32).fill(1),
			new Uint16Array(32),
			new DataView(new ArrayBuffer(32)),
			null,
			64,
		]) {
			expect(() => createHmacInvitationTokens(key as unknown as Uint8Array)).toThrow(
				"Invitation token keys must be a string or Uint8Array",
			);
		}
	});

	test("copies only the bytes of a cross-realm Uint8Array view", () => {
		const key = runInNewContext(
			"new Uint8Array(Uint8Array.from({ length: 64 }, (_, index) => index).buffer, 16, 32)",
		) as Uint8Array;
		const tokens = createHmacInvitationTokens(key);
		const expected = createHmacInvitationTokens(
			Uint8Array.from({ length: 32 }, (_, index) => index + 16),
		).digest("secret");
		expect(tokens.digest("secret")).toBe(expected);
		key.fill(0);
		expect(tokens.digest("secret")).toBe(expected);
	});

	test("copies a caller-owned Uint8Array key", () => {
		const key = Buffer.from(Array.from({ length: 32 }, (_, index) => index));
		const tokens = createHmacInvitationTokens(key);
		const issued = tokens.issue();
		const digestBeforeKeyMutation = tokens.digest("known-secret");

		key.fill(0);
		key.set(Buffer.from(Array.from({ length: 32 }, (_, index) => 255 - index)));

		expect(tokens.digest(issued.secret)).toBe(issued.digest);
		expect(tokens.digest("known-secret")).toBe(digestBeforeKeyMutation);
		const later = tokens.issue();
		expect(tokens.digest(later.secret)).toBe(later.digest);
	});

	test("requires at least 32 key bytes", () => {
		expect(() => createHmacInvitationTokens(new Uint8Array(31))).toThrow(
			"Invitation token keys must contain at least 32 bytes",
		);
	});

	test("keeps using a string key's UTF-8 bytes, so existing invitation digests stay valid", () => {
		expect(
			createHmacInvitationTokens("rbk1_Gq3v9TzX1mKpL7wR2nYb8cJdHs5eUfA0iQoV4tE6xW8h47e-j").digest(
				"known-secret-value",
			),
		).toBe("Csk3IkMLTwJK13qw6VMQVjtmhNf0MLgeYwFDmNtDPCU");
	});

	test("rejects byte keys that are obviously not random", () => {
		for (const key of [
			new Uint8Array(32),
			Buffer.alloc(64, 0x61),
			Uint8Array.from({ length: 64 }, (_, index) => index % 7),
		]) {
			expect(() => createHmacInvitationTokens(key)).toThrow(
				"Invitation token keys must be random; use generateInvitationTokenKey() to create one",
			);
		}
	});

	test("rejects every string key that generateInvitationTokenKey() did not produce", () => {
		const generated = generateInvitationTokenKey();
		const bytes = randomBytes(32);
		for (const key of [
			"a".repeat(64),
			"password-password-password-12345",
			"my_super_secret_invitation_key_for_production_2024",
			// Title-Case and CamelCase passphrases look as varied as base64.
			"Correct-Horse-Battery-Staple-With-Extra-Words-Now",
			"MySuperSecretInvitationKeyForProductionUse2026Now",
			"Acme-Corp-Production-Invitation-Signing-Key-2026-V2",
			// Random bytes in any other text form go in as bytes instead.
			bytes.toString("base64url"),
			bytes.toString("base64"),
			bytes.toString("hex"),
			// A generated key with a changed character, a dropped check, or surrounding whitespace.
			`${generated.slice(0, 10)}${generated[10] === "A" ? "B" : "A"}${generated.slice(11)}`,
			generated.slice(0, -6),
			// The check with one character changed.
			`${generated.slice(0, -1)}${generated.endsWith("A") ? "B" : "A"}`,
			// A non-canonical spelling of the last payload character: the same 32 bytes, so the check
			// still matches, but one key has exactly one spelling.
			nonCanonical(generated),
			// A placeholder in the generated form, with a valid check over 32 zero bytes.
			checked(new Uint8Array(32)),
		]) {
			expect(() => createHmacInvitationTokens(key)).toThrow(
				"Invitation token keys given as a string must come from generateInvitationTokenKey(); pass other random key material as a Uint8Array of at least 32 bytes, or an existing string key as new TextEncoder().encode(key)",
			);
		}
	});

	test("names surrounding whitespace on a generated key instead of trimming it", () => {
		const generated = generateInvitationTokenKey();
		for (const key of [`${generated}\n`, ` ${generated}`, `${generated}\r\n`]) {
			expect(() => createHmacInvitationTokens(key)).toThrow(
				"Invitation token keys must not have surrounding whitespace",
			);
		}
	});

	test("accepts generated keys and random bytes, including decoded hex secrets", () => {
		const bytes = randomBytes(32);
		for (const key of [
			generateInvitationTokenKey(),
			bytes,
			Buffer.from(bytes.toString("hex"), "hex"),
			// An older string key, kept with every digest it made.
			new TextEncoder().encode("Correct-Horse-Battery-Staple-With-Extra-Words-Now"),
		]) {
			const tokens = createHmacInvitationTokens(key);
			const issued = tokens.issue();
			expect(tokens.digest(issued.secret)).toBe(issued.digest);
		}
		// Encoding an older string key keeps the digests it made as a string.
		const legacy = "an-older-passphrase-style-key-value";
		expect(createHmacInvitationTokens(new TextEncoder().encode(legacy)).digest("x")).toBe(
			createHmac("sha256", legacy).update("x", "utf8").digest("base64url"),
		);
	});

	test("generates distinct checked keys over 32 random bytes that the protector accepts", () => {
		const key = generateInvitationTokenKey();
		expect(key).toMatch(/^rbk1_[A-Za-z0-9_-]{49}$/);
		expect(Buffer.from(key.slice(5, 48), "base64url").byteLength).toBe(32);
		expect(generateInvitationTokenKey()).not.toBe(key);
		const tokens = createHmacInvitationTokens(key);
		const issued = tokens.issue();
		expect(tokens.digest(issued.secret)).toBe(issued.digest);
	});
});

/** The same key with its 43rd base64url character's unused low bits set, which decodes identically. */
function nonCanonical(key: string): string {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
	const last = key[47] ?? "A";
	const index = alphabet.indexOf(last);
	return `${key.slice(0, 47)}${alphabet[(index & ~3) | ((index & 3) === 3 ? 1 : 3)]}${key.slice(48)}`;
}

/** Bytes in the generated text form with a valid check, whether or not they are random. */
function checked(bytes: Uint8Array): string {
	const encoded = Buffer.from(bytes).toString("base64url");
	return `rbk1_${encoded}${createHash("sha256").update(bytes).digest("base64url").slice(0, 6)}`;
}
