import { convertNumber, scanNumber } from "./number.js";
import type { P1ErrorCode, P1Limits, P1Value } from "./types.js";

export type ParseOutcome =
	| { readonly ok: true; readonly value: P1Value }
	| { readonly ok: false; readonly code: P1ErrorCode };

type P1Object = { [key: string]: P1Value };

interface Frame {
	/** Set for an array frame. */
	readonly array: P1Value[] | undefined;
	/** Set for an object frame; a null-prototype object of own data properties. */
	readonly object: P1Object | undefined;
	/** Entries or members admitted so far. */
	count: number;
	/** The member name awaiting its value, in an object frame. */
	key: string;
}

const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const SPACE = 0x20;
const QUOTE = 0x22;
const COMMA = 0x2c;
const MINUS = 0x2d;
const SLASH = 0x2f;
const ZERO = 0x30;
const NINE = 0x39;
const COLON = 0x3a;
const OPEN_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const CLOSE_BRACKET = 0x5d;
const LOWER_B = 0x62;
const LOWER_F = 0x66;
const LOWER_N = 0x6e;
const LOWER_R = 0x72;
const LOWER_T = 0x74;
const LOWER_U = 0x75;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;

const TRUE_BYTES = [0x74, 0x72, 0x75, 0x65] as const;
const FALSE_BYTES = [0x66, 0x61, 0x6c, 0x73, 0x65] as const;
const NULL_BYTES = [0x6e, 0x75, 0x6c, 0x6c] as const;

/** Parser modes: what the next non-whitespace byte may be. */
const EXPECT_VALUE = 0;
const ARRAY_FIRST = 1;
const OBJECT_FIRST = 2;
const OBJECT_KEY = 3;
const AFTER_VALUE = 4;

/** Decoded code units are flushed into the result string in chunks of this size. */
const FLUSH_UNITS = 8192;

const FAILED: unique symbol = Symbol("failed");

const createObject = Object.create as (prototype: null) => P1Object;
const defineProperty = Reflect.defineProperty;
const hasOwn = Object.hasOwn;
const fromCharCode = String.fromCharCode;

function hexValue(byte: number | undefined): number {
	if (byte === undefined) return -1;
	if (byte >= ZERO && byte <= NINE) return byte - ZERO;
	const lower = byte | 0x20;
	if (lower >= 0x61 && lower <= LOWER_F) return lower - 0x57;
	return -1;
}

/** The value of four hexadecimal digits at `index`, or -1. */
function hex4(bytes: Uint8Array, index: number): number {
	let value = 0;
	for (let offset = 0; offset < 4; offset++) {
		const digit = hexValue(bytes[index + offset]);
		if (digit < 0) return -1;
		value = value * 16 + digit;
	}
	return value;
}

function simpleEscape(byte: number | undefined): number {
	switch (byte) {
		case QUOTE:
			return QUOTE;
		case BACKSLASH:
			return BACKSLASH;
		case SLASH:
			return SLASH;
		case LOWER_B:
			return 0x08;
		case LOWER_F:
			return 0x0c;
		case LOWER_N:
			return LINE_FEED;
		case LOWER_R:
			return CARRIAGE_RETURN;
		case LOWER_T:
			return TAB;
		default:
			return -1;
	}
}

function isValueStart(byte: number): boolean {
	return (
		byte === OPEN_BRACE ||
		byte === OPEN_BRACKET ||
		byte === QUOTE ||
		byte === MINUS ||
		(byte >= ZERO && byte <= NINE) ||
		byte === LOWER_T ||
		byte === LOWER_F ||
		byte === LOWER_N
	);
}

/**
 * Parses a UTF-8-validated copy of the input as one JSON text under P1. Iterative: nesting is an
 * explicit stack bounded by `maxDepth`, so deep input cannot exhaust the call stack. The first
 * error in document order wins; see the README for the order of checks at each position.
 */
export function parseDocument(bytes: Uint8Array, limits: P1Limits): ParseOutcome {
	return new Parser(bytes, limits).run();
}

class Parser {
	private readonly bytes: Uint8Array;
	private readonly limits: P1Limits;
	private readonly stack: Frame[] = [];
	private position = 0;
	private values = 0;
	private root: P1Value = null;
	private error: P1ErrorCode = "invalid_json";

	constructor(bytes: Uint8Array, limits: P1Limits) {
		this.bytes = bytes;
		this.limits = limits;
	}

	run(): ParseOutcome {
		const bytes = this.bytes;
		const limits = this.limits;
		const stack = this.stack;
		let mode = EXPECT_VALUE;
		for (;;) {
			this.skipWhitespace();
			const byte = bytes[this.position];
			const top = stack[stack.length - 1];

			if (mode === AFTER_VALUE) {
				if (top === undefined)
					return byte === undefined ? { ok: true, value: this.root } : this.fail("invalid_json");
				if (byte === COMMA) {
					this.position += 1;
					mode = top.array === undefined ? OBJECT_KEY : EXPECT_VALUE;
				} else if (byte === (top.array === undefined ? CLOSE_BRACE : CLOSE_BRACKET)) {
					this.close();
				} else return this.fail("invalid_json");
				continue;
			}

			if (mode === OBJECT_FIRST || mode === OBJECT_KEY) {
				const frame = top as Frame;
				if (mode === OBJECT_FIRST && byte === CLOSE_BRACE) {
					this.close();
					mode = AFTER_VALUE;
					continue;
				}
				if (byte !== QUOTE) return this.fail("invalid_json");
				const key = this.parseString();
				if (key === FAILED) return this.fail(this.error);
				if (hasOwn(frame.object as P1Object, key)) return this.fail("duplicate_key");
				if (frame.count >= limits.maxObjectMembers) return this.fail("member_limit");
				frame.count += 1;
				frame.key = key;
				this.skipWhitespace();
				if (bytes[this.position] !== COLON) return this.fail("invalid_json");
				this.position += 1;
				mode = EXPECT_VALUE;
				continue;
			}

			// EXPECT_VALUE or ARRAY_FIRST.
			if (mode === ARRAY_FIRST && byte === CLOSE_BRACKET) {
				this.close();
				mode = AFTER_VALUE;
				continue;
			}
			if (byte === undefined || !isValueStart(byte)) return this.fail("invalid_json");
			if (top !== undefined && top.array !== undefined) {
				if (top.count >= limits.maxArrayEntries) return this.fail("array_limit");
				top.count += 1;
			}
			if (this.values >= limits.maxValues) return this.fail("value_limit");
			this.values += 1;
			if (byte === OPEN_BRACE || byte === OPEN_BRACKET) {
				if (stack.length >= limits.maxDepth) return this.fail("depth_limit");
				this.position += 1;
				if (byte === OPEN_BRACE) {
					stack.push({ array: undefined, object: createObject(null), count: 0, key: "" });
					mode = OBJECT_FIRST;
				} else {
					stack.push({ array: [], object: undefined, count: 0, key: "" });
					mode = ARRAY_FIRST;
				}
				continue;
			}
			const scalar = this.parseScalar(byte);
			if (scalar === FAILED) return this.fail(this.error);
			this.attach(scalar);
			mode = AFTER_VALUE;
		}
	}

	private fail(code: P1ErrorCode): ParseOutcome {
		return { ok: false, code };
	}

	private skipWhitespace(): void {
		const bytes = this.bytes;
		for (;;) {
			const byte = bytes[this.position];
			if (byte !== SPACE && byte !== TAB && byte !== LINE_FEED && byte !== CARRIAGE_RETURN) return;
			this.position += 1;
		}
	}

	/** Pops the current container, which the byte at the cursor closes, and attaches it. */
	private close(): void {
		this.position += 1;
		const frame = this.stack.pop() as Frame;
		this.attach(frame.array ?? (frame.object as P1Object));
	}

	private attach(value: P1Value): void {
		const top = this.stack[this.stack.length - 1];
		if (top === undefined) this.root = value;
		else if (top.array !== undefined) top.array.push(value);
		else
			defineProperty(top.object as P1Object, top.key, {
				value,
				writable: true,
				enumerable: true,
				configurable: true,
			});
	}

	private literal(expected: readonly number[], value: P1Value): P1Value | typeof FAILED {
		const bytes = this.bytes;
		for (let offset = 0; offset < expected.length; offset++)
			if (bytes[this.position + offset] !== expected[offset]) {
				this.error = "invalid_json";
				return FAILED;
			}
		this.position += expected.length;
		return value;
	}

	private parseScalar(byte: number): P1Value | typeof FAILED {
		if (byte === QUOTE) return this.parseString();
		if (byte === LOWER_T) return this.literal(TRUE_BYTES, true);
		if (byte === LOWER_F) return this.literal(FALSE_BYTES, false);
		if (byte === LOWER_N) return this.literal(NULL_BYTES, null);
		const token = scanNumber(this.bytes, this.position);
		if (token === undefined) {
			this.error = "invalid_json";
			return FAILED;
		}
		const outcome = convertNumber(this.bytes, token);
		if (typeof outcome === "string") {
			this.error = outcome;
			return FAILED;
		}
		this.position = token.end;
		return outcome;
	}

	/**
	 * Decodes the string whose opening quote is at the cursor. Counts decoded UTF-8 bytes against
	 * maxStringBytes as it goes. Rejects unescaped control characters, unknown escapes and malformed
	 * hexadecimal as invalid_json, and unpaired surrogate escapes as invalid_unicode.
	 */
	private parseString(): string | typeof FAILED {
		const bytes = this.bytes;
		const maximum = this.limits.maxStringBytes;
		const units: number[] = [];
		let text = "";
		let size = 0;
		let index = this.position + 1;
		for (;;) {
			const byte = bytes[index];
			if (byte === QUOTE) break;
			if (byte === undefined || byte < SPACE) {
				this.error = "invalid_json";
				return FAILED;
			}
			if (byte === BACKSLASH) {
				const escape = bytes[index + 1];
				if (escape === LOWER_U) {
					const unit = hex4(bytes, index + 2);
					if (unit < 0) {
						this.error = "invalid_json";
						return FAILED;
					}
					if (unit >= 0xd800 && unit <= 0xdbff) {
						if (bytes[index + 6] !== BACKSLASH || bytes[index + 7] !== LOWER_U) {
							this.error = "invalid_unicode";
							return FAILED;
						}
						const low = hex4(bytes, index + 8);
						if (low < 0) {
							this.error = "invalid_json";
							return FAILED;
						}
						if (low < 0xdc00 || low > 0xdfff) {
							this.error = "invalid_unicode";
							return FAILED;
						}
						units.push(unit, low);
						size += 4;
						index += 12;
					} else if (unit >= 0xdc00 && unit <= 0xdfff) {
						this.error = "invalid_unicode";
						return FAILED;
					} else {
						units.push(unit);
						size += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
						index += 6;
					}
				} else {
					const unit = simpleEscape(escape);
					if (unit < 0) {
						this.error = "invalid_json";
						return FAILED;
					}
					units.push(unit);
					size += 1;
					index += 2;
				}
			} else if (byte < 0x80) {
				units.push(byte);
				size += 1;
				index += 1;
			} else if (byte < 0xe0) {
				units.push(((byte & 0x1f) << 6) | ((bytes[index + 1] as number) & 0x3f));
				size += 2;
				index += 2;
			} else if (byte < 0xf0) {
				units.push(
					((byte & 0x0f) << 12) |
						(((bytes[index + 1] as number) & 0x3f) << 6) |
						((bytes[index + 2] as number) & 0x3f),
				);
				size += 3;
				index += 3;
			} else {
				const scalar =
					((byte & 0x07) << 18) |
					(((bytes[index + 1] as number) & 0x3f) << 12) |
					(((bytes[index + 2] as number) & 0x3f) << 6) |
					((bytes[index + 3] as number) & 0x3f);
				const offset = scalar - 0x10000;
				units.push(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff));
				size += 4;
				index += 4;
			}
			if (size > maximum) {
				this.error = "string_limit";
				return FAILED;
			}
			if (units.length >= FLUSH_UNITS) {
				text += fromCharCode(...units);
				units.length = 0;
			}
		}
		this.position = index + 1;
		return text + fromCharCode(...units);
	}
}
