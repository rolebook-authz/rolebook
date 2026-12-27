import { keyValue } from "./codecs.js";
import { type registerExecutor, registerSnapshot, type Snapshot } from "./lease.js";
import {
	captureRequest,
	type Request,
	type ListQuery,
	type PageQuery,
	type Frontier,
} from "./request.js";
import { lookup, scanner } from "./scan.js";
import { ListError, type QueryOptions, type ListContext, type KeyCodec } from "./types.js";

export type CheckedPage = { readonly keys: readonly string[] } & (
	| { readonly state: "end"; readonly cursor: null }
	| { readonly state: "more" | "incomplete"; readonly cursor: Frontier }
);

function result(keys: string[], cursor: Frontier | null, incomplete = false): CheckedPage {
	Object.freeze(keys);
	if (!cursor) return Object.freeze({ keys, state: "end", cursor: null });
	return Object.freeze({ keys, state: incomplete ? "incomplete" : "more", cursor });
}

// An uncertified page must prove even the denied and pre-frontier rows.
// This walk has its own key position and never spends the decision budget.
async function validate(snapshot: Snapshot, request: Request) {
	const read = scanner(snapshot, { terms: request.terms, parts: [] }, null);
	let position: Frontier | null = null;
	let length: number;
	do {
		const batch = await read(position, 128);
		length = batch.length;
		for (let i = 0; i < length; i++) position = batch.consume(i).frontier;
	} while (length === 128);
}

// A first key_asc page reads the same rows in the same order as validate, so one
// walk does both. The page and its budget stop at the frontier. The proof does not:
// it checks every later row, and any refusal there still discards the page.
async function provenFirstPage(snapshot: Snapshot, request: Request, remaining: number) {
	const read = scanner(snapshot, request, null);
	const keys: string[] = [];
	let position: Frontier | null = null,
		stopped: Frontier | null = null;
	let more = false;
	let length: number;
	do {
		const batch = await read(position, 128);
		length = batch.length;
		for (let i = 0; i < length; i++) {
			const { decision, frontier } = batch.consume(i);
			position = frontier;
			if (stopped) {
				more = true;
				continue;
			}
			remaining--;
			if (decision.allowed) keys.push(frontier.key);
			if (keys.length === request.size || !remaining) stopped = frontier;
		}
	} while (length === 128);
	return result(keys, more ? stopped : null, keys.length < request.size);
}

export async function page(snapshot: Snapshot, request: Request, remaining: number) {
	if (!snapshot.certified) {
		if (request.parts.length === 0 && request.after === null)
			return provenFirstPage(snapshot, request, remaining);
		await validate(snapshot, request);
	}
	const read = scanner(snapshot, request, null);
	const keys: string[] = [];
	let position = request.after;
	let hasNextBatch: boolean;
	do {
		const limit = Math.min(128, remaining);
		const batch = await read(position, limit + 1);
		hasNextBatch = batch.length > limit;
		for (let i = 0; i < Math.min(batch.length, limit); i++) {
			const { decision, frontier } = batch.consume(i);
			position = frontier;
			remaining--;
			if (decision.allowed) keys.push(frontier.key);
			if (keys.length === request.size || !remaining)
				return result(keys, i + 1 < batch.length ? position : null, keys.length < request.size);
		}
	} while (hasNextBatch);
	return result(keys, null);
}

export async function exact(
	snapshot: Snapshot,
	request: Request,
	remaining: number,
	includePage: boolean,
) {
	const read = scanner(snapshot, request, request.after);
	const keys: string[] = [];
	let total = 0n,
		more = false;
	let position: Frontier | null = null,
		lastGrant: Frontier | null = null;
	let hasNextBatch: boolean;
	do {
		const limit = Math.min(128, remaining);
		const batch = await read(position, limit + 1);
		hasNextBatch = batch.length > limit;
		if (batch.length > remaining) throw new ListError("BUDGET_EXCEEDED");
		for (let i = 0; i < Math.min(batch.length, limit); i++) {
			const { member, decision, frontier } = batch.consume(i);
			position = frontier;
			remaining--;
			if (!decision.allowed) continue;
			total++;
			if (!includePage || !member) continue;
			if (keys.length === request.size) more = true;
			else {
				keys.push(frontier.key);
				lastGrant = frontier;
			}
		}
	} while (hasNextBatch);
	return Object.freeze({ total, page: result(keys, more ? lastGrant : null) });
}

function checkedMethods(run: Awaited<ReturnType<typeof registerSnapshot>>) {
	const { source, major, scanBudget } = run;
	return Object.freeze({
		checkKey: pointMethod(run),
		async count(input: ListQuery) {
			const { context, request } = captureRequest(source, major, input, false);
			return run(
				context,
				async (snapshot) => (await exact(snapshot, request, scanBudget, false)).total,
			);
		},
	});
}

// Internal decoded frontier seam for traversal contract tests.
export async function registerChecked(options: QueryOptions) {
	const run = await registerSnapshot(options);
	const { source, major, scanBudget } = run;
	return Object.freeze({
		...checkedMethods(run),
		async page(input: PageQuery) {
			const { context, request } = captureRequest(source, major, input, true);
			return run(context, (snapshot) => page(snapshot, request, scanBudget));
		},
		async pageWithTotal(input: PageQuery) {
			const { context, request } = captureRequest(source, major, input, true);
			return run(context, (snapshot) => exact(snapshot, request, scanBudget, true));
		},
	});
}

export function pointMethod(run: Awaited<ReturnType<typeof registerExecutor>>) {
	return async (context: ListContext, input: string) => {
		const key = keyValue(run.source.key.codec as KeyCodec, input, "REQUEST_INVALID");
		return run(context, (snapshot) => lookup(snapshot, key));
	};
}
