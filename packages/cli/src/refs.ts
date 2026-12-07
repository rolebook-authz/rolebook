import { parseRfc3339 } from "@rolebook/http";
import { usage } from "./args.js";

export interface Ref {
	readonly type: string;
	readonly id: string;
}

const PART = 128;

/** "project:q3-report" → { type: "project", id: "q3-report" }. The id may itself contain ":". */
export function parseRef(text: string, flag: string): Ref {
	const colon = text.indexOf(":");
	if (colon <= 0 || colon === text.length - 1) {
		throw usage(`--${flag} must be type:id, for example project:q3-report`);
	}
	const ref = { type: text.slice(0, colon), id: text.slice(colon + 1) };
	if (ref.type.length > PART || ref.id.length > PART) {
		throw usage(`--${flag}: type and id are at most ${PART} characters each`);
	}
	return ref;
}

export function formatRef(ref: Ref): string {
	return `${ref.type}:${ref.id}`;
}

/**
 * An expiry: an RFC 3339 timestamp (real calendar values, seconds required, as the Sharing API
 * accepts them), or a date (YYYY-MM-DD) meaning 00:00 UTC on that day.
 */
export function parseExpiry(text: string, flag: string): Date {
	const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
	const date = parseRfc3339(dateOnly ? `${text}T00:00:00Z` : text);
	if (date === undefined) {
		throw usage(
			`--${flag} must be a real date (2027-03-31) or an RFC 3339 time (2027-03-31T17:00:00Z)`,
		);
	}
	return date;
}
