import { createHash } from "node:crypto";
import { CASBIN_LIMITS, type CasbinSource, type Findings } from "./report.js";

const encoder = new TextEncoder();

/** Thrown when an analysis runs out of steps, and caught by `analyzeCasbin`. */
export class StepLimit extends Error {
	constructor() {
		super("The analysis is out of steps");
		this.name = "StepLimit";
	}
}

/** The steps one analysis may take. */
export class Steps {
	#left: number;

	constructor() {
		this.#left = CASBIN_LIMITS.steps;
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

/** Splits a text at LF or CRLF, reporting each line that is too long or has an unsafe character. */
export function readLines(text: string, source: CasbinSource, findings: Findings): string[] {
	const lines = text.split(/\r?\n/);
	for (const [index, line] of lines.entries()) {
		if (encoder.encode(line).length > CASBIN_LIMITS.lineBytes)
			findings.add("LINE_TOO_LONG", source, index + 1);
		if (SURROGATE.test(line)) findings.add("INVALID_UNICODE", source, index + 1);
		if (CONTROL.test(line)) findings.add("CONTROL_CHARACTER", source, index + 1);
		if (WHITESPACE.test(line)) findings.add("UNSUPPORTED_WHITESPACE", source, index + 1);
	}
	return lines;
}
