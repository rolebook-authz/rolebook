import { createHash } from "node:crypto";

const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(Uint8Array.prototype) as object;

function intrinsicGetter(key: PropertyKey): (this: unknown) => unknown {
	return Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, key)?.get as (
		this: unknown,
	) => unknown;
}

// The intrinsic getters read internal slots, so a subclass or a spoofed own property cannot lie
// about the element type or the length.
const tagOf = intrinsicGetter(Symbol.toStringTag);
const byteLengthOf = intrinsicGetter("byteLength");

/**
 * Copies a genuine `Uint8Array` of at most `max` bytes into a fresh array. Anything else, or a
 * longer array, is `undefined`. The copy is made before any byte is inspected, so a caller or
 * dependency mutating its array afterwards changes nothing. A view whose buffer was detached
 * (transferred) passes the tag check with length 0 but cannot be copied; that, and any other
 * intrinsic, allocation or copy failure, is also `undefined`, so each caller maps it to its own
 * boundary reason instead of an unexpected throw.
 */
export function copyBytes(value: unknown, max: number): Uint8Array | undefined {
	try {
		if (tagOf.call(value) !== "Uint8Array") return undefined;
		const length = byteLengthOf.call(value) as number;
		if (length > max) return undefined;
		const copy = new Uint8Array(length);
		copy.set(value as Uint8Array);
		return copy;
	} catch {
		return undefined;
	}
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const LOOKUP = new Int8Array(128).fill(-1);
for (let index = 0; index < ALPHABET.length; index++) LOOKUP[ALPHABET.charCodeAt(index)] = index;

/** True for an ASCII byte of the base64url alphabet. */
export function isBase64UrlByte(byte: number): boolean {
	return byte < 128 && (LOOKUP[byte] ?? -1) >= 0;
}

/** Unpadded base64url. */
export function encodeBase64Url(bytes: Uint8Array): string {
	let text = "";
	let index = 0;
	for (; index + 2 < bytes.length; index += 3) {
		const word =
			((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0);
		text +=
			ALPHABET.charAt((word >> 18) & 63) +
			ALPHABET.charAt((word >> 12) & 63) +
			ALPHABET.charAt((word >> 6) & 63) +
			ALPHABET.charAt(word & 63);
	}
	const rest = bytes.length - index;
	if (rest > 0) {
		const word = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8);
		text += ALPHABET.charAt((word >> 18) & 63) + ALPHABET.charAt((word >> 12) & 63);
		if (rest === 2) text += ALPHABET.charAt((word >> 6) & 63);
	}
	return text;
}

/**
 * Strict canonical unpadded base64url: alphabet only, no padding, no impossible length, no
 * nonzero unused final bits. Decode then re-encode must reproduce the text exactly.
 */
export function decodeBase64Url(text: string): Uint8Array | undefined {
	if (text.length % 4 === 1) return undefined;
	const out = new Uint8Array(Math.floor((text.length * 3) / 4));
	let buffer = 0;
	let bits = 0;
	let written = 0;
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index);
		if (!isBase64UrlByte(code)) return undefined;
		buffer = ((buffer << 6) | (LOOKUP[code] ?? 0)) & 0xffffff;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[written++] = (buffer >> bits) & 0xff;
		}
	}
	return encodeBase64Url(out) === text ? out : undefined;
}

const UTF8 = new TextEncoder();
const DECODER = new TextDecoder();

export function utf8(text: string): Uint8Array {
	return UTF8.encode(text);
}

/** Decodes bytes already proven ASCII (or valid UTF-8 by P1). */
export function text(bytes: Uint8Array): string {
	return DECODER.decode(bytes);
}

export function sha256Hex(data: Uint8Array | string): string {
	const hash = createHash("sha256");
	if (typeof data === "string") hash.update(data, "utf8");
	else hash.update(data);
	return hash.digest("hex");
}

export function u32be(value: number): Uint8Array {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value);
	return out;
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
	let length = 0;
	for (const part of parts) length += part.length;
	const out = new Uint8Array(length);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
	return true;
}

export function hex(bytes: Uint8Array): string {
	let out = "";
	for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
	return out;
}
