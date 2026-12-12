/**
 * The fixture application behind the packaged broken examples: the candidate side only.
 *
 * Each example in this directory is a small hand-written list endpoint over its own literal
 * tables, shipped twice: a correct control and a copy with one seeded fault. Both are built with
 * the keyset pagination below, the way an application pages a SQL query: rows in business order
 * (a sort text, then the key, both in code-point order, which is UTF-8 byte order), a cursor that
 * holds the last returned (sort, key) tuple, and one row of lookahead to tell `more` from `end`.
 *
 * Nothing here reads a Rolebook policy or calls Rolebook Core. The decisions are made by the
 * hand-written predicates in each example, as an application's SQL would make them. The reference
 * side (an oracle) is written separately, from its own literals; see the query testkit guide.
 */
import type { QueryCandidate, QueryFinding, QueryPage } from "@rolebook/query-testkit";

/** One listed row: the business sort text and the resource key. */
export interface ListedRow {
	readonly sort: string;
	readonly key: string;
}

/** Code-point order, which equals UTF-8 byte order (`COLLATE "C"`). */
export function compareText(left: string, right: string): number {
	const a = Array.from(left, (char) => char.codePointAt(0) ?? 0);
	const b = Array.from(right, (char) => char.codePointAt(0) ?? 0);
	for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
		const delta = (a[index] ?? 0) - (b[index] ?? 0);
		if (delta !== 0) return delta < 0 ? -1 : 1;
	}
	return a.length - b.length;
}

function compareRows(left: ListedRow, right: ListedRow): number {
	return compareText(left.sort, right.sort) || compareText(left.key, right.key);
}

/** A rejection the way an application adapts its native error: an `Error` with a string `code`. */
export function failure(code: string, message: string): Error {
	return Object.assign(new Error(message), { code });
}

export interface KeysetListSource {
	/**
	 * The authorized rows of one call, in any order. A row repeats when the query joins several
	 * matching children; deduplication is the query's job, not the pager's.
	 */
	readonly rows: () => readonly ListedRow[];
	/** The exact total of one call. Defaults to the number of rows `rows` returns. */
	readonly count?: () => number;
	/**
	 * Where the continuation points. `last-returned` (correct) seals the last key on the page;
	 * `lookahead` seals the extra row fetched to detect `more`, so the next page starts after it.
	 */
	readonly cursorAt?: "last-returned" | "lookahead";
}

function encode(row: ListedRow): string {
	return JSON.stringify([row.sort, row.key]);
}

function decode(cursor: string): ListedRow {
	let parsed: unknown;
	try {
		parsed = JSON.parse(cursor);
	} catch {
		throw failure("CURSOR_INVALID", "the cursor is not a keyset tuple");
	}
	if (
		!Array.isArray(parsed) ||
		parsed.length !== 2 ||
		typeof parsed[0] !== "string" ||
		typeof parsed[1] !== "string"
	)
		throw failure("CURSOR_INVALID", "the cursor is not a keyset tuple");
	return { sort: parsed[0], key: parsed[1] };
}

/**
 * A keyset-paged list. Every call reads the source afresh, so a change of the source's state is
 * seen by the next call. `page` and `pageWithTotal` return exact pages.
 */
export function keysetList(source: KeysetListSource): QueryCandidate {
	const cursorAt = source.cursorAt ?? "last-returned";
	const page = (size: number, after: string | null): QueryPage => {
		const ordered = source.rows().slice().sort(compareRows);
		const frontier = after === null ? null : decode(after);
		const start =
			frontier === null ? 0 : ordered.findIndex((row) => compareRows(row, frontier) > 0);
		const fetched = start === -1 ? [] : ordered.slice(start, start + size + 1);
		const keys = fetched.slice(0, size).map((row) => row.key);
		if (fetched.length <= size) return { keys, state: "end", cursor: null };
		const sealed = fetched[cursorAt === "lookahead" ? size : size - 1] as ListedRow;
		return { keys, state: "more", cursor: encode(sealed) };
	};
	const total = () => BigInt(source.count ? source.count() : source.rows().length);
	return {
		async page(size, after) {
			return page(size, after);
		},
		async count() {
			return total();
		},
		async pageWithTotal(size, after) {
			return { page: page(size, after), total: total() };
		},
	};
}

/** A list that rejects every operation with one code, as a list refusing an invalid universe. */
export function refusingList(code: string, message: string): QueryCandidate {
	return {
		async page() {
			throw failure(code, message);
		},
		async count() {
			throw failure(code, message);
		},
		async pageWithTotal() {
			throw failure(code, message);
		},
	};
}

/** What an example's mutant must produce beside a passing control. */
export interface BrokenExample {
	/** The merge-case name. */
	readonly name: string;
	/** The fault, in one sentence. */
	readonly fault: string;
	/** The page size and page cap the expected findings are stated for. */
	readonly size: number;
	readonly maxPages: number;
	/**
	 * Every finding the mutant produces against an independent oracle of the documented fixture, in
	 * report order. The finding the example exists for is among them; the control has none.
	 */
	readonly expected: readonly QueryFinding[];
}
