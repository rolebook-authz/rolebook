/**
 * ROLEBOOK-72 strict decoder for the internal, unpublished `rolebook/decision-contract/v1` input
 * profile. Test-only: it is not exported by any package entry point, not built into `dist`, and not
 * published. It holds no authorization logic. It admits or refuses bytes under the contract-owned
 * (W) rules, and builds the values `JSON.parse` without a reviver would build, for Core to decide.
 *
 * This file must stay self-contained (no imports): the mutation harness copies it into an isolated
 * directory and edits the copy.
 */

export const DECISION_CONTRACT_ID = "rolebook/decision-contract/v1";
/** W1: an internal input-profile restriction, not a Core limit or a service promise. */
export const MAX_WIRE_BYTES = 1_048_576;
/** W4: the root object/array is level 1, each nested object/array adds one, scalars add none. */
export const MAX_WIRE_DEPTH = 128;

/** W6: the global class order. A refused document reports the first class it violates. */
export const WIRE_REJECTION_CLASSES = [
	"too_large",
	"encoding",
	"syntax",
	"too_deep",
	"duplicate_key",
	"envelope",
] as const;
export type WireRejectionClass = (typeof WIRE_REJECTION_CLASSES)[number];
export type DocumentRejectionClass = Exclude<WireRejectionClass, "envelope">;

/** Host-inherited scalar behaviours seen while decoding an admitted document (for tag accounting). */
export interface ScalarObservations {
	/** A finite number token whose value is an integer outside +/-(2^53 - 1). */
	unsafeInteger: boolean;
	/** A number token that converted to an infinity. */
	overflow: boolean;
	/** Lexical underflow to zero: a number token with a nonzero digit that converted to (+/-)0. */
	underflow: boolean;
	/** A number token that converted to a nonzero subnormal binary64 value (magnitude < 2^-1022). */
	subnormal: boolean;
	/** A number token that converted to negative zero. */
	negativeZero: boolean;
	/** A string or member name containing an unpaired UTF-16 surrogate code unit. */
	loneSurrogate: boolean;
}

export type JsonDocumentResult =
	| {
			readonly ok: true;
			readonly value: unknown;
			readonly depth: number;
			readonly scalars: ScalarObservations;
	  }
	| { readonly ok: false; readonly rejection: DocumentRejectionClass };

export type JsonObject = Record<string, unknown>;

export type ContractEnvelope =
	| {
			readonly kind: "check";
			readonly policy: JsonObject;
			readonly binding: JsonObject;
			readonly resource: JsonObject;
			readonly request: JsonObject;
	  }
	| { readonly kind: "policy"; readonly policy: JsonObject };

export type ContractDecodeResult =
	| {
			readonly ok: true;
			readonly envelope: ContractEnvelope;
			readonly depth: number;
			readonly scalars: ScalarObservations;
	  }
	| { readonly ok: false; readonly rejection: WireRejectionClass };

export const CHECK_ENVELOPE_MEMBERS = [
	"contract",
	"policy",
	"binding",
	"resource",
	"request",
] as const;
export const POLICY_ENVELOPE_MEMBERS = ["contract", "policy"] as const;

const OBJECT = 1;
const ARRAY = 2;
const MODE_VALUE = 0;
const MODE_ARRAY_FIRST = 1;
const MODE_OBJECT_FIRST = 2;
const MODE_KEY = 3;
const MODE_AFTER = 4;

/** The smallest positive normal binary64 value, 2^-1022. */
const MIN_NORMAL = 2 ** -1022;
const TOO_LARGE = { ok: false, rejection: "too_large" } as const;
const ENCODING = { ok: false, rejection: "encoding" } as const;
const SYNTAX = { ok: false, rejection: "syntax" } as const;

interface BuildFrame {
	readonly container: JsonObject | unknown[];
	readonly keys: Set<string> | undefined;
	key: string;
}

function isJsonWhitespace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function hexValue(code: number): number {
	if (code >= 0x30 && code <= 0x39) return code - 0x30;
	if (code >= 0x41 && code <= 0x46) return code - 0x37;
	if (code >= 0x61 && code <= 0x66) return code - 0x57;
	return -1;
}

/**
 * W1-W5: refuse oversized input, then invalid UTF-8 or a leading BOM, then scan the whole text once.
 * The scan reports syntax before depth and duplicates, even when those occur earlier in the input.
 */
export function decodeJsonDocument(bytes: Uint8Array): JsonDocumentResult {
	if (bytes.byteLength > MAX_WIRE_BYTES) return TOO_LARGE;
	if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
		return ENCODING;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return ENCODING;
	}
	return scanJsonText(text);
}

/**
 * W7: one forward pass with an explicit stack and no recursion. Working memory is bounded by the
 * admitted input: one byte of container kind per open container, at most `MAX_WIRE_DEPTH` build
 * frames, and the values being built. Building stops at the first depth or duplicate violation; the
 * pass continues only to establish syntax (and depth, after a duplicate).
 */
export function scanJsonText(text: string): JsonDocumentResult {
	const length = text.length;
	const kinds = new Uint8Array(length + 1);
	const frames: BuildFrame[] = [];
	const scalars: ScalarObservations = {
		unsafeInteger: false,
		overflow: false,
		underflow: false,
		subnormal: false,
		negativeZero: false,
		loneSurrogate: false,
	};
	let open = 0;
	let maxDepth = 0;
	let tooDeep = false;
	let duplicate = false;
	let root: unknown;
	let pos = 0;
	let mode = MODE_VALUE;

	const attach = (value: unknown): void => {
		const top = frames[frames.length - 1];
		if (top === undefined) {
			root = value;
		} else if (top.keys === undefined) {
			(top.container as unknown[]).push(value);
		} else {
			Object.defineProperty(top.container, top.key, {
				value,
				writable: true,
				enumerable: true,
				configurable: true,
			});
		}
	};

	const readString = (): string | undefined => {
		pos += 1;
		let out = "";
		let chunk = pos;
		let surrogateEscape = false;
		while (pos < length) {
			const code = text.charCodeAt(pos);
			if (code === 0x22) {
				out += text.slice(chunk, pos);
				pos += 1;
				if (surrogateEscape && !out.isWellFormed()) scalars.loneSurrogate = true;
				return out;
			}
			if (code < 0x20) return undefined;
			if (code !== 0x5c) {
				pos += 1;
				continue;
			}
			out += text.slice(chunk, pos);
			const escaped = text.charCodeAt(pos + 1);
			pos += 2;
			if (escaped === 0x75) {
				let unit = 0;
				for (let index = 0; index < 4; index += 1) {
					const digit = hexValue(text.charCodeAt(pos + index));
					if (digit < 0) return undefined;
					unit = unit * 16 + digit;
				}
				pos += 4;
				if (unit >= 0xd800 && unit <= 0xdfff) surrogateEscape = true;
				out += String.fromCharCode(unit);
			} else {
				const simple = SIMPLE_ESCAPES.get(escaped);
				if (simple === undefined) return undefined;
				out += simple;
			}
			chunk = pos;
		}
		return undefined;
	};

	const readNumber = (): number | undefined => {
		const start = pos;
		if (text.charCodeAt(pos) === 0x2d) pos += 1;
		const intStart = pos;
		if (text.charCodeAt(pos) === 0x30) {
			pos += 1;
		} else if (isDigit(text.charCodeAt(pos))) {
			while (isDigit(text.charCodeAt(pos))) pos += 1;
		} else {
			return undefined;
		}
		const intEnd = pos;
		let fraction = "";
		if (text.charCodeAt(pos) === 0x2e) {
			pos += 1;
			const fractionStart = pos;
			while (isDigit(text.charCodeAt(pos))) pos += 1;
			if (pos === fractionStart) return undefined;
			fraction = text.slice(fractionStart, pos);
		}
		if (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45) {
			pos += 1;
			if (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d) pos += 1;
			const exponentStart = pos;
			while (isDigit(text.charCodeAt(pos))) pos += 1;
			if (pos === exponentStart) return undefined;
		}
		const value = Number(text.slice(start, pos));
		if (!Number.isFinite(value)) scalars.overflow = true;
		if (Number.isInteger(value) && !Number.isSafeInteger(value)) scalars.unsafeInteger = true;
		if (Object.is(value, -0)) scalars.negativeZero = true;
		if (value === 0 && /[1-9]/.test(text.slice(intStart, intEnd) + fraction))
			scalars.underflow = true;
		if (value !== 0 && Math.abs(value) < MIN_NORMAL) scalars.subnormal = true;
		return value;
	};

	const close = (): void => {
		open -= 1;
		if (!tooDeep && !duplicate) frames.pop();
		mode = MODE_AFTER;
	};

	for (;;) {
		while (pos < length && isJsonWhitespace(text.charCodeAt(pos))) pos += 1;
		if (mode === MODE_AFTER) {
			if (open === 0) {
				if (pos === length) break;
				return SYNTAX;
			}
			const code = text.charCodeAt(pos);
			const kind = kinds[open];
			if (code === 0x2c) {
				pos += 1;
				mode = kind === OBJECT ? MODE_KEY : MODE_VALUE;
			} else if ((code === 0x7d && kind === OBJECT) || (code === 0x5d && kind === ARRAY)) {
				pos += 1;
				close();
			} else {
				return SYNTAX;
			}
			continue;
		}
		if (pos >= length) return SYNTAX;
		const code = text.charCodeAt(pos);
		if (
			(mode === MODE_OBJECT_FIRST && code === 0x7d) ||
			(mode === MODE_ARRAY_FIRST && code === 0x5d)
		) {
			pos += 1;
			close();
			continue;
		}
		if (mode === MODE_OBJECT_FIRST || mode === MODE_KEY) {
			if (code !== 0x22) return SYNTAX;
			const key = readString();
			if (key === undefined) return SYNTAX;
			while (pos < length && isJsonWhitespace(text.charCodeAt(pos))) pos += 1;
			if (text.charCodeAt(pos) !== 0x3a) return SYNTAX;
			pos += 1;
			const frame = frames[frames.length - 1];
			if (!tooDeep && !duplicate && frame?.keys !== undefined) {
				if (frame.keys.has(key)) duplicate = true;
				frame.keys.add(key);
				frame.key = key;
			}
			mode = MODE_VALUE;
			continue;
		}
		if (code === 0x7b || code === 0x5b) {
			open += 1;
			kinds[open] = code === 0x7b ? OBJECT : ARRAY;
			if (open > maxDepth) maxDepth = open;
			if (open > MAX_WIRE_DEPTH) tooDeep = true;
			if (!tooDeep && !duplicate) {
				const container: JsonObject | unknown[] = code === 0x7b ? {} : [];
				attach(container);
				frames.push({ container, keys: code === 0x7b ? new Set() : undefined, key: "" });
			}
			pos += 1;
			mode = code === 0x7b ? MODE_OBJECT_FIRST : MODE_ARRAY_FIRST;
			continue;
		}
		let value: unknown;
		if (code === 0x22) {
			value = readString();
		} else if (code === 0x2d || isDigit(code)) {
			value = readNumber();
		} else {
			value = readLiteral(text, pos);
			if (value !== undefined) pos += value === false ? 5 : 4;
		}
		if (value === undefined) return SYNTAX;
		if (!tooDeep && !duplicate) attach(value);
		mode = MODE_AFTER;
	}
	const rejection = tooDeep ? "too_deep" : duplicate ? "duplicate_key" : undefined;
	if (rejection !== undefined) return { ok: false, rejection };
	return { ok: true, value: root, depth: maxDepth, scalars };
}

const SIMPLE_ESCAPES: ReadonlyMap<number, string> = new Map([
	[0x22, '"'],
	[0x5c, "\\"],
	[0x2f, "/"],
	[0x62, "\b"],
	[0x66, "\f"],
	[0x6e, "\n"],
	[0x72, "\r"],
	[0x74, "\t"],
]);

function readLiteral(text: string, pos: number): boolean | null | undefined {
	if (text.startsWith("true", pos)) return true;
	if (text.startsWith("false", pos)) return false;
	if (text.startsWith("null", pos)) return null;
	return undefined;
}

export function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * W8-W11: the two closed envelopes. Inner members must be JSON objects and `request` must not carry
 * `resource`; Core validates everything inside them.
 */
export function readContractEnvelope(root: unknown): ContractEnvelope | undefined {
	if (!isJsonObject(root)) return undefined;
	const keys = Object.keys(root);
	const members: readonly string[] | undefined =
		keys.length === 2
			? POLICY_ENVELOPE_MEMBERS
			: keys.length === 5
				? CHECK_ENVELOPE_MEMBERS
				: undefined;
	if (members === undefined || !keys.every((key) => members.includes(key))) return undefined;
	if (root.contract !== DECISION_CONTRACT_ID) return undefined;
	if (!members.every((member) => member === "contract" || isJsonObject(root[member])))
		return undefined;
	const policy = root.policy as JsonObject;
	if (keys.length === 2) return { kind: "policy", policy };
	const request = root.request as JsonObject;
	if (Object.hasOwn(request, "resource")) return undefined;
	return {
		kind: "check",
		policy,
		binding: root.binding as JsonObject,
		resource: root.resource as JsonObject,
		request,
	};
}

export function decodeContractBytes(bytes: Uint8Array): ContractDecodeResult {
	const document = decodeJsonDocument(bytes);
	if (!document.ok) return document;
	const envelope = readContractEnvelope(document.value);
	if (envelope === undefined) return { ok: false, rejection: "envelope" };
	return { ok: true, envelope, depth: document.depth, scalars: document.scalars };
}
