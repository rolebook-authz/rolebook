import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	type Stats,
} from "node:fs";
import { resolve } from "node:path";
import { CliError } from "./io.js";

/** The largest file the CLI reads as data: a suite, a matrix snapshot or a JSON policy. */
export const MAX_FILE_BYTES = 4_194_304;
/** The deepest container nesting the strict JSON reader accepts. */
export const MAX_JSON_DEPTH = 32;
/** Containers and values the strict JSON reader accepts in one document; keys do not count. */
export const MAX_JSON_NODES = 100_000;
const CHUNK_BYTES = 65_536;

/** What a failed read reports: the codes and the noun its messages use. */
export interface ReadLabels {
	/** The code for a path with nothing at it, or nothing a regular file. */
	readonly missing: string;
	/** The code for an unreadable, oversized or symbolic-link file. */
	readonly invalid: string;
	/** For example "suite file", as in "No suite file at …". */
	readonly noun: string;
}

/**
 * The flags a data file is opened with: `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, each optional flag
 * zero where the platform has none (Windows). The parameter exists for tests of that fallback.
 */
export function openFlags(
	platform: { readonly O_NOFOLLOW?: number; readonly O_NONBLOCK?: number } = constants,
): number {
	return constants.O_RDONLY | (platform.O_NOFOLLOW ?? 0) | (platform.O_NONBLOCK ?? 0);
}

/** True when two stats name the same file; a zero device or inode (some platforms) is not compared. */
export function sameFile(
	before: Pick<Stats, "dev" | "ino">,
	after: Pick<Stats, "dev" | "ino">,
): boolean {
	if (before.dev !== 0 && after.dev !== 0 && before.dev !== after.dev) return false;
	if (before.ino !== 0 && after.ino !== 0 && before.ino !== after.ino) return false;
	return true;
}

/** Refuses a path that cannot name a file: an empty one, one with a NUL, or one ending in a slash. */
export function assertFilePath(path: string, code: string): void {
	if (path.length === 0 || path.includes("\0") || path.endsWith("/") || path.endsWith("\\")) {
		throw new CliError(code, `${JSON.stringify(path)} is not a file path`);
	}
}

/**
 * Reads one regular file, at most 4 MiB, without following a symbolic link at its last component
 * and without blocking on a FIFO or device. The path is first checked with `lstat` and refused
 * unless it is a regular file, so a symbolic link is refused even where `O_NOFOLLOW` is zero or
 * missing. It is then opened `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, checked again through its open
 * descriptor as a regular file and as the same file `lstat` saw, and read in chunks of at most
 * 64 KiB that stop as soon as the cap is passed. A file that grows while it is read cannot exceed
 * the cap either.
 */
export function readBoundedFile(
	path: string,
	cwd: string,
	labels: ReadLabels,
	flags: number = openFlags(),
): Uint8Array {
	assertFilePath(path, labels.invalid);
	const absolute = resolve(cwd, path);
	let before: Stats;
	try {
		before = lstatSync(absolute);
	} catch (error) {
		throw openError(error, path, labels);
	}
	if (before.isSymbolicLink()) throw symlinkError(path, labels);
	if (!before.isFile()) throw new CliError(labels.missing, `${path} is not a file`);
	let fd: number;
	try {
		fd = openSync(absolute, flags);
	} catch (error) {
		throw openError(error, path, labels);
	}
	try {
		const info = fstatSync(fd);
		if (!info.isFile()) throw new CliError(labels.missing, `${path} is not a file`);
		if (!sameFile(before, info)) {
			throw new CliError(labels.invalid, `${path} changed while it was opened`);
		}
		if (info.size > MAX_FILE_BYTES) throw new CliError(labels.invalid, tooLarge(path));
		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const chunk = Buffer.alloc(CHUNK_BYTES);
			const read = readSync(fd, chunk, 0, CHUNK_BYTES, null);
			if (read === 0) break;
			total += read;
			if (total > MAX_FILE_BYTES) throw new CliError(labels.invalid, tooLarge(path));
			chunks.push(chunk.subarray(0, read));
		}
		return new Uint8Array(Buffer.concat(chunks, total));
	} catch (error) {
		if (error instanceof CliError) throw error;
		throw new CliError(labels.invalid, `Could not read ${path}`);
	} finally {
		closeSync(fd);
	}
}

function symlinkError(path: string, labels: ReadLabels): CliError {
	return new CliError(labels.invalid, `${path} is a symbolic link; give the file it points to`);
}

function openError(error: unknown, path: string, labels: ReadLabels): CliError {
	const code = (error as { code?: unknown }).code;
	if (code === "ELOOP" || code === "EMLINK") return symlinkError(path, labels);
	if (code === "ENOENT" || code === "ENOTDIR") {
		return new CliError(labels.missing, `No ${labels.noun} at ${path}`);
	}
	return new CliError(labels.invalid, `Could not open ${path}`);
}

function tooLarge(path: string): string {
	return `${path} is larger than 4 MiB`;
}

/** A document the strict reader accepted, with the raw token of the root `version`, if numeric. */
export interface StrictDocument {
	readonly root: Record<string, unknown>;
	readonly versionToken: string | undefined;
}

/** Why a document was refused; the caller adds which file it was. */
export class JsonRefusal extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "JsonRefusal";
	}
}

/** The refusal for a document whose root is not an object, for callers that report it apart. */
export const NOT_AN_OBJECT = "the document is not a JSON object";

function refuse(reason: string): never {
	throw new JsonRefusal(reason);
}

function isWhitespace(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function isHex(code: number): boolean {
	return isDigit(code) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

const MAX_SAFE_DIGITS = "9007199254740991";

/**
 * One JSON number token: standard syntax, a finite binary64 value, no nonzero value that underflows
 * to zero, and no integer, however spelled, outside the safe-integer range. `-0` is kept.
 */
export function numberToken(source: string, start: number, end: number): number {
	const raw = source.slice(start, end);
	let i = start;
	if (source.charCodeAt(i) === 0x2d) i += 1;
	const intStart = i;
	const first = source.charCodeAt(i);
	if (first === 0x30) {
		i += 1;
		if (isDigit(source.charCodeAt(i)) && i < end) refuse("a number has a leading zero");
	} else if (first >= 0x31 && first <= 0x39 && i < end) {
		while (i < end && isDigit(source.charCodeAt(i))) i += 1;
	} else refuse("a number is malformed");
	const intEnd = i;
	let fracStart = i;
	let fracEnd = i;
	if (i < end && source.charCodeAt(i) === 0x2e) {
		i += 1;
		fracStart = i;
		if (i >= end || !isDigit(source.charCodeAt(i))) refuse("a number has an empty fraction");
		while (i < end && isDigit(source.charCodeAt(i))) i += 1;
		fracEnd = i;
	}
	let expSign = 1;
	let expStart = i;
	let expEnd = i;
	if (i < end && (source.charCodeAt(i) === 0x65 || source.charCodeAt(i) === 0x45)) {
		i += 1;
		const sign = source.charCodeAt(i);
		if (i < end && (sign === 0x2b || sign === 0x2d)) {
			if (sign === 0x2d) expSign = -1;
			i += 1;
		}
		expStart = i;
		if (i >= end || !isDigit(source.charCodeAt(i))) refuse("a number has an empty exponent");
		while (i < end && isDigit(source.charCodeAt(i))) i += 1;
		expEnd = i;
	}
	if (i !== end) refuse("a number is malformed");
	const value = Number(raw);
	if (!Number.isFinite(value)) refuse("a number is not finite");
	const intLength = intEnd - intStart;
	const fracLength = fracEnd - fracStart;
	const digits = intLength + fracLength;
	const digitAt = (index: number): number =>
		index < intLength
			? source.charCodeAt(intStart + index)
			: source.charCodeAt(fracStart + index - intLength);
	let firstNonZero = -1;
	let lastNonZero = -1;
	for (let index = 0; index < digits; index += 1) {
		if (digitAt(index) !== 0x30) {
			if (firstNonZero === -1) firstNonZero = index;
			lastNonZero = index;
		}
	}
	if (firstNonZero === -1) return value;
	if (value === 0) refuse("a nonzero number underflows to zero");
	let exponent = 0;
	for (let p = expStart; p < expEnd && exponent <= 100_000_000; p += 1) {
		exponent = exponent * 10 + (source.charCodeAt(p) - 0x30);
	}
	const significant = lastNonZero - firstNonZero + 1;
	const effective =
		expSign * Math.min(exponent, 100_000_000) - fracLength + digits - 1 - lastNonZero;
	if (effective >= 0) {
		const integerDigits = significant + effective;
		if (integerDigits > 16) refuse("an integer is outside the safe range");
		if (integerDigits === 16) {
			for (let pos = 0; pos < 16; pos += 1) {
				const code = pos < significant ? digitAt(firstNonZero + pos) : 0x30;
				const max = MAX_SAFE_DIGITS.charCodeAt(pos);
				if (code > max) refuse("an integer is outside the safe range");
				if (code < max) break;
			}
		}
	}
	if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
		refuse("an integer is outside the safe range");
	}
	return value;
}

type Frame =
	| {
			readonly kind: "object";
			readonly target: Record<string, unknown>;
			readonly keys: Set<string>;
			readonly root: boolean;
			/** True until the first member: a closing brace or a key may follow, not a comma. */
			open: boolean;
			key: string | undefined;
	  }
	| { readonly kind: "array"; readonly target: unknown[]; open: boolean };

/**
 * Parses one UTF-8 JSON document whose root is an object, in a single pass and fail-closed: no
 * byte-order mark, no malformed UTF-8 or unpaired surrogate, no repeated key (compared after escapes
 * are decoded), at most 32 levels of nesting and 100,000 containers and values. Every property is
 * installed as an own data property, so a `__proto__` key is only data.
 */
export function parseStrictDocument(bytes: Uint8Array): StrictDocument {
	if (bytes.byteLength === 0) refuse("the file is empty");
	if (bytes.byteLength > MAX_FILE_BYTES) refuse("the file is larger than 4 MiB");
	if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
		refuse("the file starts with a byte-order mark");
	}
	let source = "";
	try {
		source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		refuse("the file is not valid UTF-8");
	}
	const length = source.length;
	let pos = 0;
	let nodes = 0;
	let versionToken: string | undefined;

	const skip = (): void => {
		while (pos < length && isWhitespace(source.charCodeAt(pos))) pos += 1;
	};
	const node = (): void => {
		nodes += 1;
		if (nodes > MAX_JSON_NODES) refuse("the document has more than 100,000 values");
	};
	const unit = (at: number): number => {
		if (at + 4 > length) refuse("a \\u escape is incomplete");
		for (let k = 0; k < 4; k += 1) {
			if (!isHex(source.charCodeAt(at + k))) refuse("a \\u escape is malformed");
		}
		return Number.parseInt(source.slice(at, at + 4), 16);
	};
	const string = (): string => {
		if (source.charCodeAt(pos) !== 0x22) refuse("a key is not a string");
		pos += 1;
		let out = "";
		let from = pos;
		while (pos < length) {
			const ch = source.charCodeAt(pos);
			if (ch === 0x22) {
				out += source.slice(from, pos);
				pos += 1;
				return out;
			}
			if (ch < 0x20) refuse("a string has a raw control character");
			// Fatal UTF-8 decoding never yields an unpaired surrogate; only an escape can spell one.
			if (ch !== 0x5c) {
				pos += 1;
				continue;
			}
			out += source.slice(from, pos);
			const escape = source.charCodeAt(pos + 1);
			pos += 2;
			const simple = SIMPLE_ESCAPES.get(escape);
			if (simple !== undefined) out += simple;
			else if (escape === 0x75) {
				const high = unit(pos);
				pos += 4;
				if (high >= 0xdc00 && high <= 0xdfff) refuse("a string has an unpaired surrogate");
				if (high >= 0xd800 && high <= 0xdbff) {
					if (source.charCodeAt(pos) !== 0x5c || source.charCodeAt(pos + 1) !== 0x75) {
						refuse("a string has an unpaired surrogate");
					}
					const low = unit(pos + 2);
					if (low < 0xdc00 || low > 0xdfff) refuse("a string has an unpaired surrogate");
					pos += 6;
					out += String.fromCharCode(high, low);
				} else out += String.fromCharCode(high);
			} else refuse("a string has an invalid escape");
			from = pos;
		}
		return refuse("a string is not terminated");
	};
	const attach = (frame: Frame, value: unknown, token?: string): void => {
		if (frame.kind === "array") {
			frame.target.push(value);
			return;
		}
		const key = frame.key as string;
		if (frame.root && key === "version") versionToken = token;
		Object.defineProperty(frame.target, key, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
		frame.key = undefined;
	};

	skip();
	if (source.charCodeAt(pos) !== 0x7b) refuse(NOT_AN_OBJECT);
	node();
	pos += 1;
	const root: Record<string, unknown> = {};
	const stack: Frame[] = [
		{ kind: "object", target: root, keys: new Set(), root: true, open: true, key: undefined },
	];
	while (stack.length > 0) {
		const top = stack[stack.length - 1] as Frame;
		skip();
		if (pos >= length) refuse("the document ends early");
		const close = top.kind === "object" ? 0x7d : 0x5d;
		if (source.charCodeAt(pos) === close) {
			pos += 1;
			stack.pop();
			continue;
		}
		if (!top.open) {
			if (source.charCodeAt(pos) !== 0x2c) refuse("expected a comma or a closing bracket");
			pos += 1;
			skip();
		}
		top.open = false;
		if (top.kind === "object") {
			const key = string();
			if (top.keys.has(key)) refuse("an object repeats a key");
			top.keys.add(key);
			skip();
			if (source.charCodeAt(pos) !== 0x3a) refuse("expected a colon after a key");
			pos += 1;
			top.key = key;
			skip();
		}
		const ch = source.charCodeAt(pos);
		node();
		if (ch === 0x7b) {
			if (stack.length + 1 > MAX_JSON_DEPTH) refuse("the document nests more than 32 levels");
			pos += 1;
			const target: Record<string, unknown> = {};
			attach(top, target);
			stack.push({
				kind: "object",
				target,
				keys: new Set(),
				root: false,
				open: true,
				key: undefined,
			});
		} else if (ch === 0x5b) {
			if (stack.length + 1 > MAX_JSON_DEPTH) refuse("the document nests more than 32 levels");
			pos += 1;
			const target: unknown[] = [];
			attach(top, target);
			stack.push({ kind: "array", target, open: true });
		} else if (ch === 0x22) attach(top, string());
		else if (ch === 0x2d || isDigit(ch)) {
			const start = pos;
			pos += 1;
			while (pos < length && NUMBER_CHARS.has(source.charCodeAt(pos))) pos += 1;
			attach(top, numberToken(source, start, pos), source.slice(start, pos));
		} else {
			const literal = LITERALS.find(([text]) => source.startsWith(text, pos));
			if (literal === undefined) refuse("the document has an unexpected token");
			pos += literal[0].length;
			attach(top, literal[1]);
		}
	}
	skip();
	if (pos !== length) refuse("the document has content after its closing brace");
	return { root, versionToken };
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

const NUMBER_CHARS: ReadonlySet<number> = new Set([
	0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x2e, 0x65, 0x45, 0x2b, 0x2d,
]);

const LITERALS: readonly (readonly [string, unknown])[] = [
	["true", true],
	["false", false],
	["null", null],
];
