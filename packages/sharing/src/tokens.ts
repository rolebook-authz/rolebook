import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isUint8Array } from "node:util/types";
import type { InvitationTokenProtector, SharingClock, SharingIdGenerator } from "./types.js";

const MIN_KEY_BYTES = 32;
/**
 * Random keys of the minimum length have far more distinct bytes than this. Fewer means a
 * placeholder, a zero-filled buffer, or a short word repeated to length.
 */
const MIN_DISTINCT_KEY_BYTES = 8;
/**
 * The text form of a generated key: a version prefix, 32 random bytes in canonical base64url, and a
 * check of those bytes. Text cannot prove it came from a random source, so instead of guessing
 * whether a string looks random, a string key must carry this check, which a passphrase or a key
 * typed by hand fails except by a 1 in 2^36 accident.
 */
const GENERATED_KEY = /^rbk1_([A-Za-z0-9_-]{43})([A-Za-z0-9_-]{6})$/;

/** The check a generated key carries: the first 36 bits of SHA-256 over its bytes, as base64url. */
function keyCheck(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("base64url").slice(0, 6);
}

/**
 * Generate a key for `createHmacInvitationTokens`: 32 random bytes in the checked text form
 * `rbk1_<base64url bytes><check>`, ready to store as a secret environment variable. Generate it
 * once and keep it stable; changing it invalidates every outstanding invitation.
 */
export function generateInvitationTokenKey(): string {
	return generateSecretKey();
}

/** 32 fresh random bytes in the checked text form shared by every generated sharing secret key. */
export function generateSecretKey(): string {
	for (;;) {
		const bytes = randomBytes(MIN_KEY_BYTES);
		// Never hand out a key the capture below would refuse as a placeholder.
		if (new Set(bytes).size >= MIN_DISTINCT_KEY_BYTES)
			return `rbk1_${bytes.toString("base64url")}${keyCheck(bytes)}`;
	}
}

/** Whether a string key is a generated key: the checked form, canonical, with a valid check. */
function generatedKey(key: string): boolean {
	const match = GENERATED_KEY.exec(key);
	if (!match) return false;
	const [, encoded = "", check] = match;
	const bytes = Buffer.from(encoded, "base64url");
	return (
		bytes.toString("base64url") === encoded &&
		check === keyCheck(bytes) &&
		new Set(bytes).size >= MIN_DISTINCT_KEY_BYTES
	);
}

/**
 * Validate and copy one secret key. A string must be a generated key, the output of `generator`;
 * it is used as its UTF-8 bytes, like every string key before it. Any other secret, such as
 * `openssl rand` output, is passed as a `Uint8Array` of at least 32 random bytes (for example
 * `Buffer.from(hex, "hex")`); those bytes cannot be checked for randomness beyond rejecting an
 * obvious placeholder. An older string key is kept, with every digest it made, by passing
 * `new TextEncoder().encode(key)`. `label` names the key in error messages. The copy, including of
 * a `Buffer` subclass or a view into a larger buffer, means later rotation or clearing by the
 * caller cannot alter it.
 */
export function captureSecretKey(key: unknown, label: string, generator: string): Uint8Array {
	if (typeof key !== "string" && !isUint8Array(key))
		throw new TypeError(`${label} keys must be a string or Uint8Array`);
	if (typeof key === "string") {
		if (!generatedKey(key)) {
			// A secret read from a file often keeps its trailing newline; say so instead of
			// suggesting the key did not come from the generator. It is not trimmed silently.
			if (key.trim() !== key && generatedKey(key.trim()))
				throw new Error(`${label} keys must not have surrounding whitespace`);
			throw new Error(
				`${label} keys given as a string must come from ${generator}(); pass other random key material as a Uint8Array of at least ${MIN_KEY_BYTES} bytes, or an existing string key as new TextEncoder().encode(key)`,
			);
		}
		return new TextEncoder().encode(key);
	}
	const keyBytes = new Uint8Array(key);
	if (keyBytes.byteLength < MIN_KEY_BYTES)
		throw new Error(`${label} keys must contain at least ${MIN_KEY_BYTES} bytes`);
	if (new Set(keyBytes).size < MIN_DISTINCT_KEY_BYTES)
		throw new Error(`${label} keys must be random; use ${generator}() to create one`);
	return keyBytes;
}

/**
 * Protect invitation secrets with HMAC-SHA256. The key must be at least 32 bytes of secret random
 * data: the output of `generateInvitationTokenKey()`, or random bytes as a `Uint8Array`. A
 * passphrase is not a key and is rejected as a string; see `captureSecretKey`.
 */
export function createHmacInvitationTokens(key: string | Uint8Array): InvitationTokenProtector {
	const keyBytes = captureSecretKey(key, "Invitation token", "generateInvitationTokenKey");
	const digest = (secret: string) =>
		createHmac("sha256", keyBytes).update(secret, "utf8").digest("base64url");
	return Object.freeze({
		issue() {
			const secret = randomBytes(32).toString("base64url");
			return Object.freeze({ secret, digest: digest(secret) });
		},
		digest,
	});
}

export const systemClock: SharingClock = Object.freeze({ now: () => new Date() });
export const randomIdGenerator: SharingIdGenerator = Object.freeze({ next: () => randomUUID() });

export function assertTokenSafeInvitationId(invitationId: string): void {
	if (
		typeof invitationId !== "string" ||
		invitationId.length === 0 ||
		invitationId.length > 128 ||
		invitationId.includes(".")
	) {
		throw new Error("Invitation IDs must be a non-empty token-safe ID without '.'");
	}
}

export function formatInvitationToken(invitationId: string, secret: string): string {
	assertTokenSafeInvitationId(invitationId);
	return `${invitationId}.${secret}`;
}

export function parseInvitationToken(
	token: string,
): { readonly invitationId: string; readonly secret: string } | undefined {
	if (typeof token !== "string" || token.length > 512) return undefined;
	const separator = token.indexOf(".");
	if (separator < 1 || separator === token.length - 1) return undefined;
	if (token.indexOf(".", separator + 1) !== -1) return undefined;
	const invitationId = token.slice(0, separator);
	const secret = token.slice(separator + 1);
	if (invitationId.length > 128 || secret.length > 256) return undefined;
	return Object.freeze({ invitationId, secret });
}

export function constantTimeEqual(left: string, right: string): boolean {
	const leftBytes = Buffer.from(left, "utf8");
	const rightBytes = Buffer.from(right, "utf8");
	return leftBytes.byteLength === rightBytes.byteLength && timingSafeEqual(leftBytes, rightBytes);
}
