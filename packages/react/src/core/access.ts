import type { WireResourcePermissionsResult } from "@rolebook/client";
import type { InheritedAccessMember } from "@rolebook/sharing";
import {
	errorCode,
	errorStatus,
	type SharingKitClient,
	type SharingKitDetailedAccessDescription,
} from "./client.js";
import {
	baseScopeKey,
	keyBelongsTo,
	normalizeScope,
	type SharingResource,
	type SharingScope,
	scopeKey,
} from "./scope.js";

/**
 * Which action label in `permissions().allowed` stands for each management capability: labels
 * from the resource's `actions` configuration (for example `manage_members`), chosen by the
 * application. There is no default and no guessing from names. A capability with no label is
 * `no_hint`.
 */
export interface SharingActionMap {
	readonly members?: string;
	readonly invitations?: string;
	readonly ownership?: string;
	readonly audit?: string;
}

/**
 * A UI hint, never a grant.
 * - `allowed`: one `permissions()` answer, for this exact scope and resource at the same sharing
 *   revision as the description shown, said the mapped action is allowed resource-wide. The server
 *   still authorizes every `execute()` again, including the delegation ceiling (which role a
 *   manager may hand out), which no hint covers, and may refuse.
 * - `not_allowed`: that answer said `false` (or the actor is allowed no action at all).
 *   `permissions()` evaluates resource-wide, without a field and under the server's request
 *   context at the time of that read. A field-restricted allow therefore always shows up here. A
 *   condition on request context shows whatever it evaluated to then: `allowed` when it held at
 *   that read, which says nothing about a later request in another context. Nothing is widened.
 * - `no_hint`: there is no answer to go by: no label mapped, nothing read yet, a re-read in flight,
 *   the answer is older than `freshForMs`, a mutation happened since, or a read failed. This is
 *   not a denial; components decide whether to offer the control (see `offerWithoutHint`).
 */
export type SharingHint = "allowed" | "not_allowed" | "no_hint";

export interface SharingActionHints {
	readonly members: SharingHint;
	readonly invitations: SharingHint;
	readonly ownership: SharingHint;
	readonly audit: SharingHint;
}

export const NO_HINTS: SharingActionHints = Object.freeze({
	members: "no_hint",
	invitations: "no_hint",
	ownership: "no_hint",
	audit: "no_hint",
});

/**
 * The state of one resource's access description in one scope.
 * - `loading`: nothing usable yet.
 * - `fresh`: described, with hints from a `permissions()` answer of the same sharing revision,
 *   read no longer than `freshForMs` ago.
 * - `stale`: the last description, kept for display only. Every hint is `no_hint`. It is being
 *   re-read, or will be on the next `load()`.
 * - `denied`: `NOT_FOUND_OR_DENIED`. Missing and forbidden are indistinguishable by design.
 * - `unavailable`: the read failed (`code` is the client error code or `NETWORK`), or the two
 *   answers did not agree. Nothing from an earlier answer is shown.
 */
export type SharingAccessState =
	| { readonly status: "loading" }
	| {
			readonly status: "fresh";
			/**
			 * The direct description, as existing consumers read it. When the details read answered,
			 * its members and invitations may carry `roleUnavailable: true`.
			 */
			readonly access: SharingKitDetailedAccessDescription;
			/**
			 * Live ancestor memberships that apply to this resource, independent of `access`: empty
			 * for a flat resource and whenever only `describeAccess` answered.
			 */
			readonly inherited?: readonly InheritedAccessMember[];
			readonly hints: SharingActionHints;
			readonly readAt: number;
	  }
	| {
			readonly status: "stale";
			readonly access: SharingKitDetailedAccessDescription;
			readonly inherited?: readonly InheritedAccessMember[];
			readonly hints: SharingActionHints;
			/**
			 * The hints of the last `fresh` answer, for display continuity only: a component keeps a
			 * control it was showing mounted but disabled while the answer is re-read, so focus and
			 * drafts survive. Never a reason to enable or submit anything.
			 */
			readonly lastHints: SharingActionHints;
			readonly readAt: number;
	  }
	| { readonly status: "denied" }
	| { readonly status: "unavailable"; readonly code: string };

export const ACCESS_LOADING: SharingAccessState = Object.freeze({ status: "loading" });
const LOADING = ACCESS_LOADING;
const DENIED: SharingAccessState = Object.freeze({ status: "denied" });

/** Read hints from one `permissions()` answer for `resource`. Anything unexpected is `no_hint`. */
export function hintsFrom(
	result: WireResourcePermissionsResult,
	actions: SharingActionMap,
	resource: SharingResource,
	sharingRevision: string,
): SharingActionHints {
	const labels = [actions.members, actions.invitations, actions.ownership, actions.audit];
	if (result.ok !== true) {
		// Allowed nothing at all: every mapped capability is resource-wide not allowed.
		const hint = (label: string | undefined): SharingHint =>
			typeof label === "string" ? "not_allowed" : "no_hint";
		const [members, invitations, ownership, audit] = labels.map(hint) as [
			SharingHint,
			SharingHint,
			SharingHint,
			SharingHint,
		];
		return Object.freeze({ members, invitations, ownership, audit });
	}
	const permissions = result.permissions;
	if (
		permissions.resource.type !== resource.type ||
		permissions.resource.id !== resource.id ||
		permissions.sharingRevision !== sharingRevision
	) {
		return NO_HINTS;
	}
	const allowed = permissions.allowed as Readonly<Record<string, unknown>>;
	const decisions = permissions.decisions as Readonly<Record<string, unknown>>;
	const hint = (label: string | undefined): SharingHint => {
		if (typeof label !== "string") return "no_hint";
		if (!Object.hasOwn(allowed, label) || !Object.hasOwn(decisions, label)) return "no_hint";
		const decision = decisions[label];
		const decided =
			typeof decision === "object" && decision !== null
				? (decision as { readonly allowed?: unknown }).allowed
				: undefined;
		if (allowed[label] === true && decided === true) return "allowed";
		if (allowed[label] === false && decided === false) return "not_allowed";
		// The two halves disagree, or are not booleans: no hint rather than a guess.
		return "no_hint";
	};
	const [members, invitations, ownership, audit] = labels.map(hint) as [
		SharingHint,
		SharingHint,
		SharingHint,
		SharingHint,
	];
	return Object.freeze({ members, invitations, ownership, audit });
}

/** One description read's answer: the direct description and its inherited rows. */
type KitDescriptionResult =
	| {
			readonly ok: true;
			readonly code: "DESCRIBED";
			readonly direct: SharingKitDetailedAccessDescription;
			readonly inherited: readonly InheritedAccessMember[];
	  }
	| { readonly ok: false; readonly code: "NOT_FOUND_OR_DENIED" };

const NO_INHERITED: readonly InheritedAccessMember[] = Object.freeze([]);

/**
 * Whether a thrown description error is an old server not knowing the operation: a typed
 * `SharingHttpError` 404 whose code is `UNKNOWN_OPERATION`, or `UNEXPECTED_RESPONSE` (a released
 * Better Auth router answers an unknown route with an empty body, which the client classifies
 * that way). Only those two may fall back to an older read: a transport failure (status 0), a
 * denial, a 503, a 404 with any other code, and every other error surface unchanged.
 */
export function isUnknownDescriptionOperation(error: unknown): boolean {
	if (errorStatus(error) !== 404) return false;
	const code = errorCode(error);
	return code === "UNKNOWN_OPERATION" || code === "UNEXPECTED_RESPONSE";
}

/**
 * Read one resource's description, preferring `describeAccessDetails`, then
 * `describeInheritedAccess`, then `describeAccess`. A method the client does not offer is
 * skipped. A later read is tried only when the earlier one throws
 * `isUnknownDescriptionOperation`; the last method tried reports its own error. An
 * `{ ok: false }` answer is a denial, never a reason to try an older read.
 */
export async function describeWithFallback(
	client: SharingKitClient,
	resource: SharingResource,
): Promise<KitDescriptionResult> {
	// Nothing supersedes a one-shot read, so it always has an answer.
	return describeNegotiated(
		client,
		resource,
		new Set(),
		() => true,
	) as Promise<KitDescriptionResult>;
}

/**
 * `describeWithFallback`, with `unknown` remembering across calls which preferred reads this
 * server has already proved it does not know: against an old server every load would
 * otherwise repeat the same two 404s before the read that answers. Only the typed
 * `UNKNOWN_OPERATION` answer is remembered — never a denial or any other failure, and
 * never the ambiguous `UNEXPECTED_RESPONSE` 404: that classification also fits a transient
 * or misrouted empty 404 from a server that does know the operation, so caching it would
 * suppress the preferred read for the store's whole life. It still falls back for that
 * one call. The store owns one set per store (the module holds no state), so a server
 * upgraded mid-session is picked up by a new store, as a page reload creates; the older
 * read keeps answering until then.
 *
 * Resolves to `undefined`, starting no further read, once `stillCurrent` says the load it answers
 * was superseded, has failed, or belongs to a view that is hidden. What a read proved about the server
 * is remembered even then.
 */
async function describeNegotiated(
	client: SharingKitClient,
	resource: SharingResource,
	unknown: Set<string>,
	stillCurrent: () => boolean,
): Promise<KitDescriptionResult | undefined> {
	for (const method of ["describeAccessDetails", "describeInheritedAccess"] as const) {
		if (unknown.has(method)) continue;
		const read = client[method];
		if (typeof read !== "function") continue;
		if (!stillCurrent()) return undefined;
		try {
			const result = await read.call(client, { resource });
			if (!result.ok) return result;
			return Object.freeze({
				ok: true,
				code: result.code,
				direct: result.access.direct,
				inherited: result.access.inherited,
			});
		} catch (error) {
			if (!isUnknownDescriptionOperation(error)) throw error;
			if (errorCode(error) === "UNKNOWN_OPERATION") unknown.add(method);
			if (!stillCurrent()) return undefined;
		}
	}
	if (!stillCurrent()) return undefined;
	const result = await client.describeAccess({ resource });
	if (!result.ok) return result;
	return Object.freeze({
		ok: true,
		code: result.code,
		direct: result.access,
		inherited: NO_INHERITED,
	});
}

export interface SharingAccessStore {
	/** The current state for a key from `scopeKey()`. `loading` when never read. */
	get(key: string): SharingAccessState;
	/** All subscribers see the same unique token when a forced refresh starts, even from loading. */
	subscribe(key: string, listener: (invalidation?: object) => void): () => void;
	/** Read the resource unless a fresh answer is cached; `force` always re-reads. */
	load(
		scope: SharingScope,
		resource: SharingResource,
		options?: { readonly force?: boolean },
	): Promise<SharingAccessState>;
	/** Mark the cached answer stale (hints off) and re-read it. Used after every mutation. */
	invalidate(scope: SharingScope, resource: SharingResource): Promise<SharingAccessState>;
	/**
	 * Make `scope` the only scope this store reads: drop every entry outside it, ignore their reads
	 * still in flight, and answer `loading` without reading for any other scope from now on (an old
	 * scope's late invalidation must not read under the new credential).
	 */
	retain(scope: SharingScope): void;
	/** Drop every entry and cancel freshness timers. */
	clear(): void;
}

interface Entry {
	state: SharingAccessState;
	generation: number;
	inflight?: Promise<SharingAccessState>;
	timer?: ReturnType<typeof setTimeout>;
	readonly key: string;
	readonly scope: SharingScope;
	readonly resource: SharingResource;
}

/** Two reads whose revisions disagree are retried this many times before failing closed. */
const REVISION_ATTEMPTS = 2;
const DEFAULT_FRESH_FOR_MS = 30_000;
/**
 * The shortest interval between an answer and the automatic re-read its expiry starts. Expiry
 * itself is never delayed (hints go off at `freshForMs`); only the background re-read is, so a
 * very short `freshForMs` (0 included) cannot turn into a hot refresh loop.
 */
const MIN_AUTO_REFRESH_MS = 1_000;

/** The longest delay a timer keeps (2^31 - 1 ms, about 24.8 days); a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

export interface SharingAccessStoreOptions {
	readonly client: SharingKitClient;
	readonly actions: SharingActionMap;
	/**
	 * How long an answer's hints stay usable, measured with `now`. After that it is `stale`, both
	 * when it is read (`get`) and when a `load()` would reuse it, whatever a timer did. While the
	 * answer is watched it is re-read in the background, at most once per second. Default 30 s.
	 */
	readonly freshForMs?: number;
	/** Wall-clock milliseconds. A throw, a non-finite value or a clock earlier than a read is stale. */
	readonly now?: () => number;
}

/** Decides whether a store may start a read. See `withAccessVisibility`. */
interface AccessVisibility {
	readonly canRefresh: (scope: SharingScope) => boolean;
	/** Told instead of reading. The entry stays `stale` or `loading` until something loads it. */
	readonly onDeferredRefresh: (scope: SharingScope, resource: SharingResource) => void;
}

const ACCESS_VISIBILITY = Symbol("accessVisibility");

/**
 * `options` for `createSharingAccessStore`, asking `visibility` before every read a load starts: its
 * first ones, a fallback to an older description read, a revision retry, and the automatic re-read of an
 * expired answer. It is told the scope of the read, because the view may show another one before
 * `retain()` drops the entries of the last. A read already started is not interrupted, and its answer is
 * kept when it is complete.
 *
 * @internal
 */
export function withAccessVisibility(
	options: SharingAccessStoreOptions,
	visibility: AccessVisibility,
): SharingAccessStoreOptions {
	return Object.assign({}, options, { [ACCESS_VISIBILITY]: visibility });
}

/**
 * A framework-neutral cache of `describeAccess()` plus `permissions()` per scope and resource.
 * Keys come from `scopeKey()`, so entries for different actors, tenants, policies, or contexts
 * never mix. Nothing here is written optimistically: a mutation only ever invalidates. Create one
 * per provider (or per request on a server); the module holds no state.
 */
export function createSharingAccessStore(options: SharingAccessStoreOptions): SharingAccessStore {
	const { client } = options;
	const actions: SharingActionMap = Object.freeze({ ...options.actions });
	const freshForMs = options.freshForMs ?? DEFAULT_FRESH_FOR_MS;
	if (!Number.isFinite(freshForMs) || freshForMs < 0) {
		throw new RangeError("freshForMs must be a finite, non-negative number");
	}
	const visibility = (options as { readonly [ACCESS_VISIBILITY]?: AccessVisibility })[
		ACCESS_VISIBILITY
	];
	const clock = options.now ?? (() => Date.now());
	/** The application clock, contained: a throw or a non-finite value is `NaN` (expired). */
	const now = (): number => {
		try {
			const value = clock();
			return Number.isFinite(value) ? value : Number.NaN;
		} catch {
			return Number.NaN;
		}
	};
	const entries = new Map<string, Entry>();
	const listeners = new Map<string, Set<(invalidation?: object) => void>>();
	/** Preferred description reads this store's server has proved unknown; see `describeNegotiated`. */
	const unknownDescriptionReads = new Set<string>();
	let nextGeneration = 0;
	/**
	 * The scope of the latest `retain()`, as a `baseScopeKey`. Once set, no other scope is read:
	 * the client carries the application's current credential, so a read for an earlier scope
	 * would store another credential's answer under that scope's key.
	 */
	let active: string | undefined;
	/**
	 * `active`, once a sweep has dropped every entry outside it. `load()` then lets no other scope
	 * in, so retaining the same scope again has nothing to drop.
	 */
	let swept: string | undefined;
	/** Identifies the latest sweep: a listener may `retain()` again while one is dropping. */
	let sweepGeneration = 0;

	function notify(key: string, invalidation?: object): void {
		const set = listeners.get(key);
		if (set !== undefined) for (const listener of Array.from(set)) listener(invalidation);
	}

	function entryFor(key: string, scope: SharingScope, resource: SharingResource): Entry {
		let entry = entries.get(key);
		if (entry === undefined) {
			entry = {
				state: LOADING,
				generation: nextGeneration++,
				key,
				scope,
				resource,
			};
			entries.set(key, entry);
		}
		return entry;
	}

	function set(entry: Entry, state: SharingAccessState, invalidation?: object): SharingAccessState {
		entry.state = state;
		notify(entry.key, invalidation);
		return state;
	}

	function cancelTimer(entry: Entry): void {
		if (entry.timer !== undefined) clearTimeout(entry.timer);
		delete entry.timer;
	}

	function staleFrom(state: SharingAccessState): SharingAccessState | undefined {
		if (state.status !== "fresh" && state.status !== "stale") return undefined;
		return Object.freeze({
			status: "stale",
			access: state.access,
			inherited: state.inherited ?? NO_INHERITED,
			hints: NO_HINTS,
			lastHints: state.status === "fresh" ? state.hints : state.lastHints,
			readAt: state.readAt,
		});
	}

	/**
	 * Whether a `fresh` answer is older than `freshForMs` by the clock now. A clock that cannot be
	 * read, or reads earlier than the answer, cannot show the answer is young enough: expired.
	 */
	function aged(state: SharingAccessState): boolean {
		if (state.status !== "fresh") return false;
		const at = now();
		return !(at >= state.readAt) || at - state.readAt > freshForMs;
	}

	/**
	 * Turn an aged `fresh` answer into its `stale` form in place, so every later snapshot is the
	 * same object (`useSyncExternalStore` needs a stable snapshot). True when it changed.
	 */
	function expire(entry: Entry): boolean {
		if (!aged(entry.state)) return false;
		entry.state = staleFrom(entry.state) as SharingAccessState;
		return true;
	}

	function schedule(entry: Entry, delay: number, run: () => void): void {
		cancelTimer(entry);
		const step = Math.min(delay, MAX_TIMER_MS);
		const timer = setTimeout(() => {
			if (entry.timer !== timer) return;
			delete entry.timer;
			if (delay > step) schedule(entry, delay - step, run);
			else run();
		}, step);
		// Never keep a server-side or test process alive for a cache timer.
		(timer as { unref?: () => void }).unref?.();
		entry.timer = timer;
	}

	/**
	 * After a fresh answer: expire it at `freshForMs` (the clock may already have done so, and a
	 * timer may fire late), then, while someone watches the entry, re-read it once in the background
	 * no sooner than `MIN_AUTO_REFRESH_MS` after the answer. Its `lastHints` keep the controls
	 * mounted meanwhile. Every load cancels this chain; the next fresh answer arms a new one.
	 */
	function armFreshness(key: string, entry: Entry): void {
		const owns = () => entries.get(key) === entry && entry.inflight === undefined;
		schedule(entry, freshForMs, () => {
			if (!owns()) return;
			if (entry.state.status === "fresh") set(entry, staleFrom(entry.state) as SharingAccessState);
			if (entry.state.status !== "stale") return;
			schedule(entry, Math.max(0, MIN_AUTO_REFRESH_MS - freshForMs), () => {
				if (!owns() || entry.state.status !== "stale") return;
				if ((listeners.get(key)?.size ?? 0) === 0) return;
				// Asked here too, so that a hidden view's answer stays as it is instead of being reloaded.
				if (!canRead(entry.scope)) {
					visibility?.onDeferredRefresh(entry.scope, entry.resource);
					return;
				}
				void store.load(entry.scope, entry.resource, { force: true });
			});
		});
	}

	const canRead = (scope: SharingScope) => visibility === undefined || visibility.canRefresh(scope);

	/** How one load ended. */
	type ReadOutcome =
		| { readonly kind: "state"; readonly state: SharingAccessState }
		/** A read threw. The client may ask for it again: see `retryInterruptedAccess`. */
		| { readonly kind: "failed"; readonly error: unknown }
		/** Another load, scope or entry took over before it had an answer. */
		| { readonly kind: "superseded" }
		/** It is still current, but a read it needed was not started: see `canRead`. */
		| { readonly kind: "deferred" };

	const answered = (state: SharingAccessState): ReadOutcome => ({ kind: "state", state });

	async function read(
		scope: SharingScope,
		resource: SharingResource,
		stillCurrent: () => boolean,
	): Promise<ReadOutcome> {
		for (let attempt = 1; ; attempt += 1) {
			// Also reached before a revision retry.
			if (!stillCurrent()) return { kind: "superseded" };
			if (!canRead(scope)) return { kind: "deferred" };
			// A failed `permissions()` ends the attempt while its description read is still pending.
			// That read must not go on to an older one when it settles, even in the same turn, which
			// is before `Promise.all` has passed the failure on: the `catch` below runs first.
			let attemptActive = true;
			const attemptCurrent = () => attemptActive && stillCurrent() && canRead(scope);
			let described: KitDescriptionResult | undefined;
			let permitted: WireResourcePermissionsResult;
			try {
				[described, permitted] = await Promise.all([
					describeNegotiated(client, resource, unknownDescriptionReads, attemptCurrent),
					Promise.resolve(client.permissions({ resource })).catch((error) => {
						attemptActive = false;
						throw error;
					}),
				]);
			} catch (error) {
				return { kind: "failed", error };
			} finally {
				attemptActive = false;
			}
			if (!stillCurrent()) return { kind: "superseded" };
			// Its next read was not started, even if the view would allow it again by now.
			if (described === undefined) return { kind: "deferred" };
			if (described.ok !== true) return answered(DENIED);
			const access = described.direct;
			if (access.resource.type !== resource.type || access.resource.id !== resource.id) {
				return answered(Object.freeze({ status: "unavailable", code: "UNEXPECTED_RESPONSE" }));
			}
			if (
				permitted.ok === true &&
				permitted.permissions.sharingRevision !== access.sharingRevision
			) {
				if (attempt < REVISION_ATTEMPTS) continue;
				return answered(Object.freeze({ status: "unavailable", code: "REVISION_MISMATCH" }));
			}
			return answered(
				Object.freeze({
					status: "fresh",
					access,
					inherited: described.inherited,
					hints: hintsFrom(permitted, actions, resource, access.sharingRevision),
					readAt: now(),
				}),
			);
		}
	}

	function start(
		key: string,
		entry: Entry,
		resource: SharingResource,
	): Promise<SharingAccessState> {
		const generation = entry.generation;
		// False once a newer read, a retain() of another scope, or a newer entry owns this key.
		const stillCurrent = () => entries.get(key) === entry && entry.generation === generation;
		const run = read(entry.scope, resource, stillCurrent).then((outcome) => {
			// A replacement's `inflight` is left alone.
			if (!stillCurrent() || outcome.kind === "superseded") return entry.state;
			delete entry.inflight;
			if (outcome.kind === "deferred") {
				// Shown again since the read was put off: no later reveal would start it.
				if (canRead(entry.scope)) return store.load(entry.scope, entry.resource, { force: true });
				visibility?.onDeferredRefresh(entry.scope, entry.resource);
				return entry.state;
			}
			if (outcome.kind === "failed") {
				const { error } = outcome;
				const state = set(entry, Object.freeze({ status: "unavailable", code: errorCode(error) }));
				// Only the client can distinguish a temporary local refusal from a server failure.
				// A newer load, another scope or the last reader leaving cancels this retry.
				try {
					client.retryInterruptedAccess?.(error, () => {
						if (stillCurrent() && listeners.has(key)) void store.load(entry.scope, entry.resource);
					});
				} catch {
					// A broken adapter cannot replace the original unavailable answer.
				}
				return state;
			}
			const { state } = outcome;
			set(entry, state);
			if (state.status === "fresh") armFreshness(key, entry);
			return state;
		});
		entry.inflight = run;
		return run;
	}

	const store: SharingAccessStore = {
		get(key) {
			const entry = entries.get(key);
			if (entry === undefined) return LOADING;
			// A snapshot is never fresher than the clock allows, even when the expiry timer is late
			// or the clock moved on without it. Subscribers hear of it after this call returns
			// (never during a render); the background re-read stays the timer's job, so reading a
			// snapshot never starts a request.
			if (expire(entry)) {
				queueMicrotask(() => {
					if (entries.get(key) === entry) notify(key);
				});
			}
			return entry.state;
		},
		subscribe(key, listener) {
			let set = listeners.get(key);
			if (set === undefined) {
				set = new Set();
				listeners.set(key, set);
			}
			set.add(listener);
			return () => {
				const current = listeners.get(key);
				current?.delete(listener);
				if (current?.size === 0) listeners.delete(key);
			};
		},
		load(scopeInput, resourceInput, loadOptions = {}) {
			const scope = normalizeScope(scopeInput);
			const resource = { type: resourceInput.type, id: resourceInput.id };
			const key = scopeKey(scope, resource);
			if (active !== undefined && !keyBelongsTo(key, active)) return Promise.resolve(LOADING);
			const entry = entryFor(key, scope, resource);
			if (entry.inflight !== undefined) {
				if (!loadOptions.force) return entry.inflight;
			} else if (!loadOptions.force && entry.state.status === "fresh" && !aged(entry.state)) {
				// Reused only while young enough by the clock, not merely because no timer fired yet.
				return Promise.resolve(entry.state);
			}
			// The read this load replaces ends here, before any listener is told: one that throws
			// must not leave that read able to publish, or to be reused by the next load.
			entry.generation = nextGeneration++;
			delete entry.inflight;
			cancelTimer(entry);
			const stale = staleFrom(entry.state);
			const invalidation = loadOptions.force ? {} : undefined;
			if (stale !== undefined) set(entry, stale, invalidation);
			else if (invalidation !== undefined || entry.state.status !== "loading")
				set(entry, LOADING, invalidation);
			// Taken again, because a listener told above may have started a load of its own, which
			// this one replaces.
			entry.generation = nextGeneration++;
			return start(key, entry, resource);
		},
		invalidate(scope, resource) {
			return store.load(scope, resource, { force: true });
		},
		retain(scope) {
			const base = baseScopeKey(scope);
			if (active === base && swept === base) return;
			active = base;
			// Unset until the loop finishes: a listener that throws leaves the rest to the next call.
			swept = undefined;
			sweepGeneration += 1;
			const sweep = sweepGeneration;
			for (const [key, entry] of entries) {
				if (keyBelongsTo(key, base)) continue;
				drop(key, entry);
				// A listener retained a scope meanwhile; what is left may belong to that one.
				if (sweepGeneration !== sweep) return;
			}
			if (active === base && sweepGeneration === sweep) swept = base;
		},
		clear() {
			for (const [key, entry] of entries) drop(key, entry);
		},
	};

	function drop(key: string, entry: Entry): void {
		entries.delete(key);
		cancelTimer(entry);
		entry.generation = nextGeneration++;
		delete entry.inflight;
		set(entry, LOADING);
	}

	return Object.freeze(store);
}
