import { captureStrings, isRecord, ownData } from "./capture.js";
import type { QueryFinding, QueryPage } from "./types.js";

export type TraversalOperation = "page" | "pageWithTotal";

export interface Traversal {
	readonly operation: TraversalOperation;
	readonly size: number;
	readonly maxPages: number;
	/** The reference authorized keys, in reference order. */
	readonly expected: readonly string[];
	/** The candidate and its operation, looked up once; called with the candidate as receiver. */
	readonly receiver: object;
	readonly method: (...args: never[]) => unknown;
	readonly findings: QueryFinding[];
}

/**
 * Capture and validate one page, in the order tag, cursor, key array, reading each own data
 * member once. A page is a record (see `isRecord`: classified intrinsically, never by `Symbol.toStringTag`); extra
 * own string and symbol keys are ignored. Returns a frozen snapshot, or `undefined` for a malformed page (reported as
 * PAGE_SHAPE by the caller). With `allowIncomplete` false an `incomplete` page is rejected before
 * its keys are read.
 */
export function readPage(
	value: unknown,
	size: number,
	allowIncomplete = true,
): QueryPage | undefined {
	if (!isRecord(value)) return undefined;
	const state = ownData(value, "state");
	if (state !== "end" && state !== "more" && state !== "incomplete") return undefined;
	if (state === "incomplete" && !allowIncomplete) return undefined;
	const cursor = ownData(value, "cursor");
	if (state === "end" ? cursor !== null : typeof cursor !== "string" || cursor.length === 0)
		return undefined;
	let keys: readonly string[];
	try {
		keys = captureStrings(ownData(value, "keys"), size);
	} catch {
		return undefined;
	}
	if (state === "more" && keys.length !== size) return undefined;
	return state === "end"
		? Object.freeze({ keys, state, cursor: null })
		: Object.freeze({ keys, state, cursor: cursor as string });
}

/**
 * Follow one traversal from a null cursor to `end`, recording key, total, shape and cursor
 * findings in observation order. Each call is awaited directly and its result captured in the
 * first continuation. A traversal that aborts (failure, malformed page, repeated cursor or page
 * cap) reports no missing keys.
 */
export async function traverse(traversal: Traversal): Promise<void> {
	const { operation, size, maxPages, expected, receiver, method, findings } = traversal;
	const rank = new Map<string, number>();
	expected.forEach((key, index) => rank.set(key, index));
	const exactTotal = BigInt(expected.length);
	const seen = new Set<string>();
	const tokens = new Set<string | null>();
	let lastRank = -1;
	let after: string | null = null;
	const report = (code: QueryFinding["code"], key?: string): void => {
		findings.push(key === undefined ? { code, operation } : { code, operation, key });
	};

	for (let pages = 1; pages <= maxPages; pages += 1) {
		let response: unknown;
		try {
			response = await Reflect.apply(method, receiver, [size, after]);
		} catch {
			report("UNEXPECTED_FAILURE");
			return;
		}
		let page: QueryPage | undefined;
		let total: unknown;
		if (operation === "pageWithTotal") {
			// Shape before content: the envelope and its page are validated, and an incomplete page
			// rejected, before the keys or the total are read.
			if (isRecord(response)) {
				page = readPage(ownData(response, "page"), size, false);
				if (page) total = ownData(response, "total");
			}
		} else {
			page = readPage(response, size);
		}
		if (!page) {
			report("PAGE_SHAPE");
			return;
		}

		for (const key of page.keys) {
			const position = rank.get(key);
			if (position === undefined) report("UNEXPECTED_KEY", key);
			if (seen.has(key)) report("DUPLICATE", key);
			if (position !== undefined) {
				if (position < lastRank) report("ORDER", key);
				lastRank = position;
			}
			seen.add(key);
		}

		if (operation === "pageWithTotal") {
			// The total is compared for every structurally valid page, including one of the wrong
			// length. A total that is not own data is a mismatched total; the traversal continues.
			if (typeof total !== "bigint" || total !== exactTotal) report("TOTAL");
			// Exact pages follow the reference position: call n (from zero) is compared with the
			// reference slice starting at n × size, independent of which keys were returned.
			const offset = (pages - 1) * size;
			const length = Math.min(size, expected.length - offset);
			const end = offset + length >= expected.length;
			if (page.keys.length !== length || (page.state === "end") !== end) {
				report("PAGE_SHAPE");
				return;
			}
		}

		if (page.state === "end") {
			for (const key of expected) if (!seen.has(key)) report("MISSING_KEY", key);
			return;
		}
		tokens.add(after);
		if (tokens.has(page.cursor)) {
			report("CURSOR_PROGRESS");
			return;
		}
		after = page.cursor;
	}
	// The page cap was reached before `end`.
	report("TRAVERSAL_LIMIT");
}
