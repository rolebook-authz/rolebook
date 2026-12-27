import { decodeBase64Url, isBase64UrlByte, text } from "./bytes.js";
import {
	BUNDLE_COMPACT_MAX,
	BUNDLE_PAYLOAD_MAX,
	BUNDLE_TYP,
	HEADER_MAX,
	KID,
	LEASE_COMPACT_MAX,
	LEASE_PAYLOAD_MAX,
	LEASE_TYP,
} from "./constants.js";
import { refuse } from "./failure.js";
import { closedObject, matches, parseJson } from "./json.js";
import type { OfflineFailure } from "./types.js";

export interface Frame {
	readonly compactMax: number;
	readonly payloadMax: number;
	readonly typ: string;
}

export const BUNDLE_FRAME: Frame = {
	compactMax: BUNDLE_COMPACT_MAX,
	payloadMax: BUNDLE_PAYLOAD_MAX,
	typ: BUNDLE_TYP,
};
export const LEASE_FRAME: Frame = {
	compactMax: LEASE_COMPACT_MAX,
	payloadMax: LEASE_PAYLOAD_MAX,
	typ: LEASE_TYP,
};

export interface Compact {
	readonly kid: string;
	/** The JWS signing input: the exact ASCII `protected64 "." payload64` bytes. */
	readonly signingInput: Uint8Array;
	/** The exact decoded payload bytes; never reserialized. */
	readonly payload: Uint8Array;
	readonly signature: Uint8Array;
}

const DOT = 0x2e;

/**
 * Strict JWS Compact framing over already copied bytes: exactly three canonical unpadded
 * base64url components and nothing else (no whitespace, no trailing newline), each decoded
 * size bound, a 64-byte signature, and the closed protected header
 * `{alg:"EdDSA",kid,typ,v:1}` parsed under P1. Any violation is `fail`.
 */
export function decodeCompact(bytes: Uint8Array, frame: Frame, fail: OfflineFailure): Compact {
	if (bytes.length > frame.compactMax) refuse(fail);
	let dotCount = 0;
	let secondDot = 0;
	for (let index = 0; index < bytes.length; index++) {
		const byte = bytes[index] ?? 0;
		if (byte === DOT) {
			dotCount++;
			// Stop at the third separator, so a flood of them costs neither memory nor a full scan.
			if (dotCount > 2) refuse(fail);
			if (dotCount === 2) secondDot = index;
		} else if (!isBase64UrlByte(byte)) refuse(fail);
	}
	if (dotCount !== 2) refuse(fail);
	const [header64 = "", payload64 = "", signature64 = ""] = text(bytes).split(".");
	const header = decodeBase64Url(header64);
	if (header === undefined || header.length === 0 || header.length > HEADER_MAX) refuse(fail);
	const payload = decodeBase64Url(payload64);
	if (payload === undefined || payload.length === 0 || payload.length > frame.payloadMax)
		refuse(fail);
	const signature = decodeBase64Url(signature64);
	if (signature?.length !== 64) refuse(fail);
	const fields = closedObject(parseJson(header, HEADER_MAX, fail), ["alg", "kid", "typ", "v"]);
	if (fields === undefined) refuse(fail);
	if (fields.alg !== "EdDSA" || fields.typ !== frame.typ || fields.v !== 1) refuse(fail);
	if (!matches(fields.kid, KID)) refuse(fail);
	return {
		kid: fields.kid,
		signingInput: bytes.slice(0, secondDot),
		payload,
		signature,
	};
}
