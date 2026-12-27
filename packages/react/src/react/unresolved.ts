import type { SharingKitUnavailableCode } from "../core/errors.js";
import { SharingKitUnavailableError } from "../core/errors.js";
import type { SharingMutationRunner, UnresolvedIntent } from "../core/mutations.js";
import {
	normalizeResource,
	normalizeScope,
	type SharingResource,
	type SharingScope,
	scopeKey,
} from "../core/scope.js";

/** The unresolved intents of one scope and resource, as last listed. */
export interface UnresolvedSnapshot {
	readonly unresolved: readonly UnresolvedIntent[];
	/** The intents could not be listed (the intent store is unusable). */
	readonly error: SharingKitUnavailableCode | undefined;
}

export const NO_UNRESOLVED: UnresolvedSnapshot = Object.freeze({
	unresolved: Object.freeze([]),
	error: undefined,
});

/**
 * One provider's shared view of unresolved intents, keyed by scope and resource. Every panel on
 * the same resource reads the same entry, so a change made through one panel (or a `storage`
 * event from another tab) updates its siblings at once instead of on their next mount. A listing
 * that was overtaken by a later one for the same key is dropped, so an older answer never
 * replaces a newer one. Refreshes of one key in the same turn share one listing, started in a
 * microtask: every panel re-lists after each change and each `storage` event, and a listing reads
 * the whole intent store. Entries without subscribers are discarded.
 */
export interface UnresolvedStore {
	get(key: string): UnresolvedSnapshot;
	subscribe(key: string, listener: () => void): () => void;
	refresh(scope: SharingScope, resource: SharingResource): void;
}

export function createUnresolvedStore(runner: SharingMutationRunner): UnresolvedStore {
	const snapshots = new Map<string, UnresolvedSnapshot>();
	const listeners = new Map<string, Set<() => void>>();
	/** The latest refresh of each key. Only its listing may publish. */
	const requests = new Map<string, number>();
	/** Refreshes whose listing has not started yet, by key: the latest one of the turn. */
	const queued = new Map<
		string,
		{ readonly request: number; readonly scope: SharingScope; readonly resource: SharingResource }
	>();
	let sequence = 0;

	const publish = (key: string, snapshot: UnresolvedSnapshot) => {
		const subscribed = listeners.get(key);
		if (subscribed === undefined) return;
		snapshots.set(key, snapshot);
		for (const listener of subscribed) listener();
	};

	const list = (key: string) => {
		const pending = queued.get(key);
		// Before the listing starts, so a refresh from now on starts another and can overtake it.
		queued.delete(key);
		if (pending === undefined || !listeners.has(key) || requests.get(key) !== pending.request) {
			return;
		}
		const current = () => requests.get(key) === pending.request;
		runner.unresolved(pending.scope, pending.resource).then(
			(unresolved) => {
				if (current()) publish(key, Object.freeze({ unresolved, error: undefined }));
			},
			(error: unknown) => {
				if (!current()) return;
				publish(
					key,
					Object.freeze({
						unresolved: Object.freeze([]),
						error: error instanceof SharingKitUnavailableError ? error.code : "STORAGE_UNAVAILABLE",
					}),
				);
			},
		);
	};

	return {
		get: (key) => snapshots.get(key) ?? NO_UNRESOLVED,
		subscribe(key, listener) {
			let subscribed = listeners.get(key);
			if (subscribed === undefined) {
				subscribed = new Set();
				listeners.set(key, subscribed);
			}
			subscribed.add(listener);
			return () => {
				subscribed.delete(listener);
				if (subscribed.size > 0 || listeners.get(key) !== subscribed) return;
				listeners.delete(key);
				snapshots.delete(key);
				requests.delete(key);
				queued.delete(key);
			};
		},
		refresh(scopeInput, resourceInput) {
			const scope = normalizeScope(scopeInput);
			const resource = normalizeResource(resourceInput);
			const key = scopeKey(scope, resource);
			if (!listeners.has(key)) return;
			sequence += 1;
			const request = sequence;
			requests.set(key, request);
			const alreadyQueued = queued.has(key);
			queued.set(key, { request, scope, resource });
			if (!alreadyQueued) queueMicrotask(() => list(key));
		},
	};
}
