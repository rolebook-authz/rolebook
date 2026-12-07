import { copyBytes, hex } from "./bytes.js";
import { refuse } from "./failure.js";

export type VerifyFn = (key32: Uint8Array, message: Uint8Array, signature64: Uint8Array) => unknown;
export type SignFn = (message: Uint8Array) => unknown;
export type RandomFn = (length: number) => unknown;

/**
 * Calls the injected Ed25519 verifier with fresh copies. Only a boolean result counts; a throw,
 * a rejection or any other value is an unexpected crypto fault (`internal_fault`), never a deny.
 */
export async function verifySignature(
	verify: VerifyFn,
	key: Uint8Array,
	message: Uint8Array,
	signature: Uint8Array,
): Promise<boolean> {
	let result: unknown;
	try {
		result = await verify(key.slice(), message.slice(), signature.slice());
	} catch {
		refuse("internal_fault");
	}
	if (typeof result !== "boolean") refuse("internal_fault");
	return result;
}

/** Calls the configured signer; the result must be exactly 64 bytes, copied before use. */
export async function signMessage(sign: SignFn, message: Uint8Array): Promise<Uint8Array> {
	let result: unknown;
	try {
		result = await sign(message.slice());
	} catch {
		refuse("internal_fault");
	}
	const signature = copyBytes(result, 64);
	if (signature?.length !== 64) refuse("internal_fault");
	return signature;
}

/** A random UUIDv4 from 16 CSPRNG bytes. A failing or malformed source is `internal_fault`. */
export function randomUuid(random: RandomFn): string {
	let result: unknown;
	try {
		result = random(16);
	} catch {
		refuse("internal_fault");
	}
	const bytes = copyBytes(result, 16);
	if (bytes?.length !== 16) refuse("internal_fault");
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const digits = hex(bytes);
	return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-${digits.slice(12, 16)}-${digits.slice(16, 20)}-${digits.slice(20)}`;
}
