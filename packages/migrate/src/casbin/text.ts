import { createHash } from "node:crypto";
import { CASBIN_LIMITS, type CasbinSource, type Findings } from "./report.js";

const encoder = new TextEncoder();

/** Thrown when an analysis or a plan runs out of steps, and caught by the function that began it. */
export class StepLimit extends Error {
	constructor() {
		super("The analysis is out of steps");
		this.name = "StepLimit";
	}
}

/** The steps one analysis or plan may take. */
export class Steps {
	#left: number;

	constructor(limit: number = CASBIN_LIMITS.steps) {
		this.#left = limit;
	}

	spend(): void {
		if (this.#left === 0) throw new StepLimit();
		this.#left -= 1;
	}
}

/**
 * The digest of a text, and whether the text is larger than `limit` UTF-8 bytes. The digest covers
 * the whole text, or for a larger one only the whole characters within its first `limit` bytes, so
 * a caller that stopped reading just past the limit gets the same digest as one that read it all.
 */
export function measure(text: string, limit: number): { digest: string; tooLarge: boolean } {
	// A UTF-16 unit takes at least one byte, so nothing past this slice can be within the limit.
	const bytes = encoder.encode(text.length > limit ? text.slice(0, limit + 1) : text);
	const tooLarge = bytes.length > limit;
	let end = tooLarge ? limit : bytes.length;
	if (tooLarge) while (((bytes[end] as number) & 0xc0) === 0x80) end -= 1;
	const digest = createHash("sha256").update(bytes.subarray(0, end)).digest("hex");
	return { digest: `sha256:${digest}`, tooLarge };
}

const SURROGATE = /\p{Cs}/u;
const CONTROL = /[^\P{Cc}\t]/u;
/** Every space, line or paragraph separator except the ASCII space, and the byte-order mark. */
const WHITESPACE = /[^\P{Z} ]|\ufeff/u;

/** Whether a line has more UTF-8 bytes than the bound. Only a line that could is encoded. */
function isTooLong(line: string): boolean {
	// Each UTF-16 code unit encodes to at most three UTF-8 bytes.
	if (line.length * 3 <= CASBIN_LIMITS.lineBytes) return false;
	return encoder.encode(line).length > CASBIN_LIMITS.lineBytes;
}

/**
 * Splits a text at LF or CRLF, reporting each line that is too long or has an unsafe character.
 * Each line takes its step before it is read, so a text with too many lines is never split whole.
 */
export function readLines(
	text: string,
	source: CasbinSource,
	steps: Steps,
	findings: Findings,
): string[] {
	const lines: string[] = [];
	let start = 0;
	while (start <= text.length) {
		steps.spend();
		const feed = text.indexOf("\n", start);
		const end = feed === -1 ? text.length : feed;
		const line = text.slice(start, feed > start && text[feed - 1] === "\r" ? feed - 1 : end);
		start = end + 1;
		lines.push(line);
		if (isTooLong(line)) findings.add("LINE_TOO_LONG", source, lines.length);
		if (SURROGATE.test(line)) findings.add("INVALID_UNICODE", source, lines.length);
		if (CONTROL.test(line)) findings.add("CONTROL_CHARACTER", source, lines.length);
		if (WHITESPACE.test(line)) findings.add("UNSUPPORTED_WHITESPACE", source, lines.length);
	}
	return lines;
}
