import type { WireMutationResult } from "@rolebook/client";
import { hasWebCrypto } from "./canonical.js";
import { errorCode, provesNotApplied, type SharingKitClient } from "./client.js";
import {
	SharingCommandError,
	SharingKitUnavailableError,
	type SharingKitUnavailableCode,
} from "./errors.js";
import {
	IDEMPOTENCY_KEY_PATTERN,
	type IntentRecord,
	type IntentRegistry,
	type IntentStatus,
	hasAdmissionHook,
	looserHorizon,
	parseIntentRecord,
	type PreservedFence,
	requiredHorizonFrom,
	type RetryBlockReason,
	retryBlock,
	serializeIntentRecord,
	withAdmissionHook,
	withPreserveGuard,
} from "./intents.js";
import {
	commandFromProjection,
	intentIdentity,
	parseProjection,
	projectCommand,
	type ProjectedCommand,
	resourceDigestFor,
	revisionDigestFor,
	type SharingKitCommandKind,
} from "./projection.js";
import {
	normalizeResource,
	normalizeScope,
	type SharingResource,
	type SharingScope,
} from "./scope.js";

/** What a newly issued invitation hands to the application, exactly once. */
export interface IssuedInvitation {
	readonly resource: SharingResource;
	readonly invitationId: string;
	readonly token: string;
}

/**
 * What the application returns from `onInvitationIssued`. `copyLink` is a closure the application
 * owns (it holds the link, the kit never sees it); the kit offers it to the user once, behind a
 * "Copy link" control, and drops it after the first use. Return nothing when the application
 * delivered the invitation itself (for example by email).
 */
export interface InvitationHandoff {
	readonly copyLink?: () => void | Promise<void>;
}

/**
 * The only place an invitation token ever leaves the kit. Called at most once per issued
 * invitation, with a frozen object the kit does not keep. A throw or rejection is contained: the
 * invitation is still reported as issued, with `delivery: "failed"`.
 */
export type InvitationIssuedCallback = (
	invitation: IssuedInvitation,
) => InvitationHandoff | undefined | Promise<InvitationHandoff | undefined>;

/**
 * - `delivered`: the application took the token and has nothing for the kit to offer.
 * - `copy_available`: `copyLink()` may be called once; it resolves `true` when the application's
 *   copy ran without throwing, `false` on any later call or failure.
 * - `failed`: the callback threw. The token is gone; revoke the invitation and issue a new one.
 * - `token_lost`: the server reports the invitation as issued (`ALREADY_APPLIED` on a retry, or an
 *   authoritative resolver), but its token was returned only to the first answer, which this page
 *   never read. No link can be produced; revoke it and issue a new one.
 */
export type InvitationOutcome =
	| { readonly delivery: "delivered"; readonly invitationId: string }
	| {
			readonly delivery: "copy_available";
			readonly invitationId: string;
			readonly copyLink: () => Promise<boolean>;
	  }
	| { readonly delivery: "failed"; readonly invitationId: string }
	| { readonly delivery: "token_lost" };

export type MutationBlockReason =
	| RetryBlockReason
	/** The same intent is unresolved (pending in another tab or before a reload, or unknown). */
	| "UNRESOLVED_INTENT"
	/** This page is sending the same intent now. */
	| "IN_FLIGHT"
	/** The user abandoned the same intent; it needs resolution or an acknowledged release. */
	| "ABANDONED_NEEDS_RESOLUTION"
	/** No complete command is available to retry: not in this page, and no application store has it. */
	| "RETRY_COMMAND_UNAVAILABLE"
	/** The supplied command does not project to the intent being retried. */
	| "COMMAND_MISMATCH"
	/** The resource can no longer be read in this scope (moved, deleted, or access lost). */
	| "RESOURCE_UNAVAILABLE"
	/** No such unresolved intent for this scope and resource. */
	| "NOT_FOUND"
	/** No `resolveOutcome` was configured. */
	| "RESOLVER_MISSING"
	/**
	 * This runner holds an intent whose fence could not be verified in storage, and storage still
	 * cannot establish it: nothing is sent until it can, or the intent is resolved.
	 */
	| "STORAGE_FAULT"
	/**
	 * The actor, tenant, resource or client this call was made for is no longer the current one, or its
	 * view was hidden or unmounted. Nothing was sent.
	 */
	| "SCOPE_CHANGED"
	/** Release needs `acknowledgeDuplicateRisk`, it must answer `true`, and the intent must be abandoned. */
	| "ACKNOWLEDGEMENT_REQUIRED";

/**
 * Every result of a kit mutation call. Only `applied`, `not_applied`, `unknown` and
 * `storage_fault` follow an `execute` request that was sent; every other status sent nothing.
 * `storage_fault` may have applied, like `unknown`; it differs from `unknown` in having no verified
 * durable unresolved fence (see its member comment).
 *
 * - `applied`: `APPLIED` now, `ALREADY_APPLIED` (the server replayed this key), or
 *   `RESOLVED_APPLIED` (the application's resolver). `recordRetained` means the local record remains,
 *   its removal could not be confirmed, or another unresolved write for the same command is held
 *   as a storage fault even though this write's record was cleared.
 * - `not_applied`: proven not applied. Either the first attempt was refused (`ok: false`, or a
 *   4xx the HTTP handler answers before running a command), or the resolver said so.
 * - `unknown`: may or may not have been applied. Kept, never re-sent automatically.
 *   `retryRefusedCode` is a refusal of an explicit retry, which proves nothing about the original.
 *   From `reconcile`, `RESOLUTION_STALE` means the resolver answered, but the stored intent changed
 *   while it ran (another attempt, a release, another runner's settlement), so the answer was not
 *   applied to it and nothing was cleared.
 */
export type SharingMutationOutcome =
	| {
			readonly status: "applied";
			readonly kind: SharingKitCommandKind;
			readonly intentId: string;
			readonly code: "APPLIED" | "ALREADY_APPLIED" | "RESOLVED_APPLIED";
			readonly sharingRevision?: string;
			readonly invitation?: InvitationOutcome;
			readonly recordRetained?: true;
	  }
	| {
			readonly status: "not_applied";
			readonly kind: SharingKitCommandKind;
			readonly intentId: string;
			readonly code: string;
	  }
	| {
			readonly status: "unknown";
			readonly kind: SharingKitCommandKind;
			readonly intentId: string;
			readonly code: string;
			readonly retryRefusedCode?: string;
			/**
			 * Something else may have acted on the intent while this attempt ended inconclusively (a
			 * timeout, a refused retry, or a first refusal that did not settle): the stored fence is the
			 * original restored after its record was gone, another key's record, or a record that counts
			 * more than one attempt. That does not prove another attempt was sent: a claim that is undone
			 * stays counted. The intent stays unknown.
			 */
			readonly concurrentAttempt?: true;
			/**
			 * The first attempt was refused, but the store call that would have settled it threw (the
			 * write may or may not have been applied). The refusal was then handled like any
			 * inconclusive ending: a later preservation verified an unresolved fence for the intent,
			 * so it stays blocked as `unknown`.
			 */
			readonly settlementFailed?: true;
	  }
	| {
			readonly status: "blocked";
			readonly reason: MutationBlockReason;
			readonly kind?: SharingKitCommandKind;
			readonly intentId?: string;
			readonly intentStatus?: IntentStatus;
	  }
	| {
			/**
			 * The attempt ended without a confirmed outcome AND the intent store could neither record
			 * it nor confirm an unresolved fence (an unacknowledged write, then a failed preservation).
			 * There is no durable record to rely on. This runner sends nothing more until the fence is
			 * re-established or the intent is resolved; other tabs and reloaded pages are not protected.
			 */
			readonly status: "storage_fault";
			readonly kind: SharingKitCommandKind;
			readonly intentId: string;
			readonly code: string;
	  }
	| {
			readonly status: "abandoned";
			readonly kind: SharingKitCommandKind;
			readonly intentId: string;
	  }
	| { readonly status: "released"; readonly kind: SharingKitCommandKind; readonly intentId: string }
	| {
			readonly status: "unavailable";
			readonly code: SharingKitUnavailableCode;
			readonly kind?: SharingKitCommandKind;
	  }
	| { readonly status: "invalid"; readonly code: "COMMAND_INVALID" };

/** The application's authoritative answer about the original attempt of an intent. */
export type OutcomeResolution = "applied" | "not_applied" | "unknown";

/**
 * Looks the intent up in a source the application trusts (its own server, an audit drain) and
 * says whether the original command was applied. Anything other than the literal strings
 * `"applied"` or `"not_applied"`, and any throw, is `unknown`.
 *
 * Answers must be final. `"not_applied"` deletes the record, so the same command becomes a new
 * intent with a new key: answer it only when no attempt with this key (the original, or a retry
 * from any tab) can still apply. "Not applied yet" is `"unknown"`.
 */
export type OutcomeResolver = (query: {
	readonly intentId: string;
	readonly idempotencyKey: string;
	readonly kind: SharingKitCommandKind;
	readonly createdAt: number;
	readonly sentAt: number;
}) => OutcomeResolution | Promise<OutcomeResolution>;

/**
 * An application-owned, secure store for the exact projected command of each unresolved intent,
 * so an explicit retry after a reload sends exactly what was first sent (including the exact
 * invitation expiry). It receives payloads (recipients, roles, email addresses), so it must be
 * storage the application trusts with them, never `localStorage`. Without it, a retry after a
 * reload needs the same command submitted again.
 */
export interface RetryCommandStore {
	save(intentId: string, command: ProjectedCommand): void | Promise<void>;
	load(intentId: string): unknown;
	delete(intentId: string): void | Promise<void>;
}

/**
 * A `RetryCommandStore` that is also told the idempotency key, so that a provider whose store
 * changes over time can find the one each admission was saved in. The runner asks the `has…` methods
 * first and, when they answer `false`, awaits nothing.
 *
 * @internal
 */
export interface KeyedRetryCommandStore {
	hasSaveStore(): boolean;
	hasLoadStore(intentId: string, idempotencyKey: string): boolean;
	hasDeleteStore(intentId: string, idempotencyKey: string): boolean;
	/** The number of the latest save. Every later save has a higher one. */
	mark(): number;
	/** `false` when the save was skipped, so that the application's store never received the command. */
	save(
		intentId: string,
		idempotencyKey: string,
		command: ProjectedCommand,
	): boolean | Promise<boolean>;
	load(intentId: string, idempotencyKey: string): unknown;
	/**
	 * Remove what was saved for `idempotencyKey`. With `clearedBeforeMark`, the `mark()` taken just
	 * before a transition that confirmed nothing is stored for the intent, also what was saved up to
	 * then for its other keys. A custom `newKey` may repeat the key: what a later admission saved for it
	 * after `ownBeforeMark` (by default `clearedBeforeMark`) stays.
	 */
	delete(
		intentId: string,
		idempotencyKey: string,
		clearedBeforeMark?: number,
		ownBeforeMark?: number,
	): void | Promise<void>;
	/**
	 * Remember that the command of this admission was never saved, also for a later runner: a store
	 * given since then holds nothing of it, and must not be asked to delete it. That holds until
	 * `retireAdmission`, and as far as remembered also after it.
	 */
	recordUnsaved?(intentId: string, idempotencyKey: string): void;
	/**
	 * From the store callback that creates a record until its save starts: whoever settles the admission
	 * meanwhile asks no store to delete its command. Returns what ends this, once. With
	 * `mayHaveCommitted`, the admission is then remembered as `recordUnsaved` does, unless it was saved or
	 * settled since. Several callbacks may name one admission, so each one ends only its own.
	 *
	 * @internal
	 */
	beginUnsaved?(intentId: string, idempotencyKey: string): (mayHaveCommitted: boolean) => void;
	/**
	 * Storage confirmed that this admission is no longer stored. What is remembered of an admission that
	 * was never saved may then be bounded, but another runner may still settle it.
	 */
	retireAdmission?(intentId: string, idempotencyKey: string): void;
	/**
	 * Whether a command saved for this admission is still kept, also when another runner saved it. A
	 * later admission that repeats the key is then not remembered as never saved.
	 *
	 * @internal
	 */
	hasSaved?(intentId: string, idempotencyKey: string): boolean;
}

const KEYED_RETRY_COMMANDS = Symbol("keyedRetryCommands");

/**
 * `options` for `createSharingMutationRunner`, using `store` instead of `options.retryCommands`.
 *
 * @internal
 */
export function withKeyedRetryCommands(
	options: SharingMutationRunnerOptions,
	store: KeyedRetryCommandStore,
): SharingMutationRunnerOptions {
	return Object.assign({}, options, { [KEYED_RETRY_COMMANDS]: store });
}

const ACTIVITY_EPOCH = Symbol("activityEpoch");

/**
 * `options` for `createSharingMutationRunner`, with a number that changes whenever the runner stops
 * being active for a while. `isActive` alone cannot tell a call that waited through such a pause: it
 * answers `true` again afterwards.
 *
 * @internal
 */
export function withActivityEpoch(
	options: SharingMutationRunnerOptions,
	epoch: () => number,
): SharingMutationRunnerOptions {
	return Object.assign({}, options, { [ACTIVITY_EPOCH]: epoch });
}

/** The application's store as given: one command per intent, and never an extra argument. */
function keyedByIntent(store: RetryCommandStore | undefined): KeyedRetryCommandStore {
	const present = () => store !== undefined;
	return {
		hasSaveStore: present,
		hasLoadStore: present,
		hasDeleteStore: present,
		mark: () => 0,
		// Saved, whatever the application's store answers: it was called.
		save: async (intentId, _idempotencyKey, command) => {
			await store?.save(intentId, command);
			return true;
		},
		load: (intentId) => store?.load(intentId),
		delete: (intentId) => store?.delete(intentId),
	};
}

/**
 * Asked before an abandoned intent is released. Releasing lets the same command be sent again
 * with a new key, which may apply it twice; only a literal `true` releases.
 */
export type DuplicateRiskAcknowledger = (intent: {
	readonly intentId: string;
	readonly kind: SharingKitCommandKind;
	readonly createdAt: number;
	readonly sentAt: number;
}) => boolean | Promise<boolean>;

export interface UnresolvedIntent {
	readonly intentId: string;
	readonly kind: SharingKitCommandKind;
	readonly status: IntentStatus;
	readonly createdAt: number;
	readonly sentAt: number;
	readonly attempts: number;
	/** This page is sending it now. */
	readonly inFlight: boolean;
	/**
	 * Known only to this runner: storage could not confirm an unresolved fence for it. It is not a
	 * durable record; other tabs and a reload do not see it.
	 */
	readonly storageFault?: true;
	/** Why an explicit retry would be refused now, judged from the record alone. */
	readonly retryBlocked?: RetryBlockReason | "IN_FLIGHT" | "ABANDONED_NEEDS_RESOLUTION";
}

export interface SharingMutationRunner {
	/** Admit and send one command. Never sends an intent that is already unresolved. */
	submit(
		scope: SharingScope,
		command: unknown,
		expectedResource?: SharingResource,
	): Promise<SharingMutationOutcome>;
	/**
	 * The application's explicit request to send an unresolved intent again, with its original key.
	 * `command`, when given, must project to the same intent.
	 */
	retry(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
		options?: { readonly command?: unknown },
	): Promise<SharingMutationOutcome>;
	/** Ask `resolveOutcome` about an unresolved intent. Sends nothing to the sharing server. */
	reconcile(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<SharingMutationOutcome>;
	/** Stop waiting for an intent. It stays recorded, and keeps blocking the same command. */
	abandon(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<SharingMutationOutcome>;
	/** Delete an abandoned intent after `acknowledgeDuplicateRisk` answers `true`. */
	release(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<SharingMutationOutcome>;
	unresolved(scope: SharingScope, resource: SharingResource): Promise<readonly UnresolvedIntent[]>;
	readonly capabilities: {
		readonly retry: boolean;
		readonly resolve: boolean;
		readonly release: boolean;
	};
}

export interface SharingMutationRunnerOptions {
	readonly client: SharingKitClient;
	readonly registry: IntentRegistry;
	readonly onInvitationIssued?: InvitationIssuedCallback;
	readonly resolveOutcome?: OutcomeResolver;
	readonly retryCommands?: RetryCommandStore;
	readonly acknowledgeDuplicateRisk?: DuplicateRiskAcknowledger;
	/** Called after any send, decided or not, so cached access for the resource is read again. */
	readonly onChanged?: (scope: SharingScope, resource: SharingResource) => void;
	/**
	 * Whether this runner may still act. Default: always. Asked when a mutation method is called, again
	 * while `submit` and `retry` wait for something, and immediately before anything is sent. Anything
	 * but `true`, or a throw, blocks the call with `SCOPE_CHANGED`. An answer to a request that was
	 * already sent is still settled.
	 */
	readonly isActive?: () => boolean;
	readonly now?: () => number;
}

function freeze<const T extends object>(value: T): T {
	return Object.freeze(value);
}

function unavailableFrom(
	error: unknown,
	kind?: SharingKitCommandKind,
): SharingMutationOutcome | undefined {
	if (error instanceof SharingKitUnavailableError) {
		return freeze({
			status: "unavailable",
			code: error.code,
			...(kind === undefined ? {} : { kind }),
		});
	}
	if (error instanceof SharingCommandError)
		return freeze({ status: "invalid", code: "COMMAND_INVALID" });
	return undefined;
}

async function contained<T>(
	run: () => T | Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false }> {
	try {
		return { ok: true, value: await run() };
	} catch {
		return { ok: false };
	}
}

/**
 * `looserHorizon`, for the retry window alone: `createdAt` and `attempts` tell attempts apart instead. An earlier
 * `updatedAt` is looser too: a clock that was set back since the later one must stay `CLOCK_ROLLBACK`.
 */
function looserWindow(stored: IntentRecord, horizon: IntentRecord): boolean {
	return (
		stored.sentAt > horizon.sentAt ||
		stored.updatedAt < horizon.updatedAt ||
		(stored.retentionMs !== null &&
			(horizon.retentionMs === null || stored.retentionMs > horizon.retentionMs))
	);
}

/**
 * `base` with the stricter retry window and the later `updatedAt` of the two, and its own `createdAt` and
 * `attempts`. `base` itself when that changes nothing. Both have one key and one intent.
 */
function tightenWindow(base: IntentRecord, other: IntentRecord): IntentRecord {
	if (!looserWindow(base, other)) return base;
	return freeze({
		...base,
		sentAt: Math.min(base.sentAt, other.sentAt),
		updatedAt: Math.max(base.updatedAt, other.updatedAt),
		retentionMs:
			base.retentionMs === null || other.retentionMs === null
				? null
				: Math.min(base.retentionMs, other.retentionMs),
	});
}

/**
 * How many retired idempotency keys, released keys and superseded intents one runner remembers, each
 * counted separately. The oldest is dropped beyond this.
 */
const MAX_RETIRED_KEYS = 4096;

/** How many admissions of one key `unclearedAdmitted` tells apart. The oldest ones count as one beyond this. */
const MAX_UNCLEARED_ORDERS = 64;

/**
 * Sends management commands through `client.execute()` behind a durable, atomically admitted
 * idempotency intent. See DESIGN.md for the state machine.
 */
export function createSharingMutationRunner(
	options: SharingMutationRunnerOptions,
): SharingMutationRunner {
	const { client, registry, onInvitationIssued, resolveOutcome, acknowledgeDuplicateRisk } =
		options;
	const retryCommands =
		(options as { readonly [KEYED_RETRY_COMMANDS]?: KeyedRetryCommandStore })[
			KEYED_RETRY_COMMANDS
		] ?? keyedByIntent(options.retryCommands);
	const clock = options.now ?? (() => Date.now());
	/** The application clock, contained: a throw or a non-finite value is `NaN`, never a crash. */
	const now = (): number => {
		try {
			const value = clock();
			return Number.isFinite(value) ? value : Number.NaN;
		} catch {
			return Number.NaN;
		}
	};
	/** Contained like the clock: a throw means the runner may not act. */
	const active = (): boolean => {
		try {
			return options.isActive === undefined || options.isActive() === true;
		} catch {
			return false;
		}
	};
	const activityEpoch =
		(options as { readonly [ACTIVITY_EPOCH]?: () => number })[ACTIVITY_EPOCH] ?? (() => 0);
	/** Whether a call that starts now may go on: false for good once the runner was inactive since. */
	const activeSinceNow = (): (() => boolean) => {
		const startEpoch = activityEpoch();
		return () => active() && activityEpoch() === startEpoch;
	};
	/** `updatedAt` for a transition: never earlier than stored, and the stored value on a bad clock. */
	const stamp = (current: IntentRecord): number => {
		const at = now();
		return Number.isFinite(at) ? Math.max(at, current.updatedAt) : current.updatedAt;
	};
	/**
	 * Intents this runner is sending, retrying or reconciling now, each with the claims held on it. A
	 * submission may be admitted while an earlier one of the same command is still cleaning up, so
	 * each call holds a claim of its own, and ending one never ends another. A retry or reconcile that
	 * claimed an intent before a submission created its record goes on only while its claim is the sole
	 * one: the record it then reads belongs to that submission.
	 */
	const inflight = new Map<string, Set<symbol>>();
	function isInflight(intentId: string): boolean {
		return inflight.has(intentId) || unmappedHooklessInflight();
	}
	interface InflightClaim {
		/** End this claim. Calling it again does nothing. */
		readonly release: () => void;
		/** Whether this claim is still held, and is the only one on its intent. */
		readonly sole: () => boolean;
	}
	function claimInflight(intentId: string): InflightClaim {
		const token = Symbol();
		const claims = inflight.get(intentId) ?? new Set<symbol>();
		inflight.set(intentId, claims);
		claims.add(token);
		return {
			release: () => {
				if (claims.delete(token) && claims.size === 0) inflight.delete(intentId);
			},
			sole: () => {
				const held = inflight.get(intentId);
				return !unmappedHooklessInflight() && held?.size === 1 && held.has(token);
			},
		};
	}
	/**
	 * Orders what this runner holds, retires and supersedes. Incremented for every key added to
	 * `commands`, for every key retired without a boundary (`retireKey`), just before every store call
	 * whose answer may add, retire or supersede one, and when `release` has read its key as abandoned,
	 * so no two of these share a value. A value taken just before a store call tells what happened here
	 * before that call from what happened while it ran.
	 */
	let sequence = 0;
	/**
	 * The `order` of an attempt whose record the store creates or claims now. The value after it is never
	 * used by anything else, so a boundary there covers this attempt and none that is admitted later.
	 */
	function nextOrder(): number {
		const order = ++sequence;
		sequence += 1;
		return order;
	}
	/** The command for one key and when it was seen, added and admitted, as `sequence` values. */
	interface HeldKey {
		readonly command: ProjectedCommand;
		readonly startedAt: number;
		readonly addedAt: number;
		readonly admittedAt?: number;
	}
	/**
	 * Projected commands of unresolved intents admitted or resubmitted in this page, by intent id and
	 * key. Keys of one intent can have different revisions. `startedAt` is the `sequence` at which the latest
	 * submission that saw the key started, and `addedAt` the one at which the key was last added. `admittedAt` is
	 * the one at which the store created the record of the submission here that admitted the key, as far
	 * as known; it is absent when the key was only seen in an existing record. A key is removed when this runner abandons, releases or settles its
	 * intent, or when a later store answer shows that it is no longer stored. Never persisted.
	 */
	const commands = new Map<string, { readonly keys: Map<string, HeldKey> }>();
	/**
	 * Identifies one admission here: a custom `newKey` may give two intents the same key. Everything below
	 * that is remembered of a key is remembered by this.
	 */
	const pendingKey = (intentId: string, idempotencyKey: string) =>
		`${intentId}\u0000${idempotencyKey}`;
	/**
	 * The last `MAX_RETIRED_KEYS` keys retired here, settled or superseded, oldest first, each with the
	 * `sequence` it was retired as of. While a key is remembered here, a submission that started before
	 * that cannot add it to `commands` again. A submission that started later can: the store may have
	 * restored the key as unresolved. A key dropped by the limit is no longer suppressed.
	 */
	const retiredKeys = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys retired here, oldest first, by `pendingKey`, each with the `sequence`
	 * up to which its admissions were. `begin()` may confirm an admission long after its store callback
	 * created the record, and after an earlier one with the same key (a custom `newKey`) was retired: that
	 * callback, not the start of the submission, tells which of the two was meant.
	 */
	const retiredAdmittedBefore = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys admitted here, oldest first: by `pendingKey`, the latest admission.
	 * An answer about an earlier attempt with the key says nothing about the record of this one, also when
	 * both were made at one clock reading and their records are the same bytes. See `noteAdmitted`.
	 */
	const latestAdmitted = new Map<string, AdmissionNode>();
	/** The same by intent id, whatever the key: a replacement of an intent usually has another one. */
	const latestIntentAdmitted = new Map<string, AdmissionNode>();
	/**
	 * One admission of a key, or of an intent. Those of one key, or intent, are linked in the order they were
	 * admitted, as far back as an admission that is not sent yet may still be taken back.
	 */
	interface AdmissionNode {
		readonly order: number;
		prev: AdmissionNode | undefined;
		next: AdmissionNode | undefined;
		removed: boolean;
	}
	/** By `pendingKey`: how many requests with the key are running, from `send()` until each is settled. */
	const sendingKeys = new Map<string, number>();
	/**
	 * By `pendingKey`, while requests with the key are running: what storage confirmed about the key, and only
	 * those requests kept from being acted on. It stays when a horizon of the key is kept again, and each part is
	 * dropped once the store fails since then, or answers with a record that has the key. See
	 * `noteSameKeyRetained`.
	 */
	const forgetAfterSends = new Map<string, DeferredGone>();
	/**
	 * What waits to be forgotten, each with a confirmation of its own, which never counts for another one: that
	 * another key took the place of this one does not prove that nothing needs its horizons any more, and that a
	 * submission which was never sent is gone tells nothing about them at all.
	 */
	interface DeferredGone extends DeferredHorizons {
		/** What is remembered of its saves: see `retireUnsavedAdmission`. */
		readonly retire?: ConfirmedGone;
	}
	interface DeferredHorizons {
		/** The horizons of a key that another one replaced. `horizonsClearedUpTo` does not remember that. */
		readonly horizons?: ConfirmedGone;
		/** The horizons of a key when nothing was stored, which `horizonsClearedUpTo` remembers. */
		readonly cleared?: ConfirmedGone;
	}
	/** That storage confirmed that a key is no longer stored, as `sequence` values. */
	interface ConfirmedGone extends EmptySince {
		/** Up to where that counts for attempts with the key. */
		readonly confirmedAt: number;
	}
	interface EmptySince {
		/**
		 * Just before storage was asked. What a registry may have stored since then, without telling, may not
		 * have been there yet.
		 */
		readonly emptyAt: number;
		/**
		 * When nothing with the key was stored, as exactly as known: when the store callback deleted the record,
		 * or just before the store was asked. A record with the key that was seen later is not covered.
		 */
		readonly observedEmptyAt: number;
	}
	/**
	 * The last `MAX_RETIRED_KEYS` keys that the store was found to hold, or could not tell of, after something
	 * here asked it to settle, bound or release them, oldest first, by `pendingKey`: each with the `sequence` at
	 * which the store callback left that record, or else at which the answer came. An empty store observed before
	 * then may be confirmed only later, and no longer tells what is stored. See `noteSameKeyRetained`.
	 */
	const sameKeyRetainedAt = new Map<string, number>();
	/**
	 * The same, without what a read that asks what is stored now (`readStoredNow`) noted about its own key when
	 * it found that abandoned, or got no answer. That is later than a listing which started during the read and
	 * is told only after it, and would hide it. Two releases that read one abandoned record at the same time
	 * would also make each other ask again forever.
	 */
	const sameKeyHeardAt = new Map<string, number>();
	/**
	 * The same, but what the store told counts only as of just before it was asked, or as of the callback that
	 * saw it, and an abandoned record not at all: what was forgotten while it answered may be later than what it
	 * saw. Whoever asked, and hears of it later, must not take it for something that was found since. See
	 * `restoreAtFor`.
	 */
	const sameKeyToldAt = new Map<string, number>();
	/**
	 * The same for such a read that got no answer, whose caller must not take it for an observation of its own.
	 */
	const sameKeyFailedReadAt = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` intents of which a record was found or restored here, or of which the store
	 * could not tell, oldest first, each with the `sequence` of the latest entry of `sameKeyRetainedAt` or
	 * `restoredKeys` for any of its keys. The application's store holds one command for all of them, so it is
	 * not asked to delete that before the registry's store has told again that nothing is stored.
	 */
	const intentObservedAt = new Map<string, number>();
	/**
	 * By `pendingKey`: the refusals that deleted their own record while an earlier request with the key was
	 * still running, which may need the command for a retry. What a refusal forgets is forgotten once that
	 * request is settled, and not at all once it leaves an unresolved attempt. At most `MAX_RETIRED_KEYS`.
	 */
	const deferredRefusals = new Map<string, DeferredRefusal>();
	interface DeferredRefusal {
		/** The latest refused attempt, and the `mark()` up to which a save may be its own. */
		readonly order: number;
		readonly ownSaveMark: number;
		/** Taken just before the transition that deleted its record. */
		readonly clearedSince: Boundary;
		/** The `sequence` at which the store callback of that transition deleted it. */
		readonly deletedAt: number;
		/**
		 * A success found another key, and could not tell whether that was stored before or after the refusal
		 * deleted its record. Or a record with the key was found after that, or the store could not tell. Whoever
		 * forgets what the refusal left first asks whether nothing is stored. False once that was asked, and
		 * nothing found.
		 */
		verifyEmpty?: boolean;
		/** Once that was found: the `sequence` just before the store was asked. */
		confirmedAt?: number;
	}
	/**
	 * The last `MAX_RETIRED_KEYS` keys for which a success left a record stored, oldest first, by `pendingKey`:
	 * each with the `sequence` at which the store callback left that record, or at which the success heard of it
	 * when it has another key, or is not what the callback left. The store may confirm a refusal that deleted its
	 * record before then only later: that refusal needs `verifyEmpty` too.
	 */
	const otherKeySeenAt = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys the server, or the application's resolver, answered as applied, oldest
	 * first, by `pendingKey`: the applied attempt, with the strictest retry horizon known of the key. It is kept
	 * from before the store is asked to settle the attempt until nothing is awaited any more, also when no other
	 * attempt with the key is known by then, and longer while another one may need it. The server may forget the
	 * key that long after the first of them was sent, so the others must not be retried later than that. `order`
	 * is the latest of the applied attempts that an entry stands for: a release forgets the entries that are not
	 * later than itself. A key has more than one entry, in ascending `order`, only while a release that is not
	 * confirmed yet may end the earlier ones alone. Also forgotten once storage confirms that the key is no longer
	 * stored and nothing here needs it.
	 */
	const appliedHorizons = new Map<string, readonly AppliedHorizon[]>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys that a horizon was kept for, oldest first, by `pendingKey`, each with the
	 * `sequence` of that. A read of the store that started before then says nothing about that horizon.
	 */
	const horizonKeptAt = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys that storage confirmed as gone while nothing needed their horizons, oldest
	 * first, by `pendingKey`, each with the `sequence` up to which that counts. No attempt admitted by then
	 * needs a horizon any more, and a record seen before then is gone. An answer that arrives later, about an
	 * earlier attempt, neither takes such an attempt for one that does, nor brings its own horizon back.
	 */
	const horizonsClearedUpTo = new Map<string, number>();
	/**
	 * By `pendingKey`, for the same keys as `latestAdmitted`: the admissions whose record is not known to be gone
	 * for good, by `order`. One is only taken out once its own attempt was refused or settled and left nothing
	 * stored, once it was taken back, or once storage confirmed that nothing needs a horizon up to then, or a
	 * release was confirmed. However else an attempt ended, a peer may still bring its record back. `floor` is
	 * the latest of those that are not told apart any more (`MAX_UNCLEARED_ORDERS`), or 0.
	 */
	const unclearedAdmitted = new Map<string, { floor: number; readonly orders: Set<number> }>();
	interface AppliedHorizon {
		readonly record: IntentRecord;
		readonly order: number;
		/** The earliest of the applied attempts that the entry stands for: any later one may still need it. */
		readonly earliestOrder: number;
	}
	/**
	 * The last `MAX_RETIRED_KEYS` keys whose entries in `appliedHorizons` only stay because a registry that has
	 * not answered yet may have admitted the key again, oldest first, by `pendingKey`. See `forgetHeldHorizons`.
	 */
	const forgetHorizonsAfterHookless = new Map<string, HeldHorizons>();
	interface HeldHorizons extends DeferredHorizons {
		readonly intentId: string;
		readonly key: string;
	}
	/**
	 * When a registry of the application last threw, and may have stored a record that this runner was not told
	 * of: each a `sequence`, by as much as is known of that record. That is its `pendingKey`, its intent id
	 * alone, its key alone, or nothing. The last `MAX_RETIRED_KEYS` of each, oldest first. Whatever was confirmed
	 * as no longer stored before then may be stored again. See `noteUnreportedThrow`.
	 */
	const unreportedThrowByKey = new Map<string, number>();
	const unreportedThrowByIntent = new Map<string, number>();
	const unreportedThrowByRawKey = new Map<string, number>();
	let unreportedThrowAny = 0;
	/**
	 * When a registry of the application last threw and may have stored, or found, a record of an intent that
	 * only has a horizon here, because it may identify intents in its own way: by the `pendingKey` of that
	 * intent with the key that is known, and by its intent id alone when none is. The last `MAX_RETIRED_KEYS`
	 * of each, oldest first. Nothing tells that this intent was meant, so it only makes whoever would forget the
	 * horizon ask the store first. See `noteHorizonRecheck`.
	 */
	const horizonRecheckByKey = new Map<string, number>();
	const horizonRecheckByIntent = new Map<string, number>();
	/** As `unreportedThrowByIntent`, whatever is known of the key: that record may have replaced any other. */
	const unreportedThrowForIntent = new Map<string, number>();
	let unreportedThrowAnyIntent = 0;
	/**
	 * When such a registry last admitted nothing, and may have created the record that it answered, which a peer
	 * changed since: by the `pendingKey` of that record, and by its intent id. The last `MAX_RETIRED_KEYS` of
	 * each, oldest first. Most often it only found that record. See `noteUnreportedNonAdmitted`.
	 */
	const unreportedNonAdmittedByKey = new Map<string, number>();
	const unreportedNonAdmittedByIntent = new Map<string, number>();
	/**
	 * By `pendingKey`: the releases whose store call has not answered yet. `at` is the `sequence` at which the
	 * last run of the store callback deleted the record, or 0 while none did. The attempts up to there may be
	 * released, but that is not confirmed: what they bound is kept here and not written to the record of a
	 * later submission, which would keep it for good. That includes the deleted record itself (`horizon`).
	 */
	const pendingReleases = new Map<string, Set<PendingRelease>>();
	interface PendingRelease {
		at: number;
		/** The record that the last run deleted, with the `sequence` at which the release had read it. */
		horizon?: AppliedHorizon | undefined;
		/** Resolves once the store has answered or thrown, and never rejects. */
		readonly done: Promise<void>;
	}
	/**
	 * The last `MAX_RETIRED_KEYS` keys admitted here whose command was never saved in the application's
	 * store, because there was none or the attempt was stopped first, oldest first. What a store holds
	 * for the intent then belongs to another admission. Unlike a fault, a key stays here when its intent
	 * is settled while storage cannot be reached, because its record may still be found later. It is
	 * removed once storage confirms that the key is no longer stored, or once a command is saved for it.
	 */
	const unsavedKeys = new Set<string>();
	/**
	 * By `pendingKey`: the store callbacks that created a record whose command is not saved yet, each with a
	 * token of its own. Such a key counts as one of `unsavedKeys` until its admission has ended.
	 */
	const provisionalUnsaved = new Map<string, Set<symbol>>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys whose command was saved here, oldest first, by `pendingKey`, until
	 * it is deleted or storage confirms that the key is no longer stored. A later admission that repeats
	 * the key (a custom `newKey`) and is never saved does not make it count as never saved.
	 */
	const savedKeys = new Set<string>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys whose command was saved here, oldest first, by `pendingKey`, each with
	 * the highest `mark()` up to which a save was this runner's own. What was saved for the key later is
	 * another runner's. Forgotten once storage confirms that the key is no longer stored.
	 */
	const latestOwnSaveMark = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys settled or released here, oldest first, by `pendingKey`, each with
	 * the `sequence` of that. A preservation must not bring back an attempt whose `order` is lower.
	 */
	const settledKeys = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys released here, oldest first, by `pendingKey`, each with the `sequence`
	 * at which the store deleted the record. An applied attempt with a lower `order` bounds the retry window
	 * of no other one: whatever was submitted after the release is new. Apart from `settledKeys`, because an
	 * answer about another attempt with the key ends that one, but does not lift this bound.
	 */
	const releasedKeys = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys whose release here failed after its store callback deleted the record,
	 * oldest first, by `pendingKey`, each with the `sequence` of that delete. That nothing is stored then tells
	 * nothing about the attempts up to there, so `appliedHorizons` stays, until a later attempt with the key is
	 * settled and leaves nothing stored, or a later release is confirmed.
	 */
	const failedReleaseKeys = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys for which storage confirmed an unresolved record of a sent attempt,
	 * oldest first, by `pendingKey`, each with the `sequence` of that. An older answer that nothing is stored
	 * does not make the page or the application's store forget what that attempt needs for a retry.
	 */
	const restoredKeys = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` intents of which a submission here created the record from absence, oldest
	 * first, each with the latest `order`. Unlike `latestIntentAdmitted`, this is never taken back: a claim
	 * made before that is gone, also when the submission itself was undone since.
	 */
	const intentReplacedAt = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` intents whose fence is a record a peer changed, oldest first, each with
	 * the sent attempt that relied on that record before. The peer's record fences the intent, so nothing
	 * is faulted. Once this runner settles or releases it, the attempt needs a fence of its own again.
	 */
	const shadowedSent = new Map<string, { readonly peerKey: string; readonly sent: SentAttempt }>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys a release here asked the store to delete, oldest first, each
	 * with the `sequence` taken when that release had read the key as abandoned, before it asked for
	 * the acknowledgment. This is a boundary after an abandonment already confirmed in storage. It is
	 * not taken after the acknowledgment: while that is pending, another release may delete the key and
	 * a peer restore it, and a submission that saw it restored must stay later than the boundary. An
	 * `abandon` that started before the boundary but is answered later uses it to tell a submission
	 * that saw the key before it was abandoned from one that saw it restored.
	 */
	const releasedAt = new Map<string, number>();
	/**
	 * The last `MAX_RETIRED_KEYS` intents for which a transition here confirmed that nothing is stored,
	 * or that the key it abandoned was the only one stored, oldest first, each with the `sequence` taken
	 * just before that transition. A submission that started earlier and found an existing record adds
	 * nothing, even for a key this page never held.
	 */
	const intentSupersededAt = new Map<string, number>();
	/** Invitation ids already handed to the application. */
	const delivered = new Set<string>();

	function changed(scope: SharingScope, resource: SharingResource): void {
		try {
			options.onChanged?.(scope, resource);
		} catch {
			// A cache refresh hook never changes an outcome.
		}
	}

	/** Record `at` for `id` as the newest entry, never moving it backward, within the limit. */
	function mark(marks: Map<string, number>, id: string, at: number): void {
		const latest = Math.max(marks.get(id) ?? at, at);
		// Deleted first, so an id marked again becomes the newest.
		marks.delete(id);
		marks.set(id, latest);
		dropOldest(marks);
	}

	/**
	 * Add an admission at `order` to those `latest` holds for `id`. `unlink` removes it again, once: it returns
	 * the one before it, if any, when it was the latest until then. After `commit`, those before it are no
	 * longer kept.
	 */
	function linkAdmission(
		latest: Map<string, AdmissionNode>,
		id: string,
		order: number,
	): {
		readonly unlink: () => { readonly before: AdmissionNode | undefined } | undefined;
		readonly commit: () => void;
	} {
		let prev = latest.get(id);
		let next: AdmissionNode | undefined;
		// A registry of the application may tell of an admission only after a later one was noted.
		while (prev !== undefined && prev.order > order) {
			next = prev;
			prev = prev.prev;
		}
		const node: AdmissionNode = { order, prev, next, removed: false };
		if (prev !== undefined) prev.next = node;
		if (next !== undefined) next.prev = node;
		else {
			// Deleted first, so an id admitted again becomes the newest.
			latest.delete(id);
			latest.set(id, node);
			dropOldest(latest);
		}
		return {
			unlink: () => {
				if (node.removed) return undefined;
				node.removed = true;
				const { prev: before, next: after } = node;
				if (before !== undefined) before.next = after;
				if (after !== undefined) after.prev = before;
				node.prev = undefined;
				node.next = undefined;
				if (latest.get(id) !== node) return undefined;
				if (before === undefined) latest.delete(id);
				else latest.set(id, before);
				return { before };
			},
			commit: () => {
				if (node.prev === undefined) return;
				node.prev.next = undefined;
				node.prev = undefined;
			},
		};
	}

	/**
	 * The store created the record of a submission here at `order`. See `latestAdmitted`. `takeBack` is for
	 * an admission that turned out not to exist or was undone before it was sent: the key then stands for
	 * the latest one before it that was not taken back, unless a later one was noted since. Calling it again
	 * does nothing. `commit` is for one that is sent, or may be stored for good: it is never taken back, so
	 * the ones before it need not be kept.
	 */
	function noteAdmitted(
		intentId: string,
		idempotencyKey: string,
		order: number,
	): { readonly takeBack: () => void; readonly commit: () => void } {
		const id = pendingKey(intentId, idempotencyKey);
		const cancelled = cancelledUnsent.get(id);
		if (cancelled !== undefined && order > cancelled.order) cancelledUnsent.delete(id);
		const ofKey = linkAdmission(latestAdmitted, id, order);
		const ofIntent = linkAdmission(latestIntentAdmitted, intentId, order);
		noteUncleared(id, order);
		return {
			takeBack: () => {
				ofIntent.unlink();
				const unlinked = ofKey.unlink();
				unclearedAdmitted.get(id)?.orders.delete(order);
				if (!latestAdmitted.has(id)) unclearedAdmitted.delete(id);
				if (unlinked === undefined) return;
				const { before } = unlinked;
				// What the page holds for the key is that admission's too.
				const keys = commands.get(intentId)?.keys;
				const held = keys?.get(idempotencyKey);
				if (held === undefined || (held.admittedAt ?? 0) <= (before?.order ?? 0)) return;
				const { command, startedAt, addedAt } = held;
				const admittedAt = before === undefined ? {} : { admittedAt: before.order };
				keys?.set(idempotencyKey, { command, startedAt, addedAt, ...admittedAt });
			},
			commit: () => {
				ofIntent.commit();
				ofKey.commit();
			},
		};
	}

	/**
	 * Remember in `unclearedAdmitted` what was just added to `latestAdmitted`. Both keep the same keys in the same
	 * order, so the limit never drops one here that still counts as admitted there.
	 */
	function noteUncleared(id: string, order: number): void {
		const entry = unclearedAdmitted.get(id) ?? { floor: 0, orders: new Set<number>() };
		entry.orders.add(order);
		if (entry.orders.size > MAX_UNCLEARED_ORDERS) {
			const oldest = Math.min(...entry.orders);
			entry.orders.delete(oldest);
			entry.floor = Math.max(entry.floor, oldest);
		}
		// One that is told of only after a later one leaves its key where it is there, and so here.
		if (latestAdmitted.get(id)?.order === order) unclearedAdmitted.delete(id);
		unclearedAdmitted.set(id, entry);
		dropOldest(unclearedAdmitted);
	}

	/** The attempt that was admitted at `order` ended, and its own record is gone for good. */
	function markAdmittedCleared(intentId: string, idempotencyKey: string, order: number): void {
		unclearedAdmitted.get(pendingKey(intentId, idempotencyKey))?.orders.delete(order);
	}

	/** The same for every attempt with the key up to `upTo`. */
	function clearAdmittedUpTo(id: string, upTo: number): void {
		const entry = unclearedAdmitted.get(id);
		if (entry === undefined) return;
		if (entry.floor <= upTo) entry.floor = 0;
		for (const order of entry.orders) if (order <= upTo) entry.orders.delete(order);
	}

	/** Whether the record of an attempt that was admitted after `since` may still be brought back. */
	function hasUnclearedAdmittedSince(id: string, since: number): boolean {
		const entry = unclearedAdmitted.get(id);
		if (entry === undefined) return false;
		return entry.floor > since || [...entry.orders].some((order) => order > since);
	}

	/** Whether a submission here was admitted for this intent after `at`, with whatever key. */
	function admittedIntentSince(intentId: string, at: number): boolean {
		return (latestIntentAdmitted.get(intentId)?.order ?? 0) > at;
	}

	/** Whether a later submission here was admitted with this key after `at`. See `latestAdmitted`. */
	function admittedSince(intentId: string, idempotencyKey: string, at: number): boolean {
		return (latestAdmitted.get(pendingKey(intentId, idempotencyKey))?.order ?? 0) > at;
	}

	/**
	 * A `begin()` threw that may have stored a record without telling: for `intentId` and with `key`, as far as
	 * either is known. Called before that call stops counting as running.
	 */
	function noteUnreportedThrow(intentId: string | undefined, key: string | undefined): void {
		const at = ++sequence;
		if (intentId !== undefined && key !== undefined)
			mark(unreportedThrowByKey, pendingKey(intentId, key), at);
		else if (intentId !== undefined) mark(unreportedThrowByIntent, intentId, at);
		else if (key !== undefined) mark(unreportedThrowByRawKey, key, at);
		else unreportedThrowAny = at;
		if (intentId !== undefined) mark(unreportedThrowForIntent, intentId, at);
		else unreportedThrowAnyIntent = at;
	}

	/**
	 * A `begin()` admitted nothing, and may have created the record of `intentId` with `key` that it answered
	 * without telling. Called before that call stops counting as running.
	 */
	function noteUnreportedNonAdmitted(intentId: string, key: string): void {
		const at = ++sequence;
		mark(unreportedNonAdmittedByKey, pendingKey(intentId, key), at);
		mark(unreportedNonAdmittedByIntent, intentId, at);
	}

	/** Whether a call that threw may have stored a record of this intent with this key after `since`. */
	function hasUnreportedThrowSince(intentId: string, key: string, since: number): boolean {
		return (
			unreportedThrowAny > since ||
			(unreportedThrowByKey.get(pendingKey(intentId, key)) ?? 0) > since ||
			(unreportedThrowByIntent.get(intentId) ?? 0) > since ||
			(unreportedThrowByRawKey.get(key) ?? 0) > since
		);
	}

	/**
	 * A `begin()` threw, and may have stored or found a record of `intentId`, with `key` as far as that is known:
	 * see `horizonRecheckByKey`. Called before that call stops counting as running.
	 */
	function noteHorizonRecheck(intentId: string, key: string | undefined, at = ++sequence): void {
		if (key !== undefined) mark(horizonRecheckByKey, pendingKey(intentId, key), at);
		else mark(horizonRecheckByIntent, intentId, at);
	}

	/**
	 * Whether the store has to be asked again before the horizons of the key are forgotten, because a call threw
	 * after `since`. Only for that: whether a record may be deleted is up to `hasUnreportedThrowSince`.
	 */
	function hasHorizonRecheckSince(intentId: string, key: string, since: number): boolean {
		return (
			hasUnreportedThrowSince(intentId, key, since) ||
			(horizonRecheckByKey.get(pendingKey(intentId, key)) ?? 0) > since ||
			(horizonRecheckByIntent.get(intentId) ?? 0) > since
		);
	}

	/**
	 * The store holds a record of the intent with the key, or could not tell, as of `at`. Whatever was confirmed as no
	 * longer stored before then is not forgotten later, and a refusal that deleted its record before then no
	 * longer proves by itself that nothing is stored.
	 *
	 * `toldAt` is as of when that may hold the command again (`sameKeyToldAt`): never later than just before the
	 * store was asked, unless its callback told, because what was forgotten while it answered may be later than
	 * what it saw. `null` for an abandoned record, which can never be retried.
	 */
	function noteSameKeyRetained(
		intentId: string,
		idempotencyKey: string,
		at = ++sequence,
		toldAt: number | null = at,
	): void {
		markSameKeyRetained(intentId, idempotencyKey, at);
		mark(sameKeyHeardAt, pendingKey(intentId, idempotencyKey), at);
		if (toldAt !== null) mark(sameKeyToldAt, pendingKey(intentId, idempotencyKey), toldAt);
		const refusal = deferredRefusals.get(pendingKey(intentId, idempotencyKey));
		if (refusal !== undefined && at > emptySinceOf(refusal).observedEmptyAt)
			refusal.verifyEmpty = true;
	}

	/** `toldAt` of `noteSameKeyRetained` for `stored`, which the store holds, as of `at`. */
	const toldAtOf = (stored: IntentRecord, at: number): number | null =>
		stored.status === "abandoned" ? null : at;

	/** The store holds a record with another key than that of `id`, as of `at`. A refusal is then checked too. */
	function noteOtherKeySeen(id: string, at: number): void {
		mark(otherKeySeenAt, id, at);
		const refusal = deferredRefusals.get(id);
		if (refusal !== undefined && at > emptySinceOf(refusal).observedEmptyAt)
			refusal.verifyEmpty = true;
	}

	/** `noteSameKeyRetained`, for a read whose caller decides itself what becomes of the refusals. */
	function markSameKeyRetained(intentId: string, idempotencyKey: string, at: number): void {
		const id = pendingKey(intentId, idempotencyKey);
		mark(sameKeyRetainedAt, id, at);
		mark(intentObservedAt, intentId, at);
		const stillEmpty = (gone: ConfirmedGone | undefined): gone is ConfirmedGone =>
			gone !== undefined && at <= gone.observedEmptyAt;
		const pruned = ({ horizons, cleared }: DeferredHorizons): DeferredHorizons => ({
			...(stillEmpty(horizons) ? { horizons } : {}),
			...(stillEmpty(cleared) ? { cleared } : {}),
		});
		const deferred = forgetAfterSends.get(id);
		if (deferred !== undefined) {
			const { retire } = deferred;
			const left = { ...pruned(deferred), ...(stillEmpty(retire) ? { retire } : {}) };
			if (Object.keys(left).length === 0) forgetAfterSends.delete(id);
			else forgetAfterSends.set(id, left);
		}
		const held = forgetHorizonsAfterHookless.get(id);
		if (held !== undefined) {
			const left = pruned(held);
			if (Object.keys(left).length === 0) forgetHorizonsAfterHookless.delete(id);
			else forgetHorizonsAfterHookless.set(id, { intentId, key: idempotencyKey, ...left });
		}
	}

	/** Storage confirmed an unresolved record of a sent attempt with the key just now. See `restoredKeys`. */
	function markRestored(intentId: string, idempotencyKey: string): void {
		const at = ++sequence;
		mark(restoredKeys, pendingKey(intentId, idempotencyKey), at);
		mark(intentObservedAt, intentId, at);
	}

	/** The answer of `ask`, a store call about the key. When it throws, the store could not tell. */
	async function notingFailure<T>(
		intentId: string,
		idempotencyKey: string,
		ask: () => Promise<T>,
	): Promise<T> {
		const startedAt = ++sequence;
		try {
			return await ask();
		} catch (error) {
			noteSameKeyRetained(intentId, idempotencyKey, ++sequence, startedAt);
			throw error;
		}
	}

	/** Whether the store was found to hold the key, or could not tell, after `since`. */
	function retainedSince(id: string, since: number): boolean {
		return (sameKeyRetainedAt.get(id) ?? 0) > since;
	}

	/** The same, or whether an attempt with the key was restored here after `since`. */
	function foundSince(id: string, since: number): boolean {
		return retainedSince(id, since) || (restoredKeys.get(id) ?? 0) > since;
	}

	/**
	 * Whether something else found the key, got no answer about it, or restored it, since the read started that
	 * noted it itself as of `at`. As of now: that may be told only some steps after the read was.
	 */
	function foundBesides(
		id: string,
		{ readAt, at, retainedDuringRead }: Pick<StoredNow, "readAt" | "at" | "retainedDuringRead">,
	): boolean {
		return (
			retainedDuringRead ||
			(sameKeyHeardAt.get(id) ?? 0) > readAt ||
			(restoredKeys.get(id) ?? 0) > readAt ||
			retainedSince(id, at)
		);
	}

	/**
	 * As of when the command may be held again for a record that a store answer told of, or left open, when the
	 * store was asked at `readAt`: something else may have found or restored the key since. What was forgotten
	 * between the two is older than that. What the caller's own call found or failed to tell counts only as of
	 * before that call (`sameKeyToldAt`).
	 */
	function restoreAtFor(id: string, readAt: number): number {
		return Math.max(readAt, sameKeyToldAt.get(id) ?? 0, restoredKeys.get(id) ?? 0);
	}

	/** What the last run of a store callback left stored with the key, and when. */
	interface LeftRecord {
		/** 0 while the store never found the key. */
		askedAt: number;
		/** `undefined` when that run deleted the record. */
		left: string | undefined;
	}
	/**
	 * When `stored`, the answer of the store, was there: as of the callback when that left it so. Otherwise a
	 * peer wrote it before the store read it back, or it has another key, and only the answer tells.
	 */
	function seenAtOf(stored: IntentRecord, { askedAt, left }: LeftRecord): number {
		return serializeIntentRecord(stored) === left ? askedAt : ++sequence;
	}

	/**
	 * Note `stored`, the answer to a `transition` of `ownKey`: the key that it has is retained. When that is
	 * another one, the store no longer holds `ownKey`, which is noted too unless `markOtherKey` is false: the
	 * caller then does that, and decides itself what becomes of the refusals. `startedAt` is the `sequence` just
	 * before the store was asked. Returns when the record was seen, or 0 when nothing is stored.
	 */
	function noteTransitionRecord(
		intentId: string,
		ownKey: string,
		stored: IntentRecord | undefined,
		seen: LeftRecord,
		startedAt: number,
		markOtherKey = true,
	): number {
		if (stored === undefined) return 0;
		const own = stored.idempotencyKey === ownKey;
		const at = own ? seenAtOf(stored, seen) : ++sequence;
		const asLeft = own && serializeIntentRecord(stored) === seen.left;
		const toldAt = toldAtOf(stored, asLeft ? seen.askedAt : startedAt);
		noteSameKeyRetained(intentId, stored.idempotencyKey, at, toldAt);
		if (!own && markOtherKey) noteOtherKeySeen(pendingKey(intentId, ownKey), at);
		return at;
	}

	/** Whether a call that admitted nothing may have. */
	function hasUnreportedNonAdmittedSince(intentId: string, key: string, since: number): boolean {
		return (unreportedNonAdmittedByKey.get(pendingKey(intentId, key)) ?? 0) > since;
	}

	/** Whether either may have stored a record of this intent after `since`, with whatever key. */
	function hasPossibleHooklessReplaceSince(intentId: string, since: number): boolean {
		return (
			unreportedThrowAnyIntent > since ||
			(unreportedThrowForIntent.get(intentId) ?? 0) > since ||
			(unreportedNonAdmittedByIntent.get(intentId) ?? 0) > since
		);
	}

	/** Whether a release that is not confirmed yet may end the attempt with `earlier`, but not that with `later`. */
	function pendingReleaseBetween(id: string, earlier: number, later: number): boolean {
		for (const { at } of pendingReleases.get(id) ?? [])
			if (at > 0 && earlier <= at && at < later) return true;
		return false;
	}

	/** The releases that are not confirmed yet and may end the attempt with `order`. */
	function blockingReleasesFor(id: string, order: number): readonly PendingRelease[] {
		return [...(pendingReleases.get(id) ?? [])].filter(({ at }) => at > 0 && order <= at);
	}

	/**
	 * Whether there are any. What is stored may then be a later submission's, here or in another tab, and must
	 * not take the horizon of that attempt for good.
	 */
	function hasPendingReleaseFor(id: string, order: number): boolean {
		return pendingReleaseBetween(id, order, Number.POSITIVE_INFINITY);
	}

	/** Whether a release that is not confirmed yet has deleted the record: nothing stored proves nothing then. */
	function hasActivePendingRelease(id: string): boolean {
		return [...(pendingReleases.get(id) ?? [])].some(({ at }) => at > 0);
	}

	/** Whether a confirmed release ended the attempt with one of the two orders, but not the other. */
	function releasedBetween(id: string, one: number, other: number): boolean {
		const released = releasedKeys.get(id) ?? 0;
		return one <= released !== other <= released;
	}

	/** Keep `remembered` within the limit after one entry was added. */
	function dropOldest(remembered: Map<string, unknown> | Set<string>): void {
		if (remembered.size <= MAX_RETIRED_KEYS) return;
		const oldest = remembered.keys().next().value;
		if (oldest !== undefined) remembered.delete(oldest);
	}

	/**
	 * An authoritative answer, or a release, ended this admission. See `settledKeys`. `at` is the `sequence` up
	 * to which attempts with the key are settled, so that a later admission that repeats it is not:
	 * - for the server's answer, that taken just before the store was asked to delete the record, or just after
	 *   the `order` of the attempt when a later one with the key was admitted here by then, or may have been
	 *   by a registry that has not answered yet;
	 * - for a resolver's answer, when the attempt was observed, before the resolver was asked
	 *   (`observedBoundary`). For a faulted attempt that is just after its `order`;
	 * - for a confirmed release, when its store callback deleted the record (`releaseCommittedAt`). What it
	 *   deletes from the application's store counts only up to when it read the abandoned record
	 *   (`observedAbandoned`): what was saved since may be a later attempt's.
	 */
	function markSettled(intentId: string, idempotencyKey: string, at: number): void {
		mark(settledKeys, pendingKey(intentId, idempotencyKey), at);
	}

	function markRetired(intentId: string, idempotencyKey: string, at: number): void {
		mark(retiredKeys, pendingKey(intentId, idempotencyKey), at);
	}

	function markIntentSuperseded(intentId: string, at: number): void {
		mark(intentSupersededAt, intentId, at);
	}

	function markUnsaved(intentId: string, idempotencyKey: string): void {
		if (isSaved(intentId, idempotencyKey)) return;
		const id = pendingKey(intentId, idempotencyKey);
		// Deleted first, so a key added again becomes the newest.
		unsavedKeys.delete(id);
		unsavedKeys.add(id);
		dropOldest(unsavedKeys);
	}

	/** A custom `newKey` may repeat a key that was never saved before. For `saveMark`, see `latestOwnSaveMark`. */
	function markSaved(intentId: string, idempotencyKey: string, saveMark: number): void {
		const id = pendingKey(intentId, idempotencyKey);
		mark(latestOwnSaveMark, id, saveMark);
		unsavedKeys.delete(id);
		// Also what a call that lost the admission with the same key still remembers.
		provisionalUnsaved.delete(id);
		savedKeys.delete(id);
		savedKeys.add(id);
		dropOldest(savedKeys);
	}

	/** Whether a command saved for this key, by this admission or an earlier one, is still kept. */
	function isSaved(intentId: string, idempotencyKey: string): boolean {
		return (
			savedKeys.has(pendingKey(intentId, idempotencyKey)) ||
			retryCommands.hasSaved?.(intentId, idempotencyKey) === true
		);
	}

	/** Whether the command of this admission is not in the application's store, as far as known here. */
	function isUnsaved(intentId: string, idempotencyKey: string): boolean {
		const id = pendingKey(intentId, idempotencyKey);
		return unsavedKeys.has(id) || provisionalUnsaved.has(id);
	}

	/**
	 * Whether an attempt with this key is held here whose request is not running: one that was sent and has no
	 * fence of its own, also when it was handed to a submission with another key, or a submission not sent yet.
	 */
	function isHeldHere(intentId: string, idempotencyKey: string): boolean {
		const hasKey = (sent: SentAttempt | undefined): boolean =>
			sent?.record.intentId === intentId && sent.record.idempotencyKey === idempotencyKey;
		const hasLiveKey = (sent: SentAttempt | undefined): boolean =>
			hasKey(sent) && liveSent(sent) !== undefined;
		const id = pendingKey(intentId, idempotencyKey);
		const holdsKey = ({
			handedSent,
			history,
		}: FaultEntry | UnsentAdmission | CancelledUnsent | PendingHandoff): boolean => {
			if (hasLiveKey(handedSent?.get(id)) || hasLiveKey(history?.connectedSent)) return true;
			for (const edges of history?.preservedEdges.values() ?? [])
				for (const attempt of edges.values()) if (hasLiveKey(attempt)) return true;
			for (const merge of history?.unguardedMerges ?? []) if (hasLiveKey(merge.sent)) return true;
			return false;
		};
		const held = faulted.get(intentId);
		// A standalone fault can still bound a later admission resolved with the same key.
		if (
			(held?.undo === undefined ? hasKey(held) : hasLiveKey(held.fencedSent)) ||
			(held !== undefined && holdsKey(held)) ||
			hasLiveKey(shadowedSent.get(intentId)?.sent)
		)
			return true;
		for (const entry of unsentPending.values()) {
			if (entry.intentId === intentId && entry.key === idempotencyKey) return true;
			if (hasLiveKey(entry.fencedSent) || holdsKey(entry)) return true;
		}
		for (const entry of cancelledUnsent.values())
			if (hasLiveKey(entry.fencedSent) || holdsKey(entry)) return true;
		for (const entry of pendingOtherKey.values())
			if (hasLiveKey(entry.sent) || holdsKey(entry)) return true;
		return false;
	}

	/**
	 * Storage confirmed at `gone` that this admission is no longer stored: forget what is remembered of its
	 * saves, unless another one with the same key still needs it. That is one whose request is running, or that
	 * `isHeldHere`. With `settlingOwnSend`, one of the running requests is the caller's own. Nothing is forgotten
	 * either when a later one was admitted since `confirmedAt`, which may be long before storage was asked, or
	 * when a record with the key was found or restored since. `forgetHorizonsIfGone` decides by itself whether
	 * the horizons of the key are forgotten too.
	 */
	function retireUnsavedAdmission(
		intentId: string,
		idempotencyKey: string,
		gone: ConfirmedGone,
		settlingOwnSend: boolean,
	): void {
		const id = pendingKey(intentId, idempotencyKey);
		if (neededAfter(intentId, idempotencyKey, gone, settlingOwnSend, "retire")) return;
		// What waits for the running requests to forget the horizons has a confirmation of its own.
		const { retire: _, ...left } = forgetAfterSends.get(id) ?? {};
		if (Object.keys(left).length === 0) forgetAfterSends.delete(id);
		else forgetAfterSends.set(id, left);
		unsavedKeys.delete(id);
		provisionalUnsaved.delete(id);
		savedKeys.delete(id);
		latestOwnSaveMark.delete(id);
		retryCommands.retireAdmission?.(intentId, idempotencyKey);
	}

	/**
	 * The same for the horizons of the key, as of now: what was confirmed at `gone` may be long ago, and whatever
	 * started since may need them. They also stay when a registry may have stored a record since then that it did
	 * not tell of. While one has not answered yet, they are held for it. When one threw, the store is asked
	 * again, and what is returned resolves once that has ended.
	 *
	 * With `recordCleared`, `horizonsClearedUpTo` remembers that nothing needs them, also when there are none: an
	 * earlier attempt with the key may only be resolved later. Not for a key that another one only replaced.
	 */
	function forgetHorizonsIfGone(
		intentId: string,
		idempotencyKey: string,
		gone: ConfirmedGone,
		settlingOwnSend: boolean,
		recordCleared = true,
	): Promise<void> | undefined {
		const id = pendingKey(intentId, idempotencyKey);
		const hasHorizon = appliedHorizons.has(id);
		if (!hasHorizon && !recordCleared) return undefined;
		const slot = recordCleared ? "cleared" : "horizons";
		if (neededAfter(intentId, idempotencyKey, gone, settlingOwnSend, slot)) return undefined;
		const { confirmedAt, observedEmptyAt } = gone;
		const emptyAt = Math.max(confirmedAt, gone.emptyAt);
		if (
			failedReleaseKeys.has(id) ||
			hasUnreportedNonAdmittedSince(intentId, idempotencyKey, emptyAt)
		)
			return undefined;
		const confirmed = { confirmedAt, emptyAt, observedEmptyAt };
		if (hasPendingHorizonBegin(intentId)) {
			// A call that has not answered yet may have admitted the key again, or found it. Also when another one threw:
			// the store is asked about that once this one has answered.
			if (hasHorizon) holdHorizons(intentId, idempotencyKey, slot, confirmed);
			return undefined;
		}
		// That another key replaced this one does not take the place of a confirmation that nothing was stored.
		const { cleared } = forgetHorizonsAfterHookless.get(id) ?? {};
		if (recordCleared || cleared === undefined) forgetHorizonsAfterHookless.delete(id);
		else forgetHorizonsAfterHookless.set(id, { intentId, key: idempotencyKey, cleared });
		// It may have thrown before storage was asked, or before it wrote anything.
		if (hasHorizonRecheckSince(intentId, idempotencyKey, emptyAt)) {
			const held = { intentId, key: idempotencyKey, [slot]: confirmed };
			return hasHorizon ? forgetHeldIfEmpty([[id, held]], settlingOwnSend) : undefined;
		}
		if (recordCleared) markHorizonsCleared(id, emptyAt);
		if (hasHorizon) forgetHorizons(id, recordCleared);
		return undefined;
	}

	/** See `horizonsClearedUpTo`. While a release is not confirmed, that nothing is stored proves nothing. */
	function markHorizonsCleared(id: string, upTo: number): void {
		if (hasActivePendingRelease(id)) return;
		mark(horizonsClearedUpTo, id, upTo);
		clearAdmittedUpTo(id, upTo);
	}

	/**
	 * Whether another attempt with the key may still need what is remembered of it, although storage confirmed at
	 * `gone` that it is no longer stored. When only running requests do, it is forgotten once they have ended:
	 * `slot` tells what of it.
	 */
	function neededAfter(
		intentId: string,
		idempotencyKey: string,
		{ confirmedAt, emptyAt, observedEmptyAt }: ConfirmedGone,
		settlingOwnSend: boolean,
		slot: keyof DeferredGone,
	): boolean {
		const id = pendingKey(intentId, idempotencyKey);
		if (admittedSince(intentId, idempotencyKey, confirmedAt)) return true;
		if (foundSince(id, observedEmptyAt)) return true;
		if ((sendingKeys.get(id) ?? 0) > (settlingOwnSend ? 1 : 0)) {
			forgetOnceSent(id, slot, {
				confirmedAt,
				emptyAt: Math.max(confirmedAt, emptyAt),
				observedEmptyAt,
			});
			return true;
		}
		return isHeldHere(intentId, idempotencyKey);
	}

	/**
	 * Both `retireUnsavedAdmission` and `forgetHorizonsIfGone`, with nothing awaited in between. While only running
	 * requests need them, each waits for those by itself.
	 */
	function forgetUnsaved(
		intentId: string,
		idempotencyKey: string,
		gone: ConfirmedGone,
		settlingOwnSend = false,
	): Promise<void> | undefined {
		retireUnsavedAdmission(intentId, idempotencyKey, gone, settlingOwnSend);
		return forgetHorizonsIfGone(intentId, idempotencyKey, gone, settlingOwnSend);
	}

	/**
	 * The store answered that it holds another key, or nothing, in the place of this one, for a call that started
	 * just after `before`, and the caller has not forgotten the horizons of the key with its command: forget them
	 * now, unless something needs them. Not when a record with the key was found since `before`: the
	 * answer may be older than that, and whoever wrote that record may bring it back in the place of the other
	 * one. `askedAt` is later than `before` when the store was asked again. An attempt with the key that was
	 * admitted after `confirmedAt` needs them, whatever became of it, because its record may be brought back too:
	 * unless storage has confirmed since that nothing is stored, and nothing needed them (`horizonsClearedUpTo`).
	 */
	function forgetReplacedHorizons(
		intentId: string,
		idempotencyKey: string,
		confirmedAt: number,
		before: number,
		settlingOwnSend: boolean,
		askedAt = before,
	): Promise<void> | undefined {
		const id = pendingKey(intentId, idempotencyKey);
		const upTo = Math.max(confirmedAt, horizonsClearedUpTo.get(id) ?? 0);
		const gone = { confirmedAt: upTo, emptyAt: askedAt, observedEmptyAt: before };
		return forgetHorizonsIfGone(intentId, idempotencyKey, gone, settlingOwnSend, false);
	}

	/** The later of two confirmations about one key, never moving any value backward. */
	const laterGone = (earlier: ConfirmedGone | undefined, gone: ConfirmedGone): ConfirmedGone => ({
		confirmedAt: Math.max(earlier?.confirmedAt ?? 0, gone.confirmedAt),
		emptyAt: Math.max(earlier?.emptyAt ?? 0, gone.emptyAt),
		observedEmptyAt: Math.max(earlier?.observedEmptyAt ?? 0, gone.observedEmptyAt),
	});

	/** Forget the horizons of a key once every registry that may have admitted it again has answered. */
	function holdHorizons(
		intentId: string,
		key: string,
		slot: keyof DeferredHorizons,
		gone: ConfirmedGone,
	): void {
		const id = pendingKey(intentId, key);
		const earlier = forgetHorizonsAfterHookless.get(id);
		// Deleted first, so a key added again becomes the newest.
		forgetHorizonsAfterHookless.delete(id);
		forgetHorizonsAfterHookless.set(id, {
			...earlier,
			intentId,
			key,
			[slot]: laterGone(earlier?.[slot], gone),
		});
		dropOldest(forgetHorizonsAfterHookless);
	}

	/** Forget what `slot` tells of a key once the last request with it has ended. See `forgetAfterSends`. */
	function forgetOnceSent(id: string, slot: keyof DeferredGone, gone: ConfirmedGone): void {
		const earlier = forgetAfterSends.get(id);
		// Deleted first, so a key added again becomes the newest.
		forgetAfterSends.delete(id);
		forgetAfterSends.set(id, { ...earlier, [slot]: laterGone(earlier?.[slot], gone) });
		dropOldest(forgetAfterSends);
	}

	/** `beginUnsaved` of `KeyedRetryCommandStore`, for this runner and for the store it was given. */
	function beginUnsaved(
		intentId: string,
		idempotencyKey: string,
	): (mayHaveCommitted: boolean) => void {
		if (isSaved(intentId, idempotencyKey)) return () => undefined;
		const id = pendingKey(intentId, idempotencyKey);
		const token = Symbol();
		const tokens = provisionalUnsaved.get(id) ?? new Set<symbol>();
		provisionalUnsaved.set(id, tokens);
		tokens.add(token);
		const endStored = retryCommands.beginUnsaved?.(intentId, idempotencyKey);
		let ended = false;
		return (mayHaveCommitted) => {
			if (ended) return;
			ended = true;
			// Another set, or none: the admission was settled since, and there is nothing left to remember.
			if (provisionalUnsaved.get(id) === tokens) {
				tokens.delete(token);
				if (tokens.size === 0) provisionalUnsaved.delete(id);
				if (mayHaveCommitted) {
					markUnsaved(intentId, idempotencyKey);
					if (endStored === undefined) retryCommands.recordUnsaved?.(intentId, idempotencyKey);
				}
			}
			endStored?.(mayHaveCommitted);
		};
	}

	/**
	 * Hold `command` for `idempotencyKey`, the key the store reported to a submission. `startedAt` is
	 * the `sequence` taken just before that submission asked the store. Does nothing when the key was
	 * retired, or the intent's earlier records superseded, as of a later point: the answer may then be
	 * out of date. A key this very submission `admitted` is new, so an earlier record being superseded
	 * meanwhile does not matter; `admittedOrder` is when the store created that record, or when the registry
	 * answered, if it did not tell. Only an admission retired as of a later point than that is then out of
	 * date: an earlier one that had the same key may have been retired while the store was answering. That also
	 * holds for a record that this submission created and a peer changed before the store answered. Seeing an
	 * existing record again
	 * never changes when its key was admitted, and an answer that arrives late never makes that earlier.
	 * Other keys last added before `startedAt` are superseded and retired; keys added while the store was
	 * answering stay. Without `supersedeOthers`, all of them do: the store did not tell that they are gone.
	 */
	function rememberCommand(
		intentId: string,
		idempotencyKey: string,
		command: ProjectedCommand,
		startedAt: number,
		admitted: boolean,
		admittedOrder?: number,
		supersedeOthers = true,
	): void {
		const id = pendingKey(intentId, idempotencyKey);
		if (admitted && admittedOrder !== undefined) {
			if ((retiredAdmittedBefore.get(id) ?? 0) >= admittedOrder) return;
		} else if ((retiredKeys.get(id) ?? startedAt) > startedAt) return;
		if (!admitted && (intentSupersededAt.get(intentId) ?? startedAt) > startedAt) return;
		const addedAt = ++sequence;
		const existing = commands.get(intentId);
		const previous = existing?.keys.get(idempotencyKey);
		const admittedAt = admitted
			? Math.max(previous?.admittedAt ?? 0, admittedOrder ?? addedAt)
			: previous?.admittedAt;
		const stale =
			previous !== undefined &&
			(admitted
				? previous.admittedAt !== undefined &&
					admittedOrder !== undefined &&
					previous.admittedAt > admittedOrder
				: (previous.admittedAt ?? 0) > startedAt || previous.startedAt > startedAt);
		const entry: HeldKey = {
			command: stale ? previous.command : command,
			startedAt: Math.max(previous?.startedAt ?? startedAt, startedAt),
			addedAt,
			...(admittedAt === undefined ? {} : { admittedAt }),
		};
		if (existing === undefined) {
			commands.set(intentId, { keys: new Map([[idempotencyKey, entry]]) });
			return;
		}
		if (supersedeOthers)
			retireSuperseded(intentId, existing.keys, idempotencyKey, startedAt, false);
		existing.keys.set(idempotencyKey, entry);
	}

	/**
	 * Hold `command` again for the key and revision of `expected`, once the store has answered that
	 * `stored` is the intent's record. `startedAt` is the `sequence` taken just before it was asked, so an
	 * attempt settled or superseded since stays forgotten. An abandoned intent can never be retried. For
	 * `supersedeOthers`, see `rememberCommand`.
	 */
	function rememberRestored(
		stored: IntentRecord,
		expected: IntentRecord,
		command: ProjectedCommand | undefined,
		startedAt: number,
		supersedeOthers = true,
	): void {
		if (
			command === undefined ||
			stored.idempotencyKey !== expected.idempotencyKey ||
			stored.revisionDigest !== expected.revisionDigest
		)
			return;
		if (stored.status === "abandoned") return;
		rememberCommand(
			stored.intentId,
			stored.idempotencyKey,
			command,
			startedAt,
			false,
			undefined,
			supersedeOthers,
		);
	}

	/**
	 * Drop every key other than `idempotencyKey` last added before `before`, the `sequence` taken just
	 * before the store call that showed it is no longer stored. When `clearing`, also drop a key added
	 * since then by a submission that started before `before` and only saw an existing record: that
	 * answer may be out of date. A key admitted here since `before` is new and stays. Dropped keys are
	 * retired as of `before`, not now, so a submission that started after it can still add a key that
	 * was restored while the store was answering. When `clearing`, a key that the store was found to hold after
	 * `observedEmptyAt`, when it was not stored, or that was restored here since, stays too: a retry of that
	 * record needs the command.
	 */
	function retireSuperseded(
		intentId: string,
		keys: Map<string, HeldKey>,
		idempotencyKey: string,
		before: number,
		clearing: boolean,
		observedEmptyAt?: number,
	): void {
		for (const [otherKey, entry] of keys) {
			if (otherKey === idempotencyKey) continue;
			if (staysHeld(intentId, otherKey, entry, before, clearing, observedEmptyAt)) continue;
			keys.delete(otherKey);
			markRetired(intentId, otherKey, before);
		}
	}

	/** Whether `retireSuperseded` keeps this other key. */
	function staysHeld(
		intentId: string,
		otherKey: string,
		entry: HeldKey,
		before: number,
		clearing: boolean,
		observedEmptyAt: number | undefined,
	): boolean {
		const otherId = pendingKey(intentId, otherKey);
		if (clearing && observedEmptyAt !== undefined && foundSince(otherId, observedEmptyAt))
			return true;
		const staleDuringClear =
			clearing && entry.startedAt < before && (entry.admittedAt ?? 0) <= before;
		return entry.addedAt > before && !staleDuringClear;
	}

	/** Whether `retireKey` keeps the key itself, held as `own`. */
	function keepsOwn(
		own: HeldKey | undefined,
		keepOwnSince: number | undefined,
		admittedAfter: number | undefined,
	): boolean {
		return (
			own !== undefined &&
			((keepOwnSince !== undefined && own.startedAt >= keepOwnSince) ||
				(admittedAfter !== undefined && (own.admittedAt ?? 0) > admittedAfter))
		);
	}

	/** Whether the page would hold the command for no key after `retireKey` with the same arguments. */
	function wouldRetireAll(
		intentId: string,
		idempotencyKey: string,
		supersededBefore: number | undefined,
		keepOwnSince: number | undefined,
		admittedAfter: number | undefined,
		observedEmptyAt: number | undefined,
	): boolean {
		return [...(commands.get(intentId)?.keys ?? [])].every(([key, entry]) =>
			key === idempotencyKey
				? !keepsOwn(entry, keepOwnSince, admittedAfter)
				: supersededBefore !== undefined &&
					!staysHeld(intentId, key, entry, supersededBefore, true, observedEmptyAt),
		);
	}

	/**
	 * Stop holding the intent's command for `idempotencyKey`. Submissions that started before now
	 * cannot add the key again while it is one of the last `MAX_RETIRED_KEYS` retired; later ones can.
	 * `supersededBefore` is the `sequence` taken just before a transition that confirmed this key was
	 * the stored one, or confirmed nothing is stored: every other key is then retired as of that point,
	 * unless it was admitted here, or seen by a submission that started, since then. With
	 * `keepOwnSince`, the key itself is retired as of that point instead of now, and stays held when a
	 * submission that started since then saw it. It also stays held when it was admitted here after
	 * `keepOwnAdmittedAfter` (by default `supersededBefore`): a custom `newKey` repeated it, and the answer
	 * is about the earlier attempt. `observedEmptyAt` is that of `retireSuperseded`. True when the command is
	 * held for no key.
	 */
	function retireKey(
		intentId: string,
		idempotencyKey: string,
		supersededBefore?: number,
		keepOwnSince?: number,
		keepOwnAdmittedAfter?: number,
		observedEmptyAt?: number,
	): boolean {
		markRetired(intentId, idempotencyKey, keepOwnSince ?? ++sequence);
		const admittedAfter = keepOwnAdmittedAfter ?? supersededBefore;
		mark(retiredAdmittedBefore, pendingKey(intentId, idempotencyKey), admittedAfter ?? ++sequence);
		const held = commands.get(intentId);
		if (held !== undefined) {
			if (!keepsOwn(held.keys.get(idempotencyKey), keepOwnSince, admittedAfter))
				held.keys.delete(idempotencyKey);
			if (supersededBefore !== undefined) {
				retireSuperseded(
					intentId,
					held.keys,
					idempotencyKey,
					supersededBefore,
					true,
					observedEmptyAt,
				);
			}
			if (held.keys.size === 0) commands.delete(intentId);
		}
		return !commands.has(intentId);
	}

	/** A point just before a store call: what happened here before it, and what was saved before it. */
	interface Boundary {
		readonly sequence: number;
		readonly saveMark: number;
	}
	function boundary(): Boundary {
		return { sequence: ++sequence, saveMark: retryCommands.mark() };
	}
	/**
	 * Up to where what was done with the key is about the attempt with `order`, whose own save was no later
	 * than `ownSaveMark`. Without a later admission here that is `before`, taken just before the store is
	 * asked. With one, only what is no later than the attempt is. The save is told apart in either case: the
	 * runner of another `client` may have admitted the key again and saved its command since. A registry that
	 * has not answered yet may have made a later admission too, which is noted only once it does.
	 */
	function ownCutoffOf(
		intentId: string,
		idempotencyKey: string,
		order: number,
		ownSaveMark: number | undefined,
		before: Boundary,
	): Boundary {
		const mayHaveNewer =
			admittedSince(intentId, idempotencyKey, order) || hasPendingHooklessBegin(intentId);
		return {
			sequence: mayHaveNewer ? order + 1 : before.sequence,
			saveMark: ownSaveMark ?? before.saveMark,
		};
	}
	/**
	 * `keepOwnSince` of `retireKey` for that cutoff: with an admission of the key later than `order`, the key is
	 * retired only up to the cutoff, so that the later one, restored meanwhile, still gets its command back. Not
	 * when a registry only may have made one that it has not answered yet: whoever saw the key until now saw
	 * the attempt that has ended, and that registry's answer adds the command by itself.
	 */
	const keepOwnSinceOf = (
		intentId: string,
		idempotencyKey: string,
		order: number,
		ownCutoff: Boundary,
		before: Boundary,
	): number | undefined =>
		admittedSince(intentId, idempotencyKey, order) && ownCutoff.sequence < before.sequence
			? ownCutoff.sequence
			: undefined;
	/** Whether an unresolved record with this key is stored: a retry of it may still need its command. */
	const survives = (stored: IntentRecord | undefined, idempotencyKey: string): boolean =>
		stored?.idempotencyKey === idempotencyKey && stored.status !== "abandoned";

	/**
	 * Retire `idempotencyKey` (see `retireKey` for `keepOwnSince`). `clearedSince` is the `boundary()`
	 * taken just before the caller's transition, given only when that transition confirmed nothing is
	 * stored, whether it deleted the record or found it already gone: the intent is marked superseded
	 * as of that point, and its other keys are retired as `retireKey` describes for `supersededBefore`.
	 * The application's stored copy is per intent, not per key. It is kept when this page still holds
	 * the command for a key, or when `deleteRetryStore` is false because the caller's own committed
	 * transition reported another record in storage. It is also kept, however the intent ended, when the
	 * command was never saved for this key (`isUnsaved`), and while a sent attempt of the intent is
	 * faulted here, which includes one that only the record cleared now stood for (`promoteShadowed`). A
	 * record a peer writes after that transition is not seen, and neither is one in storage that could not
	 * be read. The caller ends the fault of `idempotencyKey` first.
	 *
	 * `keepOwnBefore` is the `boundary()` up to which the answer counts for `idempotencyKey` itself, by
	 * default `clearedSince`. A later admission that repeats the key keeps its command, in the page and in
	 * the application's store, and what is remembered of it. `settlingOwnSend` is that of `forgetUnsaved`.
	 *
	 * `observed` tells more exactly than `clearedSince` when nothing was stored. When a record with the key was
	 * found after that, or the store could not tell, nothing is forgotten at all, also not in the page: a retry
	 * of that record needs the command, and it may be what fences a sent attempt. When one with another key held
	 * here was found, the command stays for that key.
	 *
	 * When the key of that one is not held here, because another tab admitted it, the store is asked again before
	 * anything is forgotten, and once more whenever something was found during a read that then no longer tells.
	 * What is stored by then decides: see `Forgotten`. Once nothing is, the delete of the saved copy starts at
	 * once, with nothing awaited since that answer: a call that waits meanwhile may find another record. The copy
	 * stays when a submission here was admitted, the page holds the command again, or a sent attempt lost its
	 * fence or relies on a peer's record since. `stillFree` tells whether nothing else that the caller knows of
	 * needs it.
	 *
	 * With `clearedSince`, the horizons of the key are forgotten last, once the application's store has deleted
	 * the saved copy, and only when nothing needs them by then (`forgetHorizonsIfGone`): a submission may repeat
	 * the key during any of these waits, and may be retried before they end. Without `forgetHorizons`, they stay,
	 * and nothing is remembered of them either: that a submission which was never sent is gone tells nothing about
	 * an earlier attempt with the key.
	 */
	async function forgetCommand(
		intentId: string,
		idempotencyKey: string,
		deleteRetryStore = true,
		clearedSince?: Boundary,
		keepOwnSince?: number,
		keepOwnBefore?: Boundary,
		settlingOwnSend = false,
		observed?: EmptySince,
		stillFree: () => boolean = () => true,
		forgetHorizons = true,
	): Promise<Forgotten> {
		const id = pendingKey(intentId, idempotencyKey);
		const observedEmptyAt = observed?.observedEmptyAt ?? clearedSince?.sequence;
		if (observedEmptyAt !== undefined && retainedSince(id, observedEmptyAt))
			return { kind: "skipped" };
		const ownBefore = keepOwnBefore ?? clearedSince;
		/** Whether the saved copy may be deleted once the page holds the command for no key. */
		const deletable = (): boolean =>
			deleteRetryStore &&
			sentOf(faulted.get(intentId)) === undefined &&
			liveSent(shadowedSent.get(intentId)?.sent) === undefined &&
			!isUnsaved(intentId, idempotencyKey) &&
			retryCommands.hasDeleteStore(intentId, idempotencyKey);
		/**
		 * Everything starts before the first wait. `askedAt` is the `sequence` just before the store was asked
		 * again: the key was not stored then, whoever saw it before. A submission that was admitted with the key
		 * since then still gets its command back when it is restored. So does one admitted before then, but after
		 * the attempt that this is about: its preservation may have started before the store was asked, so the key
		 * is not retired up to there.
		 */
		const forget = async (mayDelete: boolean, askedAt?: number): Promise<void> => {
			const emptyFrom = askedAt ?? observedEmptyAt;
			if (clearedSince !== undefined) {
				markIntentSuperseded(intentId, clearedSince.sequence);
				promoteShadowed(intentId, idempotencyKey);
			}
			const hasNewerOwn =
				ownBefore !== undefined && admittedSince(intentId, idempotencyKey, ownBefore.sequence);
			const retiredAt = hasNewerOwn
				? (keepOwnSince ?? ownBefore.sequence)
				: keepOwnSince !== undefined
					? Math.max(keepOwnSince, askedAt ?? 0)
					: askedAt !== undefined && admittedSince(intentId, idempotencyKey, askedAt)
						? askedAt
						: undefined;
			const empty = retireKey(
				intentId,
				idempotencyKey,
				clearedSince?.sequence,
				retiredAt,
				ownBefore?.sequence,
				emptyFrom,
			);
			const keptOwn = commands.get(intentId)?.keys.has(idempotencyKey) === true;
			let deleting: Promise<unknown> | undefined;
			if (mayDelete && empty && deletable()) {
				deleting = contained(() =>
					retryCommands.delete(
						intentId,
						idempotencyKey,
						clearedSince?.saveMark,
						ownBefore?.saveMark,
					),
				);
				savedKeys.delete(id);
			}
			const gone =
				clearedSince === undefined || keptOwn
					? undefined
					: {
							confirmedAt: (ownBefore ?? clearedSince).sequence,
							emptyAt: Math.max(clearedSince.sequence, observed?.emptyAt ?? 0, askedAt ?? 0),
							observedEmptyAt: emptyFrom ?? clearedSince.sequence,
						};
			// Before the delete is awaited, because the next admission may record its own meanwhile.
			if (gone !== undefined)
				retireUnsavedAdmission(intentId, idempotencyKey, gone, settlingOwnSend);
			if (deleting !== undefined) await deleting;
			// Only after that, because an attempt that repeats the key meanwhile needs the horizons. That a request
			// with the key ends during the delete does not forget them either: they wait for it only from now on.
			if (gone === undefined || !forgetHorizons) return;
			const forgetting = forgetHorizonsIfGone(intentId, idempotencyKey, gone, settlingOwnSend);
			if (forgetting !== undefined) await forgetting;
		};
		if (
			observedEmptyAt === undefined ||
			(intentObservedAt.get(intentId) ?? 0) <= observedEmptyAt ||
			!deletable() ||
			!wouldRetireAll(
				intentId,
				idempotencyKey,
				clearedSince?.sequence,
				keepOwnSince,
				ownBefore?.sequence,
				observedEmptyAt,
			)
		) {
			await forget(true);
			return { kind: "done" };
		}
		/**
		 * Whether something else found or restored the key itself during the last read, which is repeated for that.
		 * Not any more once a later one found it gone.
		 */
		let ownObserved = false;
		for (;;) {
			const { found, record, ...asked } = await readStoredNow(intentId, idempotencyKey);
			const { at, readAt, retainedDuringRead } = asked;
			if (found !== "nothing") dropDisprovedRefusal(id, at);
			if (found === "no_answer") {
				// The failed read notes the key too, and that is no observation.
				const observedNow =
					ownObserved ||
					(foundBesides(id, { readAt, at, retainedDuringRead }) &&
						!admittedSince(intentId, idempotencyKey, readAt));
				return { kind: "no_answer", ownObserved: observedNow, ...asked };
			}
			if (found === "same_key") return { kind: "same_key", record, ...asked };
			// The key may have been stored only after the store had looked. Not when a submission here did that:
			// what it needs is told apart by its `order`.
			if (foundSince(id, readAt) && !admittedSince(intentId, idempotencyKey, readAt)) {
				ownObserved = true;
				continue;
			}
			if (found === "other_key") {
				await forget(false, readAt);
				return { kind: "kept_saved" };
			}
			const replaced = admittedIntentSince(intentId, readAt);
			if ((intentObservedAt.get(intentId) ?? 0) > readAt && !replaced) {
				ownObserved = false;
				continue;
			}
			await forget(!replaced && stillFree(), readAt);
			return { kind: "done" };
		}
	}

	/** What became of the command in `forgetCommand`. */
	type Forgotten =
		| {
				readonly kind:
					/** The key was forgotten, and the saved copy deleted unless something needs it. */
					| "done"
					/** A record with the key was found before, or the store could not tell: nothing was forgotten. */
					| "skipped"
					/** It was asked again and holds another key: only the saved copy, which that may need, stays. */
					| "kept_saved";
		  }
		/**
		 * It was asked again just after `readAt`, and gave no answer: nothing was forgotten. `ownObserved` when
		 * something else found or restored the key itself while it was asked, and not only another key. The caller
		 * asks `ownObservedOnNoAnswer`. The rest is that of `StoredNow`.
		 */
		| ({
				readonly kind: "no_answer";
				readonly ownObserved: boolean;
		  } & AskedNow)
		/**
		 * It was asked again just after `readAt`, and holds a record with the key: nothing was forgotten. The rest
		 * is that of `StoredNow`.
		 */
		| ({
				readonly kind: "same_key";
				readonly record: IntentRecord | undefined;
		  } & AskedNow);
	type AskedNow = Pick<StoredNow, "readAt" | "at" | "retainedDuringRead">;

	/**
	 * Whether something else found or restored the key itself since the store was asked, which gave no answer. As
	 * of now: a listing may be answered before the caller hears of that. Not when a submission here did that.
	 */
	function ownObservedOnNoAnswer(
		id: string,
		intentId: string,
		idempotencyKey: string,
		forgotten: Extract<Forgotten, { readonly kind: "no_answer" }>,
	): boolean {
		return (
			forgotten.ownObserved ||
			(foundBesides(id, forgotten) && !admittedSince(intentId, idempotencyKey, forgotten.readAt))
		);
	}

	/**
	 * Whether a record with the key that a read told of, or left open, still needs the horizons of the key. Not
	 * when the store has confirmed since that nothing is stored, and nothing needed them, unless the key was found
	 * or restored after that. The caller hears of the read, which started at `readAt`, only some steps after the
	 * store was asked. Whatever else found the key counts as of when that started (`restoreAtFor`): two reads that
	 * overlap and both started before the confirmation do not count for each other.
	 */
	function stillNeedsHorizon(id: string, readAt: number): boolean {
		return restoreAtFor(id, readAt) > (horizonsClearedUpTo.get(id) ?? 0);
	}

	/** The later of two observations that nothing is stored. */
	const laterEmpty = (one: EmptySince, other: EmptySince): EmptySince => ({
		emptyAt: Math.max(one.emptyAt, other.emptyAt),
		observedEmptyAt: Math.max(one.observedEmptyAt, other.observedEmptyAt),
	});

	/** When nothing was stored any more, as far as `refusal` tells: it deleted its record, or the store was asked. */
	function emptySinceOf({ clearedSince, deletedAt, confirmedAt = 0 }: DeferredRefusal): EmptySince {
		return {
			emptyAt: Math.max(clearedSince.sequence, confirmedAt),
			observedEmptyAt: Math.max(deletedAt, confirmedAt),
		};
	}

	/**
	 * What a refusal that deleted its own record left to forget. It covers what was saved up to `saveMark`.
	 * See `deferredRefusals`.
	 */
	function forgetRefused(
		intentId: string,
		idempotencyKey: string,
		refusal: DeferredRefusal,
		saveMark: number,
		settlingOwnSend = false,
	): Promise<Forgotten> {
		const { clearedSince } = refusal;
		const cutoff = { sequence: clearedSince.sequence, saveMark };
		return forgetCommand(
			intentId,
			idempotencyKey,
			true,
			clearedSince,
			undefined,
			cutoff,
			settlingOwnSend,
			emptySinceOf(refusal),
		);
	}

	/**
	 * Whether what `refusal` left may be forgotten: nothing with the key was admitted after `order`, restored
	 * since the refusal, or is held here. A record that a peer wrote with the key since then may be the fence
	 * of another attempt.
	 */
	function mayForgetRefused(
		intentId: string,
		idempotencyKey: string,
		refusal: DeferredRefusal,
		order: number,
	): boolean {
		const id = pendingKey(intentId, idempotencyKey);
		return (
			!admittedSince(intentId, idempotencyKey, order) &&
			!hasPendingHooklessBegin(intentId) &&
			!isHeldHere(intentId, idempotencyKey) &&
			(restoredKeys.get(id) ?? 0) <= refusal.clearedSince.sequence &&
			shadowedSent.get(intentId)?.peerKey !== idempotencyKey
		);
	}

	interface StoredNow {
		/** `no_answer` when the store cannot be read. */
		readonly found: "nothing" | "same_key" | "other_key" | "no_answer";
		/** The `sequence` just before a read that found nothing, or just after any other one. */
		readonly at: number;
		/** The `sequence` just before the read, whatever it found. */
		readonly readAt: number;
		/**
		 * Whether something else found the key, or got no answer about it, while the store was read: what was
		 * read may be older than that.
		 */
		readonly retainedDuringRead: boolean;
		/** What was found, with either key. */
		readonly record?: IntentRecord;
	}

	/**
	 * Ask the store what it holds for the intent now. A record with the key, or no answer, counts as retained
	 * (`sameKeyRetainedAt`), and one with another key as seen (`otherKeySeenAt`), and as retained for that key.
	 * What other calls that read at the same time have to hear of is noted apart: a record with the key that can
	 * be retried (`sameKeyHeardAt`), and no answer (`sameKeyFailedReadAt`), but not an abandoned one.
	 * The caller decides what becomes of a refusal of `idempotencyKey` in `deferredRefusals`.
	 */
	async function readStoredNow(intentId: string, idempotencyKey: string): Promise<StoredNow> {
		const readAt = ++sequence;
		const latest = await contained(() => registry.get(intentId));
		const id = pendingKey(intentId, idempotencyKey);
		// Before what this read found is noted.
		const asked = {
			readAt,
			retainedDuringRead: retainedSince(id, readAt),
		};
		if (latest.ok && latest.value === undefined) return { found: "nothing", at: readAt, ...asked };
		// As of now: what was deleted while the store read did not keep it from finding this.
		const at = ++sequence;
		if (latest.ok && latest.value !== undefined && latest.value.idempotencyKey !== idempotencyKey) {
			const { idempotencyKey: otherKey } = latest.value;
			noteSameKeyRetained(intentId, otherKey, at, toldAtOf(latest.value, readAt));
			mark(otherKeySeenAt, id, at);
			return { found: "other_key", at, ...asked, record: latest.value };
		}
		markSameKeyRetained(intentId, idempotencyKey, at);
		if (!latest.ok || latest.value === undefined) {
			mark(sameKeyFailedReadAt, id, at);
			mark(sameKeyToldAt, id, readAt);
			return { found: "no_answer", at, ...asked };
		}
		if (latest.value.status !== "abandoned") {
			mark(sameKeyHeardAt, id, at);
			mark(sameKeyToldAt, id, readAt);
		}
		return { found: "same_key", at, ...asked, record: latest.value };
	}

	/**
	 * Something found a record with the key after the store was observed to be empty, but before it confirmed
	 * that. Ask it again, and once more whenever such a record was found during a read that found nothing. `gone`
	 * when nothing is stored, and nothing with the key was found or admitted here since the last read started.
	 * Without an answer, the record that was found still counts.
	 */
	async function recheckGone(
		intentId: string,
		idempotencyKey: string,
	): Promise<StoredNow & { readonly gone: boolean }> {
		const id = pendingKey(intentId, idempotencyKey);
		for (;;) {
			const stored = await readStoredNow(intentId, idempotencyKey);
			if (stored.found !== "nothing" || admittedSince(intentId, idempotencyKey, stored.at))
				return { ...stored, gone: false };
			if (!retainedSince(id, stored.at)) return { ...stored, gone: true };
		}
	}

	interface EmptyCheck {
		readonly confirmed: boolean;
		/**
		 * 0 when confirmed. Otherwise a refusal that deleted its record up to this `sequence` does not prove that
		 * nothing is stored: that is just after the last read that found a record or failed, or just before one
		 * that found nothing while a submission here was admitted, or something else found a record with the key.
		 */
		readonly failedAt: number;
		/** When confirmed, the `sequence` just before the read, and otherwise 0. */
		readonly confirmedAt: number;
	}
	/** A refusal that was dropped because the store did not confirm that nothing is stored, and its answer. */
	interface DroppedRefusal {
		/** The latest refused attempt. */
		readonly order: number;
		/** When nothing with the key was stored any more: that of `emptySinceOf`. */
		readonly observedEmptyAt: number;
		readonly answer: StoredNow;
	}
	/** The same, with what the store answered. */
	interface EmptyAnswer extends EmptyCheck {
		readonly answer: StoredNow;
	}

	/**
	 * Ask the store whether nothing is stored for the intent now. Not confirmed when it cannot be read, or when
	 * a submission here was admitted or a record with the key was found meanwhile. The caller then asks again
	 * whether it may still forget.
	 */
	async function confirmEmptyForRefusal(
		intentId: string,
		idempotencyKey: string,
	): Promise<EmptyAnswer> {
		const answer = await readStoredNow(intentId, idempotencyKey);
		const { found, at } = answer;
		const confirmed =
			found === "nothing" &&
			!admittedIntentSince(intentId, at) &&
			!retainedSince(pendingKey(intentId, idempotencyKey), at);
		return {
			confirmed,
			failedAt: confirmed ? 0 : at,
			confirmedAt: confirmed ? at : 0,
			answer,
		};
	}

	/** When the store was last found to hold a record after a success, or one with the key by whatever asked it. */
	function lastSeenAt(id: string): number {
		return Math.max(otherKeySeenAt.get(id) ?? 0, sameKeyRetainedAt.get(id) ?? 0);
	}

	/**
	 * Whether `refusal` proves that nothing is stored, although the store did not confirm that at `failedAt`:
	 * it deleted its record after that, and after the store was last found to hold one.
	 */
	function provesEmpty(id: string, refusal: DeferredRefusal, failedAt: number): boolean {
		return refusal.deletedAt > failedAt && refusal.deletedAt >= lastSeenAt(id);
	}

	/** Forget the refusal of the key when it does not: whoever consumed it later would not ask. */
	function dropDisprovedRefusal(id: string, failedAt: number): void {
		const refusal = deferredRefusals.get(id);
		if (refusal !== undefined && failedAt > 0 && !provesEmpty(id, refusal, failedAt))
			deferredRefusals.delete(id);
	}

	/**
	 * Ask the store about the refusal of the key in `deferredRefusals` that has `verifyEmpty`. When nothing is
	 * stored, it no longer has, and otherwise it is dropped. Another refusal may take its place meanwhile, and
	 * is then asked about by itself, or dropped too when an answer since it deleted its record disproves it.
	 * Whether the last answer confirmed that nothing is stored, and otherwise which refusal was dropped for it.
	 */
	async function verifyDeferredRefusal(
		intentId: string,
		idempotencyKey: string,
	): Promise<EmptyCheck & { readonly dropped?: DroppedRefusal }> {
		const id = pendingKey(intentId, idempotencyKey);
		let failedAt = 0;
		let since = deferredRefusals.get(id);
		while (since?.verifyEmpty === true) {
			const check = await confirmEmptyForRefusal(intentId, idempotencyKey);
			failedAt = Math.max(failedAt, check.failedAt);
			const latest = deferredRefusals.get(id);
			if (latest === since) {
				if (check.confirmed) {
					since.verifyEmpty = false;
					since.confirmedAt = check.confirmedAt;
					return check;
				}
				deferredRefusals.delete(id);
				const { observedEmptyAt } = emptySinceOf(since);
				const dropped = { order: since.order, observedEmptyAt, answer: check.answer };
				return { confirmed: false, failedAt, confirmedAt: 0, dropped };
			}
			// Whatever was found, the one that took its place is asked about by itself.
			since = latest;
		}
		dropDisprovedRefusal(id, failedAt);
		return { confirmed: false, failedAt, confirmedAt: 0 };
	}

	/**
	 * The strictest retry horizon known of the key of `record`, that of the attempt with `order`: also that of
	 * an attempt with the key that is held here without a fence of its own. See `withAppliedHorizon` for what a
	 * release that is not confirmed yet leaves out.
	 */
	function strictestHorizon(record: IntentRecord, order: number): IntentRecord {
		let horizon = withAppliedHorizon(record, order);
		for (const sent of heldAttempts(record)) horizon = withSentHorizon(horizon, order, sent);
		return horizon;
	}
	/**
	 * Add `horizon`, of an attempt applied up to `order`, to `appliedHorizons`. Not when a release of it was
	 * confirmed: it bounds nothing any more.
	 */
	function keepAppliedHorizon(horizon: IntentRecord, order: number): void {
		const id = pendingKey(horizon.intentId, horizon.idempotencyKey);
		if (order <= (releasedKeys.get(id) ?? 0)) return;
		const entries = [
			...(appliedHorizons.get(id) ?? []),
			{ record: horizon, order, earliestOrder: order },
		];
		entries.sort((a, b) => a.order - b.order);
		const kept: AppliedHorizon[] = [];
		for (const entry of entries) {
			const last = kept.at(-1);
			// A release that starts to delete later than now ends both or neither, so they can be one.
			if (last === undefined || pendingReleaseBetween(id, last.order, entry.order))
				kept.push(entry);
			else
				kept[kept.length - 1] = {
					record: tightenRecord(last.record, entry.record),
					order: entry.order,
					earliestOrder: Math.min(last.earliestOrder, entry.earliestOrder),
				};
		}
		// Nothing has confirmed yet that what this one bounds is gone. What was confirmed for the last request
		// with the key to forget still holds, unless the store tells otherwise: see `forgetAfterSends`.
		forgetHorizonsAfterHookless.delete(id);
		mark(horizonKeptAt, id, ++sequence);
		// Deleted first, so a key added again becomes the newest.
		appliedHorizons.delete(id);
		appliedHorizons.set(id, freeze(kept));
		dropOldest(appliedHorizons);
	}
	/** Forget the horizons of the attempts that a release ended, which deleted the record at `at`. */
	function dropReleasedHorizons(id: string, at: number): void {
		keepHorizonsWhere(id, ({ order }) => order > at);
	}
	/**
	 * Forget the horizons of a key that is no longer stored. Nothing stored proves nothing about an attempt that
	 * a release may have deleted without ending it. One made after that is told apart by it, and is forgotten.
	 *
	 * Without `recordCleared`, another key only replaced this one, or the store did not confirm that nothing is
	 * stored. A horizon then also stays while the record of an attempt made after the earliest one that it stands
	 * for may still be brought back (`unclearedAdmitted`).
	 */
	function forgetHorizons(id: string, recordCleared = true): void {
		const clearedUpTo = horizonsClearedUpTo.get(id) ?? 0;
		keepHorizonsWhere(
			id,
			({ earliestOrder, order }) =>
				hasPendingReleaseFor(id, order) ||
				(!recordCleared && hasUnclearedAdmittedSince(id, Math.max(earliestOrder, clearedUpTo))),
		);
	}
	/**
	 * A registry has answered: forget the horizons that were only kept for what it may have admitted, unless it
	 * did, or may have without telling, or something else needs them since. While a request with the key runs,
	 * `forgetAfterLastSend` does. Returns those that only stay because a registry threw since, which may have
	 * stored nothing: the caller asks the store, with `forgetHeldIfEmpty`.
	 */
	function forgetHeldHorizons(): HeldEntries {
		const recheck: (readonly [string, HeldHorizons])[] = [];
		for (const [id, held] of forgetHorizonsAfterHookless) {
			if (hasPendingHorizonBegin(held.intentId)) continue;
			forgetHorizonsAfterHookless.delete(id);
			const { intentId, key } = held;
			const asks: { -readonly [slot in keyof DeferredHorizons]: DeferredHorizons[slot] } = {};
			for (const slot of ["cleared", "horizons"] as const) {
				const gone = held[slot];
				if (gone === undefined || neededSince(intentId, key, gone)) continue;
				if (hasHorizonRecheckSince(intentId, key, gone.emptyAt)) asks[slot] = gone;
				else forgetHorizonsOnceSent(id, gone, slot === "cleared");
			}
			if (Object.keys(asks).length > 0) recheck.push([id, { intentId, key, ...asks }]);
		}
		return recheck;
	}
	type HeldEntries = readonly (readonly [string, HeldHorizons])[];
	/**
	 * Whether something may need the horizons of the key again since that was confirmed as no longer stored, apart
	 * from what a registry that threw may have stored.
	 */
	function neededSince(
		intentId: string,
		key: string,
		{ confirmedAt, emptyAt, observedEmptyAt }: ConfirmedGone,
	): boolean {
		const id = pendingKey(intentId, key);
		return (
			admittedSince(intentId, key, confirmedAt) ||
			isHeldHere(intentId, key) ||
			(restoredKeys.get(id) ?? 0) > confirmedAt ||
			failedReleaseKeys.has(id) ||
			retainedSince(id, observedEmptyAt) ||
			hasUnreportedNonAdmittedSince(intentId, key, emptyAt)
		);
	}
	/** `settlingOwnSend` is that of `forgetUnsaved`, and `recordCleared` that of `forgetHorizonsIfGone`. */
	function forgetHorizonsOnceSent(
		id: string,
		gone: ConfirmedGone,
		recordCleared: boolean,
		settlingOwnSend = false,
	): void {
		if ((sendingKeys.get(id) ?? 0) > (settlingOwnSend ? 1 : 0)) {
			forgetOnceSent(id, recordCleared ? "cleared" : "horizons", gone);
			return;
		}
		if (recordCleared) markHorizonsCleared(id, Math.max(gone.confirmedAt, gone.emptyAt));
		forgetHorizons(id, recordCleared);
	}
	/**
	 * What is held for a registry whose `begin()` threw, for the record that it may have stored without telling:
	 * with `key`, or any when that is not known, and for `intentId`, or any when that is not.
	 */
	function heldHorizonsFor(intentId: string | undefined, key: string | undefined): HeldEntries {
		return [...forgetHorizonsAfterHookless].filter(
			([, held]) =>
				(intentId === undefined || held.intentId === intentId) &&
				(key === undefined || held.key === key),
		);
	}
	/**
	 * A registry threw since the keys of `candidates` were confirmed as no longer stored. When the store has
	 * nothing for the intent now, that call stored nothing that is still there, and the horizons are forgotten as
	 * if it had answered. When it has, or cannot be read, they stay. So does a horizon that was kept again while
	 * the store was read: the read may be older than what that bounds. When yet another call threw during the
	 * read, the store is asked once more, now or once the last call that still runs has ended.
	 *
	 * What was held as `cleared` and as `horizons` is judged apart, each as of its own `confirmedAt`, and stays what
	 * it was: that nothing is stored now never counts for an attempt that was admitted or restored since. Only what
	 * was held as `cleared` moves `horizonsClearedUpTo` and what `clearAdmittedUpTo` forgets, not a key that another
	 * one had replaced. `settlingOwnSend` is that of `forgetUnsaved`.
	 */
	async function forgetHeldIfEmpty(
		candidates: HeldEntries,
		settlingOwnSend = false,
	): Promise<void> {
		for (const intentId of new Set(candidates.map(([, held]) => held.intentId))) {
			let open = candidates
				.filter(([, held]) => held.intentId === intentId)
				.flatMap(([id, held]) =>
					// `cleared` first: once either has forgotten the horizons, the other finds nothing left to do.
					(["cleared", "horizons"] as const).flatMap((slot) => {
						const gone = held[slot];
						return gone === undefined
							? []
							: [{ id, key: held.key, slot, confirmedAt: gone.confirmedAt }];
					}),
				);
			while (open.length > 0) {
				const beforeCheck = ++sequence;
				const asked = open.map((entry) => ({ ...entry, before: appliedHorizons.get(entry.id) }));
				open = [];
				/** Each key once, also when both of its slots are asked about. */
				const askedKeys = new Map(asked.map(({ id, key }) => [id, key]));
				const latest = await contained(() => registry.get(intentId));
				if (!latest.ok) {
					const at = ++sequence;
					for (const key of askedKeys.values()) noteSameKeyRetained(intentId, key, at, beforeCheck);
					break;
				}
				if (latest.value !== undefined) {
					const at = ++sequence;
					const { idempotencyKey } = latest.value;
					noteSameKeyRetained(intentId, idempotencyKey, at, toldAtOf(latest.value, beforeCheck));
					for (const [id, key] of askedKeys) if (key !== idempotencyKey) noteOtherKeySeen(id, at);
					if (needsTightening(latest.value)) await tightenStoredUnknown(intentId, idempotencyKey);
					break;
				}
				for (const { id, key, slot, confirmedAt, before } of asked) {
					if (before === undefined || appliedHorizons.get(id) !== before) continue;
					if ((horizonKeptAt.get(id) ?? 0) > beforeCheck) continue;
					const gone = { confirmedAt, emptyAt: beforeCheck, observedEmptyAt: beforeCheck };
					if (neededSince(intentId, key, gone)) continue;
					if (hasPendingHorizonBegin(intentId)) holdHorizons(intentId, key, slot, gone);
					else if (hasHorizonRecheckSince(intentId, key, beforeCheck))
						open.push({ id, key, slot, confirmedAt });
					else forgetHorizonsOnceSent(id, gone, slot === "cleared", settlingOwnSend);
				}
			}
		}
	}
	/**
	 * Give the record that is stored with the key the retry window that `appliedHorizons` keeps for it, so that
	 * other tabs know it too. Its `createdAt` and `attempts` stay its own: they tell it from an earlier attempt,
	 * which a tab may still want to abandon. Only an `unknown` one, and not while a release that is not confirmed
	 * yet tells the two apart: when that fails, `bindHorizons` does this. Returns what is stored with the key by
	 * then, if known.
	 *
	 * Without `noteAll`, only a record that this gave the window, and that the store then holds, is noted as
	 * found. Anything else would hide it from whoever still has to ask the store.
	 */
	async function tightenStoredUnknown(
		intentId: string,
		idempotencyKey: string,
		noteAll = true,
	): Promise<IntentRecord | undefined> {
		const beforeTighten = ++sequence;
		const seen: LeftRecord = { askedAt: 0, left: undefined };
		/** What the last run of the callback gave the window, if anything. */
		let tightenedText: string | undefined;
		const result = await contained(() =>
			registry.transition(intentId, idempotencyKey, (current) => {
				tightenedText = undefined;
				// As of now: a release may have deleted the record that was found before this waited for the store.
				seen.askedAt = ++sequence;
				const bounded = boundedUnknown(current, withAppliedHorizon(current, seen.askedAt));
				seen.left = serializeIntentRecord(bounded ?? current);
				if (bounded !== undefined) tightenedText = seen.left;
				return bounded;
			}),
		);
		if (!result.ok) {
			if (noteAll) noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeTighten);
			return undefined;
		}
		const { record, changed: wrote } = result.value;
		const established =
			wrote &&
			tightenedText !== undefined &&
			record?.idempotencyKey === idempotencyKey &&
			serializeIntentRecord(record) === tightenedText;
		if (noteAll || established)
			noteTransitionRecord(intentId, idempotencyKey, record, seen, beforeTighten);
		return sameKey(record, idempotencyKey);
	}
	/** Whether `tightenStoredUnknown` would change `record`, as far as known now. */
	function needsTightening(record: IntentRecord): boolean {
		return (
			record.status === "unknown" && looserWindow(record, withAppliedHorizon(record, sequence + 1))
		);
	}
	/**
	 * `current` with the retry window of `horizon`, for the store, when it is `unknown` and has a longer one, or an
	 * earlier `updatedAt`. Its `createdAt` and `attempts` stay its own: they tell it from an earlier attempt with
	 * the key. `updatedAt` is never earlier than that of either, also when the clock was set back since.
	 */
	function boundedUnknown(current: IntentRecord, horizon: IntentRecord): IntentRecord | undefined {
		if (current.status !== "unknown" || !looserWindow(current, horizon)) return undefined;
		const tightened = tightenWindow(current, horizon);
		return freeze({ ...tightened, updatedAt: stamp(tightened) });
	}
	/**
	 * A registry threw, and may have stored a record of the intent without telling. When it did with a key that
	 * has a horizon here, and that record is `unknown` by now, other tabs get to know the horizon too. A
	 * `pending` one is left as it is: whoever sends it compares it with what was written. Only what is changed
	 * here is noted. `noteUnreportedThrow` already makes whoever would forget the horizon ask the store, and that
	 * later answer counts, also when a peer changed the record in between.
	 *
	 * The same goes for a registry that passed the hook on, ignored the window that it returned, and then threw:
	 * the record that it created is known here, but not with that window.
	 */
	async function tightenUnreported(intentId: string): Promise<void> {
		const latest = await contained(() => registry.get(intentId));
		if (latest.ok && latest.value !== undefined && needsTightening(latest.value))
			await tightenStoredUnknown(intentId, latest.value.idempotencyKey, false);
	}
	/** The intents that have a horizon here. */
	function intentsWithHorizon(): ReadonlySet<string> {
		const intents = new Set<string>();
		for (const [first] of appliedHorizons.values())
			if (first !== undefined) intents.add(first.record.intentId);
		return intents;
	}
	/**
	 * The intents that a registry of the application may have stored a record of when its `begin()` threw:
	 * `expected` is the id calculated here, and `told` that of its hook, as far as known. The registry may
	 * identify intents in its own way, and may have begun to only now, also when it answered with the calculated
	 * id before. It may therefore be any intent that has a horizon here too, also one that is only known from what
	 * the store holds.
	 */
	function unreportedIntents(
		expected: string | undefined,
		told: string | undefined,
	): ReadonlySet<string> {
		const intents = new Set(intentsWithHorizon());
		const mapped = expected === undefined ? undefined : mappedIntentId.get(expected);
		if (mapped !== undefined) intents.add(mapped);
		else if (expected !== undefined) intents.add(expected);
		if (told !== undefined) intents.add(told);
		return intents;
	}
	/** Forget the horizons of the key that `stays` is false for. */
	function keepHorizonsWhere(id: string, stays: (applied: AppliedHorizon) => boolean): void {
		const left = (appliedHorizons.get(id) ?? []).filter(stays);
		if (left.length === 0) appliedHorizons.delete(id);
		else appliedHorizons.set(id, freeze(left));
	}

	/**
	 * Settle an attempt the server answered as applied. `order` is that of the attempt, and its command was
	 * saved no later than `ownSaveMark`. A custom `newKey` may have repeated the key since: the answer is
	 * not about that later admission, here or in another tab, so its record, its command and what is
	 * remembered of it stay. The same holds for the command of a record that the attempt was merged into. True
	 * when nothing of this attempt is stored any more, also when a refusal deleted the record that the store
	 * found while its answer was on its way.
	 *
	 * The server saw the key no later than this attempt was sent, so another attempt with it that stays must
	 * not be retried for longer than this one could be. An `unknown` record takes that horizon at once. A
	 * `pending` one is left as it is, because its own answer compares it with what was written, and takes the
	 * horizon from `appliedHorizons` when it ends. Not when a release here ended this attempt before: a
	 * submission made after that is a new one, with its own window. While such a release is not confirmed, only
	 * `appliedHorizons` keeps the horizon.
	 *
	 * With `ambiguousOrder` (see `UnsentAdmission`), what is stored may be another submission's, also with the
	 * same bytes and whatever became of it since, and stays. So may it once a registry threw while this attempt
	 * was running. When one admitted nothing meanwhile, only the untouched record of this attempt is deleted.
	 *
	 * The store may confirm that nothing is stored only after another call found a record with the key, which a
	 * peer stored since. It is then asked again before anything is forgotten. Unless nothing is stored now
	 * either, everything stays, and this is not true.
	 */
	async function settle(
		record: IntentRecord,
		order: number,
		ownSaveMark: number,
		ambiguousOrder: boolean,
		projected: ProjectedCommand,
	): Promise<boolean> {
		const { intentId, idempotencyKey } = record;
		const id = pendingKey(intentId, idempotencyKey);
		const beforeTransition = boundary();
		// Before the faults that this answer ends are cleared.
		const horizon = strictestHorizon(record, order);
		// A later one may have been admitted before this one was sent.
		const settledUpTo = ownCutoffOf(intentId, idempotencyKey, order, ownSaveMark, beforeTransition);
		// Also when the store fails: the server has decided.
		markSettled(intentId, idempotencyKey, settledUpTo.sequence);
		const newerAdmitted = admittedSince(intentId, idempotencyKey, order);
		clearFaultForKey(intentId, idempotencyKey, newerAdmitted ? order : beforeTransition.sequence);
		/** Whether the horizon still counts for others: this attempt was not released. */
		const counts = (): boolean => (releasedKeys.get(id) ?? 0) <= order;
		const keepHorizon = (): void => {
			if (counts()) keepAppliedHorizon(horizon, order);
		};
		// Before the store is asked, and until nothing is awaited any more: another attempt with the key may start
		// or end during any of the waits below. Each way out then forgets it, unless something needs it.
		keepHorizon();
		/**
		 * See `forgetReplacedHorizons`. A later attempt with the key keeps them, unless it was refused and deleted
		 * its own record: `refusedOrder` is the latest of those.
		 */
		const forgetReplaced = async (
			before: number,
			askedAt = before,
			refusedOrder = 0,
		): Promise<void> => {
			const upTo = ownCutoffOf(intentId, idempotencyKey, order, ownSaveMark, beforeTransition);
			const confirmedAt = Math.max(upTo.sequence, refusedOrder);
			await forgetReplacedHorizons(intentId, idempotencyKey, confirmedAt, before, true, askedAt);
		};
		/**
		 * Hold the command for the key again, as of `readAt`: another key may have been settled meanwhile, which
		 * leaves the page with the command for none, and a record with this one turned out to be stored. Without
		 * an answer one may be, and so may that of any other key which the page holds the command for.
		 */
		const holdAgain = (found: IntentRecord | undefined, readAt: number): void => {
			if (found === undefined || commands.get(intentId)?.keys.has(idempotencyKey) === true) return;
			const at = restoreAtFor(id, readAt);
			// Only this answer tells that other keys are gone, and not what was found since.
			rememberRestored(found, record, projected, at, at === readAt);
		};
		const holdAgainOnNoAnswer = (readAt: number): void => {
			if (commands.get(intentId)?.keys.has(idempotencyKey) === true) return;
			rememberCommand(intentId, idempotencyKey, projected, readAt, false, undefined, false);
		};
		/** Keep what a retry needs of a record with the key that the store told of, or may hold. */
		const keepFor = (asked: StoredNow): void => {
			const { found, record: stored, readAt } = asked;
			if (found !== "same_key" && found !== "no_answer") return;
			if (stillNeedsHorizon(id, readAt)) keepHorizon();
			if (found === "same_key") holdAgain(stored, readAt);
			else holdAgainOnNoAnswer(restoreAtFor(id, readAt));
		};
		const deferredBefore = deferredRefusals.get(id);
		/** A refusal that ended before the store was asked has nothing to forget while a record may stay. */
		const dropDeferredBefore = (): void => {
			if (deferredRefusals.get(id) === deferredBefore) deferredRefusals.delete(id);
		};
		/** Whether this is the last request with the key, and `refusal` may be forgotten with it. */
		const mayConsume = (refusal: DeferredRefusal): boolean =>
			(sendingKeys.get(id) ?? 0) <= 1 &&
			mayForgetRefused(intentId, idempotencyKey, refusal, Math.max(order, refusal.order));
		/**
		 * `gone`, unless a record with the key turned out to be stored before anything was forgotten. Without an
		 * answer one may be, so the horizon and the command stay, and one that something else found meanwhile
		 * counts. Otherwise `forgetCommand` has forgotten the horizon, unless another attempt needs it.
		 */
		const unlessStored = (forgotten: Forgotten, gone: boolean): boolean => {
			if (forgotten.kind === "same_key") {
				if (stillNeedsHorizon(id, forgotten.readAt)) keepHorizon();
				holdAgain(forgotten.record, forgotten.readAt);
				return false;
			}
			if (forgotten.kind !== "no_answer") return gone;
			if (stillNeedsHorizon(id, forgotten.readAt)) keepHorizon();
			holdAgainOnNoAnswer(restoreAtFor(id, forgotten.readAt));
			return gone && !ownObservedOnNoAnswer(id, intentId, idempotencyKey, forgotten);
		};
		/**
		 * Now, and not after the send: the caller may hand over an invitation before that ends. True when nothing
		 * is stored.
		 */
		const consume = async (refusal: DeferredRefusal): Promise<boolean> => {
			deferredRefusals.delete(id);
			const saveMark = Math.max(ownSaveMark, refusal.ownSaveMark);
			const forgotten = await forgetRefused(intentId, idempotencyKey, refusal, saveMark, true);
			if (forgotten.kind === "done") markAdmittedCleared(intentId, idempotencyKey, order);
			return unlessStored(forgotten, true);
		};
		let triedDelete = false;
		const seen: LeftRecord = { askedAt: 0, left: undefined };
		let result: Awaited<ReturnType<IntentRegistry["transition"]>>;
		try {
			result = await registry.transition(intentId, idempotencyKey, (current) => {
				// A store may run this again: only its last run counts.
				triedDelete = false;
				seen.askedAt = ++sequence;
				seen.left = undefined;
				if (
					!ambiguousOrder &&
					!hasPendingHooklessBegin(intentId) &&
					isStillObserved(current, record, order)
				) {
					triedDelete = true;
					return null;
				}
				const bounded =
					counts() && !hasPendingReleaseFor(id, order)
						? boundedUnknown(current, horizon)
						: undefined;
				seen.left = serializeIntentRecord(bounded ?? current);
				return bounded;
			});
		} catch {
			// The delete may have landed, and so may the horizon.
			noteRemoval(intentId, idempotencyKey);
			// Before the failure is noted, which tells of no record.
			const restoreAt = restoreAtFor(id, beforeTransition.sequence);
			noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeTransition.sequence);
			keepHorizon();
			holdAgainOnNoAnswer(restoreAt);
			dropDeferredBefore();
			return false;
		}
		const { record: stored } = result;
		// Not when only a run that the store did not commit deleted it: `seen` then tells of no delete.
		const deleted = triedDelete && result.changed && stored === undefined;
		if (triedDelete ? mayHaveRemoved(result) : stored === undefined)
			noteRemoval(intentId, idempotencyKey);
		// Also when this attempt was released: the horizon of another one still bounds that record. That another
		// key was seen is noted below, where it is decided what becomes of a refusal.
		const { sequence: startedAt } = beforeTransition;
		const seenAt = noteTransitionRecord(intentId, idempotencyKey, stored, seen, startedAt, false);
		/**
		 * As of when `stored` may hold the command again: the callback that left it so, or else just before the
		 * store was asked. When only the answer tells, another key may have been settled or admitted before it.
		 */
		const storedAt = seenAt === seen.askedAt ? seenAt : startedAt;
		// Not when that record is gone by now, and nothing needed the horizon then.
		if (stored?.idempotencyKey === idempotencyKey && seenAt > (horizonsClearedUpTo.get(id) ?? 0))
			keepHorizon();
		// Also when a peer deleted the record first: nothing is stored either way.
		const cleared = stored === undefined;
		/** When nothing was stored, for `forgetCommand`. Later once the store was asked again. */
		let empty: EmptySince = {
			emptyAt: 0,
			observedEmptyAt: deleted ? seen.askedAt : beforeTransition.sequence,
		};
		/** Whether nothing is stored, after a record with the key was found since `empty`. */
		const stillGone = async (): Promise<boolean> => {
			const { gone, ...asked } = await recheckGone(intentId, idempotencyKey);
			const { found, at } = asked;
			if (gone) {
				empty = { emptyAt: at, observedEmptyAt: at };
				return true;
			}
			keepFor(asked);
			dropDeferredBefore();
			dropDisprovedRefusal(id, at);
			// The record with this key is gone all the same. Whoever wrote the one that was found may still bring it
			// back, so the horizon stays.
			if (found === "other_key") promoteShadowed(intentId, idempotencyKey);
			return false;
		};
		/** Whether a peer's record may be stored by now, which may need the saved command. */
		let unverified = false;
		let verifyFailedAt = 0;
		/** A later refused attempt whose own record is gone, although that nothing is stored was not confirmed. */
		let refusedElsewhere: DroppedRefusal | undefined;
		// Before anything below is decided, because the store is awaited here. Also while other requests with the
		// key run: this answer alone may delete the saved command.
		if (cleared) {
			while (retainedSince(id, empty.observedEmptyAt)) if (!(await stillGone())) return false;
			if (deferredRefusals.get(id)?.verifyEmpty === true) {
				const { confirmed, failedAt, confirmedAt, dropped } = await verifyDeferredRefusal(
					intentId,
					idempotencyKey,
				);
				unverified = !confirmed;
				verifyFailedAt = failedAt;
				if (dropped?.answer.found === "other_key" || dropped?.answer.found === "nothing")
					refusedElsewhere = dropped;
				if (confirmed) empty = { emptyAt: confirmedAt, observedEmptyAt: confirmedAt };
				while (retainedSince(id, empty.observedEmptyAt)) if (!(await stillGone())) return false;
				// Asked once more since that failed, and found nothing. Not once another submission was admitted or
				// another record seen or restored since: the saved command is shared by all keys of the intent.
				if (
					unverified &&
					empty.observedEmptyAt > verifyFailedAt &&
					!admittedIntentSince(intentId, empty.observedEmptyAt) &&
					(otherKeySeenAt.get(id) ?? 0) <= empty.observedEmptyAt &&
					(restoredKeys.get(id) ?? 0) <= empty.observedEmptyAt &&
					deferredRefusals.get(id)?.verifyEmpty !== true
				)
					unverified = false;
			}
			if ((failedReleaseKeys.get(id) ?? 0) < order) failedReleaseKeys.delete(id);
		}
		/** The latest attempt with the key that was refused and deleted its own record, before anything drops that. */
		let refusedOrder = 0;
		if (!cleared) {
			mark(otherKeySeenAt, id, seenAt);
			const refused = deferredRefusals.get(id);
			// Not when an attempt with the key was stored as unresolved since.
			if (refused !== undefined && (restoredKeys.get(id) ?? 0) <= refused.clearedSince.sequence)
				refusedOrder = refused.order;
			dropDeferredBefore();
			const since = deferredRefusals.get(id);
			if (since !== undefined) {
				/** Whether the record reported here is what the store callback left, and was there by then. */
				const sameAsLeft = seenAt === seen.askedAt;
				// A refusal was confirmed while this answer was on its way. Did it delete its record after the
				// store found the one reported here, which is then gone?
				const emptied = sameAsLeft
					? since.deletedAt > seenAt
					: since.clearedSince.sequence > beforeTransition.sequence;
				if (!emptied) deferredRefusals.delete(id);
				else if (mayConsume(since)) {
					if (!sameAsLeft || since.verifyEmpty === true) {
						// Another record does not tell when it was stored, so the store is asked again.
						const { confirmed, failedAt, confirmedAt, answer } = await confirmEmptyForRefusal(
							intentId,
							idempotencyKey,
						);
						if (
							!confirmed ||
							deferredRefusals.get(id) !== since ||
							!mayConsume(since) ||
							retainedSince(id, confirmedAt)
						) {
							if (deferredRefusals.get(id) === since) deferredRefusals.delete(id);
							// Another refusal may have taken its place, and deleted its record before that answer.
							else dropDisprovedRefusal(id, failedAt);
							// The refusal deleted its own record, so nothing with the key was stored by then.
							if (answer.found === "other_key" || answer.found === "nothing") {
								const { observedEmptyAt } = emptySinceOf(since);
								await forgetReplaced(observedEmptyAt, answer.readAt, since.order);
								return false;
							}
							if (survives(stored, idempotencyKey)) holdAgain(stored, storedAt);
							keepFor(answer);
							return false;
						}
						since.confirmedAt = confirmedAt;
					}
					return await consume(since);
				} else if (!sameAsLeft) {
					// Whoever forgets it later has to ask instead.
					since.verifyEmpty = true;
				}
			}
			// The page still holds the command for a retry of the record that stays, or does again.
			if (survives(stored, idempotencyKey)) {
				holdAgain(stored, storedAt);
				return false;
			}
		} else if ((restoredKeys.get(id) ?? 0) > empty.observedEmptyAt) {
			// Another attempt with the key was stored as unresolved since. What a retry of it needs stays, unless
			// a later refusal with the key confirmed that nothing is stored any more.
			dropDeferredBefore();
			const since = deferredRefusals.get(id);
			if (since !== undefined && since.verifyEmpty !== true && mayConsume(since))
				return await consume(since);
			return true;
		}
		let upTo = order;
		let upToSaveMark = ownSaveMark;
		let clearedBefore = beforeTransition;
		// The last request with the key also forgets for the later ones that were refused meanwhile.
		const deferred = cleared ? deferredRefusals.get(id) : undefined;
		if (deferred !== undefined && deferred.verifyEmpty !== true && mayConsume(deferred)) {
			deferredRefusals.delete(id);
			// Either confirmed just now, or a later refusal, which found nothing else stored since.
			if (provesEmpty(id, deferred, verifyFailedAt)) unverified = false;
			upTo = Math.max(order, deferred.order);
			upToSaveMark = Math.max(ownSaveMark, deferred.ownSaveMark);
			// The refused one may have been admitted only after this answer asked the store.
			if (deferred.clearedSince.sequence > beforeTransition.sequence)
				clearedBefore = deferred.clearedSince;
			empty = laterEmpty(empty, emptySinceOf(deferred));
		}
		// Asked again: another one may have been admitted while the store answered.
		const ownCutoff = ownCutoffOf(intentId, idempotencyKey, upTo, upToSaveMark, clearedBefore);
		const keepOwnSince = keepOwnSinceOf(intentId, idempotencyKey, upTo, ownCutoff, clearedBefore);
		const clearedSince = keepOwnSince === undefined ? clearedBefore : ownCutoff;
		const confirmedEmpty = cleared && !unverified;
		// The record with this key is gone all the same.
		if (cleared && unverified) promoteShadowed(intentId, idempotencyKey);
		const forgotten = await forgetCommand(
			intentId,
			idempotencyKey,
			confirmedEmpty,
			confirmedEmpty ? clearedSince : undefined,
			keepOwnSince,
			ownCutoff,
			true,
			cleared ? empty : undefined,
		);
		// Also when this answer deleted the record of its own attempt, as a refusal does, and only whether something
		// else is stored since is open.
		if ((confirmedEmpty || (cleared && deleted)) && forgotten.kind === "done")
			markAdmittedCleared(intentId, idempotencyKey, order);
		// Without `clearedSince`, that leaves the horizon to this.
		if (forgotten.kind !== "same_key" && forgotten.kind !== "no_answer") {
			if (cleared && unverified) {
				const { observedEmptyAt } = empty;
				if (refusedElsewhere === undefined) await forgetReplaced(observedEmptyAt);
				else
					await forgetReplaced(
						Math.max(observedEmptyAt, refusedElsewhere.observedEmptyAt),
						refusedElsewhere.answer.readAt,
						refusedElsewhere.order,
					);
			} else if (stored !== undefined && stored.idempotencyKey !== idempotencyKey)
				await forgetReplaced(beforeTransition.sequence, undefined, refusedOrder);
		}
		return unlessStored(forgotten, cleared);
	}

	/**
	 * Whether `current` is still the attempt a faulted intent's outcome was resolved about: the same
	 * key (checked by `transition`), the same admission and first send, and no attempt added since.
	 * A restoration of the faulted record (`unknown`, a later `updatedAt`) is the same attempt.
	 */
	function sameAttempt(current: IntentRecord, observed: IntentRecord): boolean {
		return (
			current.resourceDigest === observed.resourceDigest &&
			current.revisionDigest === observed.revisionDigest &&
			current.kind === observed.kind &&
			current.createdAt === observed.createdAt &&
			current.sentAt === observed.sentAt &&
			current.attempts === observed.attempts
		);
	}

	/**
	 * Whether `current` is `earlier`, or what `earlier` became when a peer claimed it again: the same
	 * admission and first send, and no fewer attempts. The caller has compared the keys.
	 */
	function continuesAttempt(current: IntentRecord, earlier: IntentRecord): boolean {
		return (
			current.attempts >= earlier.attempts &&
			sameAttempt({ ...current, attempts: earlier.attempts }, earlier)
		);
	}

	/**
	 * Whether `current` is still the record of the attempt that was observed as `record` at `at`, or what that
	 * became. Not once a later submission here was admitted with the key, or a registry threw, which may have
	 * replaced the record without telling. When one admitted nothing, it may have too, and a peer have changed
	 * that one since: then only a record that is byte for byte the same is.
	 */
	function isStillObserved(current: IntentRecord, record: IntentRecord, at: number): boolean {
		const { intentId, idempotencyKey } = record;
		if (
			admittedSince(intentId, idempotencyKey, at) ||
			hasUnreportedThrowSince(intentId, idempotencyKey, at)
		)
			return false;
		return hasUnreportedNonAdmittedSince(intentId, idempotencyKey, at)
			? serializeIntentRecord(current) === serializeIntentRecord(record)
			: continuesBounded(current, record, at);
	}

	type Settlement =
		/** Nothing is stored for the key now (`cleared`), or another key is the fence (not cleared). */
		| { readonly kind: "settled"; readonly cleared: boolean }
		/** A peer changed the record while the resolver ran. Nothing was deleted or forgotten. */
		| { readonly kind: "stale" }
		/**
		 * The store threw: the delete may or may not have landed. Or it was confirmed only after another record
		 * was stored, or may have been. Nothing was forgotten.
		 */
		| { readonly kind: "unconfirmed" };

	/**
	 * Settle an intent the resolver answered about, only while storage still holds the record that
	 * answer was about. A `durable` observation (the record read before the resolver was awaited)
	 * must still be stored byte for byte: another attempt, a status change, a release or another
	 * runner's settlement all make the answer stale. A faulted observation (this runner's record,
	 * storage holding none it could read) settles when storage still holds nothing, the same attempt
	 * restored, or another key's fence, and when storage cannot be reached at all: the authoritative
	 * answer is how a runner-local fault ends (DESIGN.md, "Storage faults"). It is stale too once a later
	 * attempt with the same key has taken the place of the observed one, in the fault or in `shadowedSent`.
	 *
	 * `observedMayDeleteStore` is what `ownedOrFaulted` found before the resolver was awaited: a
	 * concurrent recovery may have ended the fault since. `observedBoundary` and `observedAt` are those of
	 * `ownedOrFaulted`. The answer counts for the key only up to `observedBoundary`: an attempt that repeats
	 * the key and was admitted later is neither settled nor forgotten, also when both were made at one clock
	 * reading: its record then has the same bytes, and only `latestAdmitted` tells it from the observed one.
	 *
	 * With `applied`, whatever attempt with the key stays takes the retry horizon of the observed one, also
	 * when the answer is stale: as in `settle`, and not once that one was released. Also as there, the store
	 * is asked again when a record with the key was found since it was observed to be empty.
	 *
	 * `pageCommand` is the observed key's command before the resolver was asked. A concurrent settlement
	 * may have dropped it from the page while the resolver ran.
	 */
	async function settleResolved(
		observed: IntentRecord,
		durable: boolean,
		observedMayDeleteStore: boolean,
		observedBoundary: Boundary,
		observedAt: Boundary,
		applied: boolean,
		pageCommand: ProjectedCommand | undefined,
	): Promise<Settlement> {
		const mayDeleteStore = observedMayDeleteStore && mayDeleteStoreOf(observed);
		const { intentId, idempotencyKey } = observed;
		const id = pendingKey(intentId, idempotencyKey);
		// Before the faults that this answer ends are cleared.
		const horizon = strictestHorizon(observed, observedBoundary.sequence);
		const counts = (): boolean =>
			applied && (releasedKeys.get(id) ?? 0) <= observedBoundary.sequence;
		const keepHorizon = (): void => {
			if (counts()) keepAppliedHorizon(horizon, observedBoundary.sequence);
		};
		const superseded = (): boolean => {
			if (durable) return false;
			// An older revision only matters if the observed attempt missed a stricter retry limit.
			const newer = (sent: SentAttempt | undefined): boolean =>
				sent?.record.intentId === intentId &&
				sent.record.idempotencyKey === idempotencyKey &&
				(sent.order > observedBoundary.sequence ||
					(sent.order >= observedBoundary.sequence - 1
						? !sameAttempt(sent.record, observed)
						: liveSent(sent) !== undefined &&
							!separatedByRelease(id, sent.order, observedBoundary.sequence - 1) &&
							looserHorizon(observed, sent.record)));
			return heldAttempts(observed).some(newer);
		};
		const upTo = { record: observed, order: observedBoundary.sequence };
		/** `keepOwnSince` of `retireKey`: a later admission with the key, restored since, keeps its command. */
		const keepOwnSinceFor = ({ sequence: cutoff }: Boundary): number | undefined =>
			admittedSince(intentId, idempotencyKey, cutoff) ? cutoff : undefined;
		/** Whether the answer is about `current`. */
		const settles = (current: IntentRecord): boolean => {
			if (superseded() || hasPendingHooklessBegin(intentId)) return false;
			// A registry that threw since may have replaced the record without telling.
			if (hasUnreportedThrowSince(intentId, idempotencyKey, observedBoundary.sequence))
				return false;
			// With one key for both (a custom `newKey`), the unsent write that stands for the attempt.
			if (!durable && isPairedUndoFor(faulted.get(intentId), current, observed)) return true;
			if (admittedSince(intentId, idempotencyKey, observedBoundary.sequence)) return false;
			// And one that admitted nothing may have, with a record that a peer changed since.
			const untouched =
				durable ||
				hasUnreportedNonAdmittedSince(intentId, idempotencyKey, observedBoundary.sequence);
			return untouched
				? serializeIntentRecord(current) === serializeIntentRecord(observed)
				: sameAttempt(current, observed);
		};
		let triedDelete = false;
		const seen: LeftRecord = { askedAt: 0, left: undefined };
		let result: Awaited<ReturnType<IntentRegistry["transition"]>>;
		const beforeTransition = boundary();
		// As in `settle`: before the store is asked, and until nothing is awaited any more.
		keepHorizon();
		const heldInPage = (): ProjectedCommand | undefined => commandForRecord(observed, durable);
		/**
		 * The command that the page holds for this key. Taken before the store is asked, because another call
		 * may drop it from the page meanwhile, and again before what the undo below left is forgotten. When it is
		 * gone by now, `pageCommand` still has it.
		 */
		let savedInPage = heldInPage() ?? pageCommand;
		/**
		 * Hold it again for the key, as of `since`: when the store, asked just after that, gave no answer, or when
		 * something else found the key. A record with it may still be there. So may that of any other key which the
		 * page holds the command for.
		 */
		const holdAgainOnNoAnswer = (since: number): void => {
			if (savedInPage === undefined) return;
			if (commands.get(intentId)?.keys.has(idempotencyKey) === true) return;
			rememberCommand(intentId, idempotencyKey, savedInPage, since, false, undefined, false);
		};
		/**
		 * The same for `record`, which the store holds with the key, as of `readAt`: the undo below, or the
		 * settlement of another key, may have dropped this key from the page before that was stored.
		 */
		const holdAgain = (record: IntentRecord | undefined, readAt: number): void => {
			if (record === undefined || commands.get(intentId)?.keys.has(idempotencyKey) === true) return;
			const at = restoreAtFor(id, readAt);
			// As in `settle`.
			rememberRestored(record, observed, savedInPage, at, at === readAt);
		};
		try {
			result = await registry.transition(intentId, idempotencyKey, (current) => {
				// A store may run this again: only its last run counts.
				triedDelete = false;
				seen.askedAt = ++sequence;
				seen.left = undefined;
				if (settles(current)) {
					triedDelete = true;
					return null;
				}
				const bounded =
					counts() && !hasPendingReleaseFor(id, observedBoundary.sequence)
						? boundedUnknown(current, horizon)
						: undefined;
				seen.left = serializeIntentRecord(bounded ?? current);
				return bounded;
			});
		} catch {
			// The delete may have landed, and so may the horizon.
			noteRemoval(intentId, idempotencyKey);
			/**
			 * Whether something else found or restored the key, or any of the intent, since the attempt was
			 * observed: while the resolver was asked, or the store. Only a faulted attempt is judged by that.
			 */
			const observedOwnAt = Math.max(sameKeyRetainedAt.get(id) ?? 0, restoredKeys.get(id) ?? 0);
			const observedOwn = observedOwnAt > observedAt.sequence;
			const observedIntent = (intentObservedAt.get(intentId) ?? 0) > observedAt.sequence;
			// Before the fault is cleared, which may be all that still has it.
			savedInPage = heldInPage() ?? savedInPage;
			// Whatever is stored could not be bounded, and may have been there before the store was asked.
			// Also before that failure is noted: as of when the command may be held again.
			const restoreAt = restoreAtFor(id, beforeTransition.sequence);
			const restoreOwnAt = restoreAtFor(id, 0);
			noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeTransition.sequence);
			keepHorizon();
			if (durable) {
				// Another key may have been settled meanwhile, which leaves the page with the command for none.
				holdAgainOnNoAnswer(restoreAt);
				return freeze({ kind: "unconfirmed" as const });
			}
			if (superseded()) return freeze({ kind: "stale" as const });
			markSettled(intentId, idempotencyKey, observedBoundary.sequence);
			clearFaultForKey(intentId, idempotencyKey, upTo);
			// Nothing says that the other keys of the intent are gone. A retry of a record that was found, or that
			// a recovery restored, needs the command: in the page for this key, and the saved copy for any. The page
			// may hold it only for an unsent replacement, whose undo forgets that key later.
			if (observedOwn) holdAgainOnNoAnswer(restoreOwnAt > 0 ? restoreOwnAt : observedAt.sequence);
			else
				await forgetCommand(
					intentId,
					idempotencyKey,
					mayDeleteStore && !observedIntent,
					undefined,
					keepOwnSinceFor(observedBoundary),
					observedBoundary,
				);
			return freeze({ kind: "settled" as const, cleared: false });
		}
		let stored = result.record;
		// Not when a peer deleted a record that was only given the horizon.
		const deleted = triedDelete && result.changed && stored === undefined;
		if (triedDelete ? mayHaveRemoved(result) : stored === undefined)
			noteRemoval(intentId, idempotencyKey);
		const { sequence: startedAt } = beforeTransition;
		const seenAt = noteTransitionRecord(intentId, idempotencyKey, stored, seen, startedAt);
		/** As in `settle`. */
		const storedAt = seenAt === seen.askedAt ? seenAt : startedAt;
		/** Whether the record that was seen with the key is gone by now, and nothing needed the horizon then. */
		const clearedSinceSeen = (): boolean => (horizonsClearedUpTo.get(id) ?? 0) > seenAt;
		/**
		 * Only the answer tells of a record that a peer changed, and the key was confirmed as gone since the store was
		 * asked: the record may have been there only before that. The store is asked again below.
		 */
		const staleChangedReadBack =
			stored?.idempotencyKey === idempotencyKey &&
			seenAt !== seen.askedAt &&
			(horizonsClearedUpTo.get(id) ?? 0) > startedAt;
		if (stored?.idempotencyKey === idempotencyKey && !clearedSinceSeen() && !staleChangedReadBack)
			keepHorizon();
		/** The store holds nothing with the key, and nothing below forgets the horizon with the command. */
		const forgetReplaced = async (before = beforeTransition.sequence): Promise<void> => {
			const { sequence: confirmedAt } = observedBoundary;
			await forgetReplacedHorizons(intentId, idempotencyKey, confirmedAt, before, false);
		};
		// For a faulted intent, nothing stored is what was observed; another key is its fence.
		const faultedSettles =
			!durable &&
			!result.changed &&
			(stored === undefined || stored.idempotencyKey !== idempotencyKey);
		if (superseded() || (!deleted && !faultedSettles)) {
			// The answer is out of date, but the record with this key is gone all the same.
			if (stored?.idempotencyKey !== idempotencyKey) await forgetReplaced();
			else {
				holdAgain(stored, storedAt);
				const clearedUpTo = (): number =>
					Math.max(beforeTransition.sequence, horizonsClearedUpTo.get(id) ?? 0);
				// Also once a later attempt was faulted: what is stored needs the window all the same. Only what that
				// attempt needs is not forgotten.
				if (staleChangedReadBack) {
					let check = await readStoredNow(intentId, idempotencyKey);
					// Something else found or restored the key while the store was read, which may be older than that.
					while (
						(check.found === "nothing" || check.found === "other_key") &&
						foundSince(id, check.readAt)
					) {
						if (check.found !== "nothing") dropDisprovedRefusal(id, check.at);
						check = await readStoredNow(intentId, idempotencyKey);
					}
					// Whoever consumed it later would not ask.
					if (check.found !== "nothing") dropDisprovedRefusal(id, check.at);
					if (check.found === "same_key" || check.found === "no_answer") {
						if (check.found === "same_key") holdAgain(check.record, check.readAt);
						else holdAgainOnNoAnswer(restoreAtFor(id, check.readAt));
						if (stillNeedsHorizon(id, check.readAt)) {
							keepHorizon();
							// Other tabs have to know the window too, and nothing else writes it to that record.
							if (check.record !== undefined && needsTightening(check.record))
								await tightenStoredUnknown(intentId, idempotencyKey);
						}
					} else if (!superseded()) await forgetReplaced(Math.max(clearedUpTo(), check.readAt));
				} else if (!superseded() && clearedSinceSeen()) await forgetReplaced(clearedUpTo());
			}
			return freeze({ kind: "stale" as const });
		}
		/**
		 * When nothing was stored, for `forgetCommand`. Later once the store was asked again. For a faulted attempt
		 * that is later than the observation: what a registry may have stored before then is not there any more.
		 */
		let empty: EmptySince = {
			emptyAt: beforeTransition.sequence,
			observedEmptyAt: deleted ? seen.askedAt : beforeTransition.sequence,
		};
		// The command is not free while a record blocks it.
		const recordStays = (): Settlement =>
			durable && !applied
				? freeze({ kind: "unconfirmed" as const })
				: freeze({ kind: "settled" as const, cleared: false });
		/** `undefined` when nothing is stored, after a record with the key was found since `empty`. */
		const unlessGone = async (): Promise<Settlement | undefined> => {
			const { gone, ...asked } = await recheckGone(intentId, idempotencyKey);
			const { found, at, readAt, record } = asked;
			if ((found === "same_key" || found === "no_answer") && stillNeedsHorizon(id, readAt))
				keepHorizon();
			// Whoever consumed it later would not ask. Also when the answer is stale: the store told all the same.
			if (!gone) dropDisprovedRefusal(id, at);
			if (superseded()) return freeze({ kind: "stale" as const });
			if (gone) {
				empty = { emptyAt: at, observedEmptyAt: at };
				return undefined;
			}
			markSettled(intentId, idempotencyKey, observedBoundary.sequence);
			clearFaultForKey(intentId, idempotencyKey, upTo);
			// The record with this key is gone all the same. The horizon stays, as in `settle`.
			if (found === "other_key") promoteShadowed(intentId, idempotencyKey);
			if (found === "same_key") holdAgain(record, readAt);
			if (found === "no_answer") holdAgainOnNoAnswer(restoreAtFor(id, readAt));
			return recordStays();
		};
		/**
		 * Whether a record with the key was found since `empty`, or restored here: the attempt is not settled until
		 * the store has answered, so a recovery may store it meanwhile.
		 */
		const storedSince = (): boolean => foundSince(id, empty.observedEmptyAt);
		// Before anything is settled or forgotten, also for the unsent write that stood for the attempt.
		while (stored === undefined && storedSince()) {
			const kept = await unlessGone();
			if (kept !== undefined) return kept;
		}
		markSettled(intentId, idempotencyKey, observedBoundary.sequence);
		// What is known of the intent as of the observation. A record deleted here was compared just now.
		const known = durable ? beforeTransition : observedAt;
		let alreadyDeletedStore = false;
		/** What the undo below has to forget, once nothing is stored for the attempt that is settled either. */
		const undone: { forget?: (since: EmptySince) => Promise<void> } = {};
		/** Up to where the key itself is forgotten: a later admission that repeats it is not settled. */
		let ownCutoff = observedBoundary;
		const paired = durable ? undefined : faulted.get(intentId);
		savedInPage = heldInPage() ?? savedInPage;
		if (paired !== undefined) {
			if (stored === undefined) {
				// The unsent write that stood for the attempt is gone too, so there is nothing left to undo.
				if (isPairedUndoFor(paired, paired.record, observed)) {
					clearFaultForKey(intentId, idempotencyKey, upTo);
					const left = faulted.get(intentId);
					if (left?.record === paired.record)
						keepSentFaults(
							intentId,
							left.shadowedPeerKey,
							sentOf(left),
							left.handedSent,
							left.history?.connectedSent,
						);
					const { idempotencyKey: pairedKey } = paired.record;
					const pairedCutoff = ownCutoffOf(
						intentId,
						pairedKey,
						paired.order,
						paired.ownSaveMark,
						beforeTransition,
					);
					paired.takeBackAdmitted?.();
					// One delete is enough, asked for the settled attempt below when its command was saved.
					const deletePaired = !mayDeleteStore && paired.deleteRetryStore !== false;
					// The write to undo may be later than the observation, and is gone as of the transition.
					// With one key for both, what is remembered of it is forgotten below.
					if (pairedKey === idempotencyKey) {
						// Its admission was taken back above, so the cutoff stays that of the settled attempt: one in
						// between may still be brought back. The settled attempt may have saved its command after the
						// write to undo started, and what was saved for that one goes too unless one in between needs it.
						if (
							paired.deleteRetryStore !== false &&
							!admittedSince(intentId, idempotencyKey, ownCutoff.sequence)
						)
							ownCutoff = {
								sequence: ownCutoff.sequence,
								saveMark: Math.max(ownCutoff.saveMark, pairedCutoff.saveMark),
							};
					} else
						await forgetCommand(
							intentId,
							pairedKey,
							deletePaired,
							known,
							undefined,
							pairedCutoff,
							false,
							empty,
							undefined,
							// It was never sent, so that it is gone tells nothing about an earlier attempt with its key.
							false,
						);
				}
			} else if (isPairedUndoFor(paired, stored, observed)) {
				// The unsent write stood only for the attempt that is settled now. Nothing takes its place.
				clearFaultForKey(intentId, idempotencyKey, upTo);
				const beforeUndo = ++sequence;
				stored = await undoUnsent(
					paired.record,
					"begin",
					paired.order,
					paired.deleteRetryStore,
					undefined,
					paired.projected,
					paired,
					undefined,
					(forget) => {
						undone.forget = forget;
					},
				);
				if (stored === undefined) empty = { emptyAt: beforeUndo, observedEmptyAt: beforeUndo };
				alreadyDeletedStore = stored === undefined && paired.deleteRetryStore !== false;
				const left = faulted.get(intentId);
				// It could not be undone, and its own command was never saved: whatever undoes it later has to
				// ask for the delete of the settled one.
				if (
					stored !== undefined &&
					mayDeleteStore &&
					paired.deleteRetryStore === false &&
					left?.record === paired.record &&
					sentOf(left) === undefined
				) {
					// Recoveries that run now share it, so that only one of them asks.
					const owed = { key: idempotencyKey, cutoff: observedBoundary };
					if (left.settledKeyToDelete !== undefined) Object.assign(left.settledKeyToDelete, owed);
					else faulted.set(intentId, freeze({ ...withHandedSent(left), settledKeyToDelete: owed }));
				}
			}
		}
		// Whatever replaced the attempt may be gone only now. Keep the command for each surviving key
		// with its own revision until the store confirms that record is gone.
		while (stored === undefined && storedSince()) {
			const kept = await unlessGone();
			if (kept !== undefined) return kept;
		}
		if (undone.forget !== undefined) {
			await undone.forget(empty);
			// And again, because the stores were awaited.
			while (storedSince()) {
				const kept = await unlessGone();
				if (kept !== undefined) return kept;
			}
		}
		// Also when a fault was observed: this later attempt is settled, and nothing is stored, also when only the
		// unsent write that stood for it was, which is undone by now.
		if (stored === undefined && (failedReleaseKeys.get(id) ?? 0) < observedBoundary.sequence)
			failedReleaseKeys.delete(id);
		clearFaultForKey(intentId, idempotencyKey, upTo);
		// A later one admitted here kept its command only for the attempt settled now, when it was refused while
		// that one was faulted. With nothing stored, and nothing of the key running, held or restored, neither
		// needs it. What was saved after the last save of this runner is another one's, and stays.
		if (
			stored === undefined &&
			admittedSince(intentId, idempotencyKey, ownCutoff.sequence) &&
			!admittedSince(intentId, idempotencyKey, beforeTransition.sequence) &&
			(sendingKeys.get(id) ?? 0) === 0 &&
			!isHeldHere(intentId, idempotencyKey) &&
			!hasPendingHooklessBegin(intentId) &&
			(restoredKeys.get(id) ?? 0) <= beforeTransition.sequence &&
			// A peer may still bring back the record of one that did not leave the store empty itself.
			!hasUnclearedAdmittedSince(
				id,
				Math.max(ownCutoff.sequence, horizonsClearedUpTo.get(id) ?? 0),
			) &&
			!hasActivePendingRelease(id)
		)
			ownCutoff = {
				sequence: beforeTransition.sequence,
				saveMark: Math.max(ownCutoff.saveMark, latestOwnSaveMark.get(id) ?? ownCutoff.saveMark),
			};
		const forgotten = await forgetCommand(
			intentId,
			idempotencyKey,
			stored === undefined && mayDeleteStore && !alreadyDeletedStore,
			stored === undefined ? known : undefined,
			keepOwnSinceFor(ownCutoff),
			ownCutoff,
			false,
			stored === undefined ? empty : undefined,
		);
		// Otherwise the horizon is forgotten by now, unless another attempt needs it.
		if (
			(forgotten.kind === "same_key" || forgotten.kind === "no_answer") &&
			stillNeedsHorizon(id, forgotten.readAt)
		)
			keepHorizon();
		if (forgotten.kind === "same_key") {
			holdAgain(forgotten.record, forgotten.readAt);
			return recordStays();
		}
		if (forgotten.kind === "no_answer") {
			// A record that nothing here has found may be there all the same. The undo may have dropped the key.
			holdAgainOnNoAnswer(restoreAtFor(id, forgotten.readAt));
			if (ownObservedOnNoAnswer(id, intentId, idempotencyKey, forgotten)) return recordStays();
		}
		if (stored !== undefined && stored.idempotencyKey !== idempotencyKey) await forgetReplaced();
		return freeze({
			kind: "settled" as const,
			cleared: stored === undefined && faulted.get(intentId) === undefined,
		});
	}

	/**
	 * Intents whose unresolved fence could not be verified in durable storage after an ambiguous
	 * store result (a write whose acknowledgement failed, then a preservation that failed too). This
	 * is a runner-local safety fence only: it blocks this runner, it cannot protect another tab or a
	 * reloaded page, which see whatever the store kept. See DESIGN.md, "Storage faults".
	 *
	 * With `undo`, `record` is a write whose attempt was never sent and that could not be confirmed
	 * undone. Recovering it only repeats that conditional undo: it never creates a record. It fences
	 * nothing that was sent, so it gives way to the fault of a newer sent attempt. An older one is kept
	 * with it as `fencedSent` instead: the record may still be stored, and must then be replaced by that
	 * attempt, not stand for it.
	 */
	const faulted = new Map<string, FaultEntry>();
	/**
	 * How often a preservation or an undo failed here. A call that waited compares it with the value it
	 * started from, because a fault may have come and been recovered meanwhile.
	 */
	let faultGeneration = 0;
	/** Whether this runner holds a fault now, or had one since `startFaultGen` was read. */
	const faultedSince = (startFaultGen: number): boolean =>
		faulted.size > 0 || faultGeneration !== startFaultGen;
	interface SentAttempt {
		readonly record: IntentRecord;
		/** This attempt's own command, when known, including its original revision. */
		readonly projected?: ProjectedCommand;
		/**
		 * The `sequence` taken in the store callback that created the attempt's record or claimed it. Of
		 * two sent attempts of one intent, the one with the higher value is the newer, however long either
		 * waited before its callback ran.
		 */
		readonly order: number;
		/** The `mark()` up to which a save may be the attempt's own, as far as known. */
		readonly ownSaveMark?: number;
	}
	interface FaultEntry extends SentAttempt {
		readonly undo?: UnsentWrite;
		/** With `undo`: whether the application's store may hold the command. See `undoUnsent`. */
		readonly deleteRetryStore?: boolean;
		/** With `undo: "begin"`: the sent attempt whose only fence is `record`. See `undoUnsent`. */
		readonly fencedSent?: SentAttempt;
		/** Live keys held during undo or on a standalone sent fault until recovery or settlement. */
		readonly handedSent?: ReadonlyMap<string, SentAttempt>;
		/** With `undo: "begin"`: the same admission's preservation history, including during recovery. */
		readonly history?: PreserveHistory;
		/**
		 * The key of the peer's record that the sent attempt was last known to rely on. A preservation that
		 * finds that record again keeps the attempt in `shadowedSent`.
		 */
		readonly shadowedPeerKey?: string;
		/**
		 * With `undo: "begin"`: a key settled here while `record` could not be undone. The application's store
		 * is asked to delete its command once `record` is.
		 */
		readonly settledKeyToDelete?: DeferredDelete;
		/** With `undo: "begin"`: what takes back the `noteAdmitted` of the submission that wrote `record`. */
		readonly takeBackAdmitted?: () => void;
		/** With `undo: "begin"`: see `UnsentAdmission`. */
		readonly ambiguousOrder?: true;
	}
	/**
	 * A delete still owed to the application's store. One object is shared by the fault and by every
	 * recovery that repeats its undo: the first one that may delete takes the key, so that overlapping
	 * recoveries ask once. An undo that fails leaves it.
	 */
	interface DeferredDelete {
		key: string | undefined;
		/** Up to where the key was settled: what was saved for it later belongs to another admission. */
		cutoff: Boundary;
	}
	/**
	 * `base`, with the stricter retry horizon of `base` and `other` when both have one key and one intent (a
	 * custom `newKey` may give two intents one key): the server may have seen the key as early as the earlier
	 * of the two. `base` itself when that changes nothing.
	 */
	function tightenRecord(base: IntentRecord, other: IntentRecord): IntentRecord {
		if (base.intentId !== other.intentId || base.idempotencyKey !== other.idempotencyKey)
			return base;
		if (!looserHorizon(base, other) && base.updatedAt >= other.updatedAt) return base;
		return freeze({
			...base,
			createdAt: Math.min(base.createdAt, other.createdAt),
			sentAt: Math.min(base.sentAt, other.sentAt),
			updatedAt: Math.max(base.updatedAt, other.updatedAt),
			attempts: Math.max(base.attempts, other.attempts),
			retentionMs:
				base.retentionMs === null || other.retentionMs === null
					? null
					: Math.min(base.retentionMs, other.retentionMs),
		});
	}
	interface UnguardedMerge {
		sent?: SentAttempt;
		readonly asked: IntentRecord;
		readonly after: IntentRecord;
	}
	type PreserveObservation =
		| { readonly before: string; readonly after: string; readonly sent?: SentAttempt }
		| UnguardedMerge;
	interface PreserveHistory {
		/** Before and after bytes identify a merge. Only reachable edges can hand off an attempt. */
		readonly preservedEdges: Map<string, Map<string, SentAttempt | undefined>>;
		unguardedMerges?: UnguardedMerge[];
		/** A parked answer whose connection to this write was established later. */
		connectedSent?: SentAttempt;
	}
	function addEdge(
		edges: PreserveHistory["preservedEdges"],
		before: string,
		after: string,
		sent?: SentAttempt,
	): void {
		const next = edges.get(before) ?? new Map<string, SentAttempt | undefined>();
		const previous = next.get(after);
		next.set(after, sent === undefined ? previous : newerSent(previous, sent));
		edges.set(before, next);
	}
	/** Only follow merges starting at our write. An intervening peer claim breaks the chain. */
	function reachablePreserved(
		written: IntentRecord,
		edges: PreserveHistory["preservedEdges"] | undefined,
	): Set<string> {
		const start = serializeIntentRecord(written);
		const reachable = new Set([start]);
		for (const before of reachable) {
			for (const after of edges?.get(before)?.keys() ?? []) reachable.add(after);
		}
		reachable.delete(start);
		return reachable;
	}
	/** Without a guard, accept only the exact merge the registry could have made over this base. */
	function matchesExactPreserveMerge(
		base: IntentRecord,
		asked: IntentRecord,
		result: IntentRecord,
	): boolean {
		// A retry's attempts could mask a peer claim made between the write and this merge.
		if (asked.attempts > base.attempts) return false;
		if (base.intentId !== asked.intentId || base.idempotencyKey !== asked.idempotencyKey)
			return false;
		const merged = tightenRecord(base, asked);
		return (
			result.intentId === base.intentId &&
			result.idempotencyKey === base.idempotencyKey &&
			result.kind === base.kind &&
			result.resourceDigest === base.resourceDigest &&
			result.revisionDigest === base.revisionDigest &&
			result.status === "unknown" &&
			result.createdAt === merged.createdAt &&
			result.sentAt === merged.sentAt &&
			result.attempts === merged.attempts &&
			result.retentionMs === merged.retentionMs &&
			result.updatedAt >= merged.updatedAt
		);
	}
	/** Answers may arrive in reverse order, even before a hookless registry identifies the write. */
	function connectMerges(written: IntentRecord, history: PreserveHistory): void {
		const { preservedEdges, unguardedMerges } = history;
		const connect = (sent: SentAttempt, after: IntentRecord | undefined): void => {
			if (liveSent(sent) === undefined) return;
			const attempt =
				after === undefined
					? sent
					: sentAttempt(
							tightenRecord(sent.record, after),
							sent.order,
							sent.ownSaveMark,
							sent.projected,
						);
			history.connectedSent = newerSent(liveSent(history.connectedSent), attempt);
		};
		const pending = new Set([serializeIntentRecord(written)]);
		for (const before of pending) {
			const base = parseIntentRecord(written.intentId, before);
			if (base === undefined) continue;
			for (const { asked, after, sent } of unguardedMerges ?? []) {
				if (!matchesExactPreserveMerge(base, asked, after)) continue;
				addEdge(preservedEdges, before, serializeIntentRecord(after));
				if (sent !== undefined) connect(sent, after);
			}
			for (const [after, sent] of preservedEdges.get(before) ?? []) {
				pending.add(after);
				if (sent !== undefined) connect(sent, parseIntentRecord(written.intentId, after));
			}
		}
	}
	function observePreserve(
		history: PreserveHistory | undefined,
		observation: PreserveObservation,
		written?: IntentRecord,
	): PreserveHistory {
		const next: PreserveHistory = history ?? { preservedEdges: new Map() };
		if ("before" in observation)
			addEdge(next.preservedEdges, observation.before, observation.after, observation.sent);
		else {
			next.unguardedMerges ??= [];
			const asked = serializeIntentRecord(observation.asked);
			const after = serializeIntentRecord(observation.after);
			const match = next.unguardedMerges.find(
				(merge) =>
					serializeIntentRecord(merge.asked) === asked &&
					serializeIntentRecord(merge.after) === after,
			);
			if (match === undefined) next.unguardedMerges.push({ ...observation });
			else if (observation.sent !== undefined) match.sent = newerSent(match.sent, observation.sent);
		}
		if (written !== undefined) connectMerges(written, next);
		return next;
	}
	/**
	 * `record`, with the retry window that `appliedHorizons` holds for its key, and that of a record which a
	 * release that is not confirmed yet has deleted. `sentAt`, `retentionMs` and `updatedAt` take the stricter value.
	 * Its `createdAt` and `attempts` stay its own, and it is `record` itself when that changes nothing. For whatever is stored or held for the attempt with
	 * `persistForOrder`, without the horizons of attempts that a release told apart from that one, or may have
	 * when it is not confirmed yet: once it is, neither bounds the other. The horizon of an attempt that a
	 * confirmed release ended does not count at all, also when another release of it is still pending.
	 */
	function withAppliedHorizon(record: IntentRecord, persistForOrder?: number): IntentRecord {
		const id = pendingKey(record.intentId, record.idempotencyKey);
		const released = releasedKeys.get(id) ?? 0;
		let bounded = record;
		const counts = ({ order }: AppliedHorizon): boolean =>
			order > released &&
			(persistForOrder === undefined || !separatedByRelease(id, order, persistForOrder));
		for (const applied of appliedHorizons.get(id) ?? [])
			if (counts(applied)) bounded = tightenWindow(bounded, applied.record);
		for (const { at, horizon } of pendingReleases.get(id) ?? [])
			if (at > 0 && horizon !== undefined && counts(horizon))
				bounded = tightenWindow(bounded, horizon.record);
		return bounded;
	}
	/**
	 * Whether a release ended only the earlier of the attempts with the two orders, or may have when it is not
	 * confirmed yet. Either order may be the earlier one: a fault may be older than what was applied since.
	 */
	function separatedByRelease(id: string, one: number, other: number): boolean {
		return (
			releasedBetween(id, one, other) ||
			pendingReleaseBetween(id, Math.min(one, other), Math.max(one, other))
		);
	}
	/**
	 * `base`, of the attempt with `order`, with the stricter retry horizon of `base` and `sent` when they share
	 * a key and no release ended only one of them. When a release that is not confirmed yet may have ended
	 * `sent` alone, `appliedHorizons` keeps that horizon instead, until the release is.
	 */
	function withSentHorizon(
		base: IntentRecord,
		order: number,
		sent: SentAttempt | undefined,
	): IntentRecord {
		if (sent === undefined) return base;
		const { intentId, idempotencyKey } = sent.record;
		if (base.intentId !== intentId || base.idempotencyKey !== idempotencyKey) return base;
		const id = pendingKey(intentId, idempotencyKey);
		if (releasedBetween(id, sent.order, order)) return base;
		const [earlier, later] = [Math.min(sent.order, order), Math.max(sent.order, order)];
		if (!pendingReleaseBetween(id, earlier, later)) return tightenRecord(base, sent.record);
		if (sent.order < order) keepAppliedHorizon(sent.record, sent.order);
		return base;
	}
	/**
	 * Whether `current` is `record`, the attempt with `order`, or what that became: see `continuesAttempt`. An
	 * earlier attempt that was applied meanwhile may have given it a stricter retry window.
	 */
	function continuesBounded(current: IntentRecord, record: IntentRecord, order: number): boolean {
		return (
			continuesAttempt(current, record) ||
			continuesAttempt(current, withAppliedHorizon(record)) ||
			continuesAttempt(current, withAppliedHorizon(record, order))
		);
	}
	const withOwnSaveMark = (ownSaveMark: number | undefined) =>
		ownSaveMark === undefined ? {} : { ownSaveMark };
	const sentAttempt = (
		record: IntentRecord,
		order: number,
		ownSaveMark: number | undefined,
		projected: ProjectedCommand | undefined,
	): SentAttempt =>
		freeze({ record, order, ...withOwnSaveMark(ownSaveMark), ...withProjected(projected) });
	/**
	 * The newer of the two. When they share a key, and no release told them apart, it keeps the stricter retry
	 * horizon and the later save of both: the older one may have saved its command last.
	 */
	const newerSent = (held: SentAttempt | undefined, sent: SentAttempt): SentAttempt => {
		if (held === undefined) return sent;
		const [winner, other] = sent.order > held.order ? [sent, held] : [held, sent];
		const record = withSentHorizon(winner.record, winner.order, other);
		const { intentId, idempotencyKey } = winner.record;
		const savedAsOne =
			other.record.intentId === intentId &&
			other.record.idempotencyKey === idempotencyKey &&
			!separatedByRelease(pendingKey(intentId, idempotencyKey), winner.order, other.order);
		const ownSaveMark =
			savedAsOne && winner.ownSaveMark !== undefined && other.ownSaveMark !== undefined
				? Math.max(winner.ownSaveMark, other.ownSaveMark)
				: winner.ownSaveMark;
		const projected =
			winner.projected ??
			(savedAsOne && record.revisionDigest === other.record.revisionDigest
				? other.projected
				: undefined);
		return record === winner.record &&
			ownSaveMark === winner.ownSaveMark &&
			projected === winner.projected
			? winner
			: sentAttempt(record, winner.order, ownSaveMark, projected);
	};
	const liveSent = (attempt: SentAttempt | undefined): SentAttempt | undefined => {
		if (attempt === undefined) return undefined;
		const attemptId = pendingKey(attempt.record.intentId, attempt.record.idempotencyKey);
		if (
			(settledKeys.get(attemptId) ?? 0) > attempt.order ||
			(releasedKeys.get(attemptId) ?? 0) > attempt.order
		)
			return undefined;
		return attempt;
	};
	/** Keep each key until undo chooses a fence. Settling the newest key can expose an older one. */
	type SentSource = SentAttempt | ReadonlyMap<string, SentAttempt> | undefined;
	function addHandedSent(next: Map<string, SentAttempt>, attempt: SentAttempt): void {
		const live = liveSent(attempt);
		if (live === undefined) return;
		const key = pendingKey(live.record.intentId, live.record.idempotencyKey);
		next.set(key, newerSent(liveSent(next.get(key)), live));
	}
	function mergeHandedSent(...sources: SentSource[]): Map<string, SentAttempt> {
		const next = new Map<string, SentAttempt>();
		for (const source of sources) {
			if (source === undefined) continue;
			if ("record" in source) addHandedSent(next, source);
			else for (const attempt of source.values()) addHandedSent(next, attempt);
		}
		return next;
	}
	function newestLiveSent(...sources: SentSource[]): SentAttempt | undefined {
		let newest: SentAttempt | undefined;
		for (const attempt of mergeHandedSent(...sources).values()) newest = newerSent(newest, attempt);
		return newest;
	}
	/** The write is gone. Its surviving handoffs still need a fence of their own. */
	function keepSentFaults(
		intentId: string,
		peer: string | undefined,
		...sources: SentSource[]
	): void {
		const handedSent = mergeHandedSent(...sources);
		const remaining = newestLiveSent(handedSent);
		if (remaining === undefined) faulted.delete(intentId);
		else
			faulted.set(
				intentId,
				freeze({
					...remaining,
					...(handedSent.size > 1 ? { handedSent } : {}),
					...withShadowedPeer(peer),
				}),
			);
	}
	/** A fault must expose the strictest retry window already known for its key. */
	function boundSentAttempt({ record, order, ownSaveMark, projected }: SentAttempt): SentAttempt {
		let bounded = withAppliedHorizon(record, order);
		for (const source of heldAttempts(record)) bounded = withSentHorizon(bounded, order, source);
		return sentAttempt(bounded, order, ownSaveMark, projected);
	}
	/** A missing write leaves each of its live handoffs in need of a verified fence. */
	function holdSurvivingSent(
		intentId: string,
		peerKey: string | undefined,
		surviving: ReadonlyMap<string, SentAttempt>,
	): void {
		const bounded = new Map<string, SentAttempt>();
		for (const attempt of surviving.values()) {
			if (liveSent(attempt) !== undefined) addHandedSent(bounded, boundSentAttempt(attempt));
		}
		if (bounded.size === 0) return;
		const held = faulted.get(intentId);
		if (held === undefined) {
			keepSentFaults(intentId, peerKey, bounded);
			return;
		}
		const peer = peerKey ?? held.shadowedPeerKey;
		if (held.undo === "begin") {
			if ((newestLiveSent(bounded)?.order ?? -1) >= held.order) {
				held.takeBackAdmitted?.();
				keepSentFaults(
					intentId,
					peer,
					sentOf(held),
					held.handedSent,
					held.history?.connectedSent,
					bounded,
				);
			} else {
				faulted.set(
					intentId,
					freeze({ ...withHandedSent(held, bounded), ...withShadowedPeer(peer) }),
				);
			}
		} else keepSentFaults(intentId, peer, sentOf(held), held.handedSent, bounded);
	}
	/** Never change a map held by a previous snapshot of the fault. */
	function withHandedSent(held: FaultEntry, ...sources: SentSource[]): FaultEntry {
		const { fencedSent, handedSent, ...rest } = held;
		const next = mergeHandedSent(handedSent, fencedSent, ...sources);
		const newest = newestLiveSent(next);
		return newest === undefined ? rest : { ...rest, handedSent: next, fencedSent: newest };
	}
	/** The sent attempt that `held` keeps without a verified fence, if any. */
	const sentOf = (held: FaultEntry | undefined): SentAttempt | undefined =>
		held === undefined || held.undo !== undefined
			? held?.fencedSent
			: sentAttempt(held.record, held.order, held.ownSaveMark, held.projected);
	/** Include a stricter window held behind a newer handoff until this key is cleared. */
	function heldAttempts({
		intentId,
		idempotencyKey,
	}: IntentRecord): readonly (SentAttempt | undefined)[] {
		const held = faulted.get(intentId);
		return [
			sentOf(held),
			held?.handedSent?.get(pendingKey(intentId, idempotencyKey)),
			shadowedSent.get(intentId)?.sent,
		];
	}
	/** What is unresolved about a faulted intent: the attempt that was sent, else the write to undo. */
	const faultedRecord = (held: FaultEntry): IntentRecord => held.fencedSent?.record ?? held.record;
	/** An unsent replacement may share the sent attempt's key but have a different revision. */
	function commandForRecord(record: IntentRecord, durable: boolean): ProjectedCommand | undefined {
		const { intentId, idempotencyKey } = record;
		if (!durable) {
			const held = faulted.get(intentId);
			const attempt = held?.fencedSent ?? held;
			if (attempt?.record.idempotencyKey === idempotencyKey && sameAttempt(attempt.record, record))
				return attempt.projected;
		}
		return commands.get(intentId)?.keys.get(idempotencyKey)?.command;
	}
	/**
	 * Whether `record`, read from storage, is still the unsent write that `held` has to undo and that
	 * stands for a sent attempt. That attempt is then what is unresolved, not `record`. Once a peer
	 * changed the record, it is the peer's and counts by itself.
	 */
	const isUnchangedPairedUndo = (held: FaultEntry | undefined, record: IntentRecord): boolean =>
		held?.undo === "begin" &&
		held.fencedSent !== undefined &&
		held.record.idempotencyKey === record.idempotencyKey &&
		(serializeIntentRecord(held.record) === serializeIntentRecord(record) ||
			reachablePreserved(held.record, held.history?.preservedEdges).has(
				serializeIntentRecord(record),
			));
	/** `isUnchangedPairedUndo`, and the attempt it stands for is still `sent`, not a later one. */
	const isPairedUndoFor = (
		held: FaultEntry | undefined,
		record: IntentRecord,
		sent: IntentRecord,
	): boolean =>
		isUnchangedPairedUndo(held, record) &&
		held?.fencedSent?.record.idempotencyKey === sent.idempotencyKey &&
		sameAttempt(held.fencedSent.record, sent);
	const withProjected = (projected: ProjectedCommand | undefined) =>
		projected === undefined ? {} : { projected };
	const withShadowedPeer = (shadowedPeerKey: string | undefined) =>
		shadowedPeerKey === undefined ? {} : { shadowedPeerKey };
	const withSettledKey = (settledKeyToDelete: DeferredDelete | undefined) =>
		settledKeyToDelete === undefined ? {} : { settledKeyToDelete };

	/** A submission admitted here whose command is not sent yet, so that its record may still be undone. */
	interface UnsentAdmission {
		readonly intentId: string;
		readonly key: string;
		/** The record created by this admission, before a preservation here can change it. */
		written?: IntentRecord;
		/** Set as soon as the submission starts undoing its write. */
		cancelled?: CancelledUnsent;
		history?: PreserveHistory;
		/** The newest earlier attempt that was sent and found this record as its only fence. */
		fencedSent?: SentAttempt;
		handedSent?: Map<string, SentAttempt>;
		/** With `fencedSent`: see `FaultEntry`. */
		shadowedPeerKey?: string;
		/** What takes back the `noteAdmitted` of this admission, once it is noted, or makes it final. */
		takeBackAdmitted?: () => void;
		commitAdmitted?: () => void;
		/** The `mark()` up to which a save may be this admission's own. */
		ownSaveMark?: number;
		/** That of `noteAdmitted`, once it is noted. */
		order?: number;
		/**
		 * The registry called no hook that told of the id and key that it answered, and another admission with
		 * the key was noted while its `begin()` ran. Which of the two records was created last is then not
		 * relied on: without a hook, `order` only tells which was confirmed last. What is stored may be the
		 * other one's, also when it has the bytes of this one.
		 */
		ambiguousOrder?: true;
		/** See `beginUnsaved`. */
		readonly endUnsaved: (mayHaveCommitted: boolean) => void;
	}
	/** An undo may miss an unguarded merge whose answer has yet to connect it to this write. */
	interface CancelledUnsent {
		readonly intentId: string;
		readonly key: string;
		readonly written: IntentRecord;
		readonly order: number;
		history?: PreserveHistory;
		fencedSent?: SentAttempt;
		handedSent?: Map<string, SentAttempt>;
		readonly shadowedPeerKey?: string;
		readonly takeBackAdmitted?: () => void;
		readonly deleteRetryStore: boolean;
		readonly ownSaveMark?: number;
		readonly command?: ProjectedCommand;
	}
	const cancelledUnsent = new Map<string, CancelledUnsent>();
	function clearCancelled(id: string, written: IntentRecord): void {
		if (cancelledUnsent.get(id)?.written === written) cancelledUnsent.delete(id);
	}
	/** An observation can connect an earlier merge as well as hand over its own attempt. */
	function refreshHandoffs(
		entry: UnsentAdmission | CancelledUnsent,
		...sources: SentSource[]
	): void {
		entry.handedSent = mergeHandedSent(
			entry.handedSent,
			entry.fencedSent,
			entry.history?.connectedSent,
			...sources,
		);
		const newest = newestLiveSent(entry.handedSent);
		if (newest === undefined) delete entry.fencedSent;
		else entry.fencedSent = newest;
	}
	/** Overlapping recoveries of the same write may have learned different parts of its history. */
	function retainCancelled(cancelled: CancelledUnsent): void {
		const { intentId, key, written, order, history } = cancelled;
		const id = pendingKey(intentId, key);
		const previous = cancelledUnsent.get(id);
		if (previous !== undefined && previous.order > order) return;
		if (previous?.written === written) {
			const prior = previous.history;
			if (prior !== undefined && history !== prior) {
				if (history !== undefined) {
					for (const [before, edges] of history.preservedEdges)
						for (const [after, sent] of edges) addEdge(prior.preservedEdges, before, after, sent);
					for (const merge of history.unguardedMerges ?? []) observePreserve(prior, merge);
					connectMerges(written, prior);
				}
				cancelled.history = prior;
			}
			refreshHandoffs(cancelled, history?.connectedSent, previous.handedSent, previous.fencedSent);
		}
		cancelledUnsent.delete(id);
		cancelledUnsent.set(id, cancelled);
		dropOldest(cancelledUnsent);
	}
	/** By `pendingKey`, from the store callback that creates the record. */
	const unsentPending = new Map<string, UnsentAdmission>();
	function beginUnsent(intentId: string, key: string): UnsentAdmission {
		const entry: UnsentAdmission = { intentId, key, endUnsaved: beginUnsaved(intentId, key) };
		unsentPending.set(pendingKey(intentId, key), entry);
		return entry;
	}
	/** `noteAdmitted` for `entry`. */
	function noteUnsent(entry: UnsentAdmission, order: number): void {
		const { takeBack, commit } = noteAdmitted(entry.intentId, entry.key, order);
		entry.order = order;
		entry.takeBackAdmitted = takeBack;
		entry.commitAdmitted = commit;
	}
	function endUnsent(entry: UnsentAdmission): void {
		const id = pendingKey(entry.intentId, entry.key);
		if (unsentPending.get(id) === entry) unsentPending.delete(id);
	}
	/**
	 * End an admission that is neither sent nor undone, because `begin()` failed or its run was not
	 * committed. A sent attempt it stood for is faulted, because nothing confirms a fence for it. With
	 * `mayHaveCommitted`, `begin()` threw after its callback created the record: that may be stored, and
	 * its command was never saved, so no store may be asked to delete it once the record is settled. It then
	 * also still counts as admitted.
	 */
	function giveUpUnsent(entry: UnsentAdmission, mayHaveCommitted: boolean): void {
		endUnsent(entry);
		entry.endUnsaved(mayHaveCommitted);
		if (mayHaveCommitted) {
			entry.commitAdmitted?.();
			if (entry.order !== undefined) mark(intentReplacedAt, entry.intentId, entry.order);
		} else entry.takeBackAdmitted?.();
		const surviving = mergeHandedSent(
			entry.fencedSent,
			entry.handedSent,
			entry.history?.connectedSent,
		);
		if (surviving.size === 0) return;
		faultGeneration += 1;
		holdSurvivingSent(entry.intentId, entry.shadowedPeerKey, surviving);
	}
	/**
	 * How often this runner removed a record, or an undo here may have. A preservation that compares it
	 * knows whether the record it found may be gone by the time it hears of it.
	 */
	let removals = 0;
	/**
	 * The last `MAX_RETIRED_KEYS` keys whose record was counted in `removals`, oldest first, by `pendingKey`,
	 * each with the value of that count then.
	 */
	const keyRemovals = new Map<string, number>();
	/** This runner removed the record with this key, or may have. */
	function noteRemoval(intentId: string, idempotencyKey: string): void {
		removals += 1;
		mark(keyRemovals, pendingKey(intentId, idempotencyKey), removals);
	}
	/** Whether a transition that was to delete a record did, or found nothing. A throw may have, too. */
	const mayHaveRemoved = (result: Awaited<ReturnType<IntentRegistry["transition"]>>): boolean =>
		result.changed || result.record === undefined;
	/** The overlapping undos of one record `begin()` created: two recoveries may repeat the same one. */
	interface UndoBucket {
		/**
		 * One per undo, from just before the store is asked. Each resolves once the store has answered it or
		 * thrown, and never rejects.
		 */
		readonly active: Map<Promise<void>, IntentRecord>;
		/**
		 * Whether a preservation waited for any of them, and is about to restore a sent attempt. It then
		 * holds for all that overlap, whichever of them ends last.
		 */
		waited: boolean;
	}
	/** By `pendingKey`: the undos running now, of a submission or of a recovery. */
	const undoingBegin = new Map<string, UndoBucket>();
	/**
	 * For the same key, wait only when preservation could leave an unsent revision in place.
	 * With matching revisions the merged record already fences the sent command, and a later
	 * attempt can finish while the store is still confirming an earlier deletion.
	 * For another key (no `sent`), wait for every undo of the record we found.
	 */
	function blockingUndos(id: string, sent?: IntentRecord): Promise<void>[] {
		const undos = undoingBegin.get(id);
		if (undos === undefined) return [];
		const blocking: Promise<void>[] = [];
		for (const [done, written] of undos.active) {
			if (sent === undefined || sent.revisionDigest !== written.revisionDigest) blocking.push(done);
		}
		if (blocking.length > 0) undos.waited = true;
		return blocking;
	}
	/** Test for a conflicting undo without telling it that a preservation has waited. */
	function hasBlockingUndo(id: string, sent: IntentRecord): boolean {
		for (const written of undoingBegin.get(id)?.active.values() ?? []) {
			if (sent.revisionDigest !== written.revisionDigest) return true;
		}
		return false;
	}
	/** Count a release of the key as not confirmed until `end`. See `pendingReleases`. */
	function beginRelease(id: string): {
		/** The last run of the store callback deleted the record of `horizon` at `at`, or with 0 did not. */
		readonly deletedAt: (at: number, horizon?: AppliedHorizon) => void;
		/** Whether any run of it did. */
		readonly deletedOnce: () => boolean;
		/** What the last run of it deleted, if anything. */
		readonly deletedHorizon: () => AppliedHorizon | undefined;
		readonly end: () => void;
	} {
		let finish = () => {};
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const entry: PendingRelease = { at: 0, done };
		const entries = pendingReleases.get(id) ?? new Set<PendingRelease>();
		pendingReleases.set(id, entries);
		entries.add(entry);
		let once = false;
		return {
			deletedAt: (at, horizon) => {
				entry.at = at;
				entry.horizon = horizon;
				if (at > 0) once = true;
			},
			deletedOnce: () => once,
			deletedHorizon: () => entry.horizon,
			end: () => {
				entries.delete(entry);
				if (entries.size === 0) pendingReleases.delete(id);
				finish();
			},
		};
	}
	/** Returns what the undo shares with those it overlaps, and what ends it. */
	function beginUndo(written: IntentRecord): [UndoBucket, () => void] {
		const id = pendingKey(written.intentId, written.idempotencyKey);
		let finish = () => {};
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const bucket = undoingBegin.get(id) ?? {
			active: new Map<Promise<void>, IntentRecord>(),
			waited: false,
		};
		undoingBegin.set(id, bucket);
		bucket.active.set(done, written);
		return [
			bucket,
			() => {
				bucket.active.delete(done);
				if (bucket.active.size === 0) undoingBegin.delete(id);
				finish();
			},
		];
	}
	/**
	 * How many `begin()` calls run now of a registry other than the kit's. It may never call the admission
	 * hook, or pass it on and still answer with an intent id of its own: whose record it created is known here
	 * only once it answers.
	 */
	let hooklessBegins = 0;
	/**
	 * Of those, how many run for each intent, also when only their hook told of it, and how many for an intent
	 * that could not be identified.
	 */
	const hooklessIntentBegins = new Map<string, number>();
	let hooklessUnknownIntentBegins = 0;
	/** Whether such a registry has answered with an intent id of its own, so that any call may be for any intent. */
	let customHooklessIntentIds = false;
	/**
	 * The last `MAX_RETIRED_KEYS` intent ids calculated here for which such a registry has answered, oldest
	 * first, each with the id that it answered with.
	 */
	const mappedIntentId = new Map<string, string>();
	/**
	 * Whether a call of such a registry runs now whose intent is not known here: without Web Crypto it holds no
	 * claim, and with ids of the registry's own its claim is on the id calculated here, which is not the one
	 * the registry will answer with. Any intent may then be the one it submits.
	 */
	function unmappedHooklessInflight(): boolean {
		return hooklessUnknownIntentBegins > 0 || (customHooklessIntentIds && hooklessBegins > 0);
	}
	/** Whether one of those calls may have created the record of `intentId` without telling anyone yet. */
	function hasPendingHooklessBegin(intentId: string): boolean {
		if (customHooklessIntentIds) return hooklessBegins > 0;
		return hooklessUnknownIntentBegins > 0 || (hooklessIntentBegins.get(intentId) ?? 0) > 0;
	}
	/**
	 * By intent: how many `begin()` calls of the kit's own registry run now whose hook found a record that was
	 * there before. Such a call says nothing of that record until it answers or throws.
	 */
	const hookedFoundIntentBegins = new Map<string, number>();
	/**
	 * Whether a call that runs now may have created or found a record of `intentId` that nothing here knows of yet.
	 * The horizons of the intent are then only held (`forgetHorizonsAfterHookless`). Any call of another registry
	 * may: that it uses intent ids of its own is known only once it has answered. Only for the horizons:
	 * whether a record may be deleted is up to `hasPendingHooklessBegin`.
	 */
	function hasPendingHorizonBegin(intentId: string): boolean {
		return hooklessBegins > 0 || (hookedFoundIntentBegins.get(intentId) ?? 0) > 0;
	}
	/** Count a call of the kit's own registry in `hookedFoundIntentBegins` while its hook has found a record. */
	function beginFoundHold(): {
		/** The hook ran, and found a record of `id`, or none. An earlier run was not committed. */
		readonly track: (id: string | undefined) => void;
		/** Returns what `forgetHeldHorizons` does. Calling it again does nothing. */
		readonly end: () => HeldEntries;
	} {
		let tracked: string | undefined;
		let hadFoundHold = false;
		let ended = false;
		const count = (id: string, by: 1 | -1): void => {
			const running = (hookedFoundIntentBegins.get(id) ?? 0) + by;
			if (running === 0) hookedFoundIntentBegins.delete(id);
			else hookedFoundIntentBegins.set(id, running);
		};
		const track = (id: string | undefined): void => {
			if (tracked !== undefined) count(tracked, -1);
			tracked = id;
			if (id === undefined) return;
			count(id, 1);
			hadFoundHold = true;
		};
		return {
			track: (id) => {
				if (!ended) track(id);
			},
			end: () => {
				if (ended) return [];
				track(undefined);
				ended = true;
				// Also when only an earlier run found one: something may be held for that.
				return hadFoundHold ? forgetHeldHorizons() : [];
			},
		};
	}
	/** Count a call for `intentId`. */
	function beginHookless(intentId: string | undefined): {
		/**
		 * Count it for `id` too, the intent that its hook told of, instead of the one told before: an earlier run
		 * of the store callback was not committed.
		 */
		readonly track: (id: string | undefined) => void;
		/** End both. Returns what `forgetHeldHorizons` does. Calling it again does nothing. */
		readonly end: () => HeldEntries;
	} {
		const count = (id: string, by: 1 | -1): void => {
			const running = (hooklessIntentBegins.get(id) ?? 0) + by;
			if (running === 0) hooklessIntentBegins.delete(id);
			else hooklessIntentBegins.set(id, running);
		};
		let tracked: string | undefined;
		let ended = false;
		const track = (id: string | undefined): void => {
			if (tracked !== undefined) count(tracked, -1);
			tracked = id;
			if (id !== undefined) count(id, 1);
		};
		hooklessBegins += 1;
		if (intentId === undefined) hooklessUnknownIntentBegins += 1;
		else count(intentId, 1);
		return {
			track: (id) => {
				if (!ended) track(id);
			},
			end: () => {
				if (ended) return [];
				track(undefined);
				ended = true;
				hooklessBegins -= 1;
				if (hooklessBegins === 0) pendingOtherKey.clear();
				if (intentId === undefined) hooklessUnknownIntentBegins -= 1;
				else count(intentId, -1);
				return forgetHeldHorizons();
			},
		};
	}
	/**
	 * While there are such calls: the sent attempts that found a record this runner knows nothing
	 * of, by the `pendingKey` of that record. The call that turns out to have admitted it takes them over, with
	 * the key of the peer's record that the attempt relied on before (`shadowedPeerKey` of `FaultEntry`).
	 */
	interface PendingHandoff {
		sent?: SentAttempt;
		handedSent?: Map<string, SentAttempt>;
		shadowedPeerKey?: string;
		/** Only the admission that wrote the starting record may undo these merges. */
		history?: PreserveHistory;
		/** Preservations already in flight can still find the admission after a first late repair. */
		admission?: UnsentAdmission;
	}
	const pendingOtherKey = new Map<string, PendingHandoff>();
	function pendingHandoff(key: string): PendingHandoff {
		const waiting = pendingOtherKey.get(key);
		if (waiting !== undefined) return waiting;
		const handoff: PendingHandoff = {};
		pendingOtherKey.set(key, handoff);
		return handoff;
	}
	/** What wrote the record of an attempt that was then not sent: `begin()`, or a retry's claim. */
	type UnsentWrite = "begin" | "claim";

	/**
	 * End the fault of `intentId` only when it is about `idempotencyKey`. A store answer for one admission
	 * may arrive after the next one of the same command has faulted, and says nothing about that one, also
	 * when a custom `newKey` gave both the same key. `upTo` tells them apart: it is the `order` up to which
	 * the answer counts, or that together with the record it was about, of which an earlier state counts
	 * too. The order alone tells apart two attempts made at one clock reading, and the record an earlier
	 * attempt that the answer was not about. Of a write to undo and the sent attempt held with it, the other
	 * one stays.
	 */
	function clearFaultForKey(
		intentId: string,
		idempotencyKey: string,
		upTo: number | SentAttempt,
	): void {
		const covers = (attempt: SentAttempt | undefined): boolean => {
			if (attempt?.record.intentId !== intentId || attempt.record.idempotencyKey !== idempotencyKey)
				return false;
			return typeof upTo === "number"
				? attempt.order <= upTo
				: attempt.order <= upTo.order && continuesAttempt(upTo.record, attempt.record);
		};
		const shadowed = shadowedSent.get(intentId)?.sent;
		if (
			shadowed?.record.intentId === intentId &&
			shadowed.record.idempotencyKey === idempotencyKey &&
			(covers(shadowed) || liveSent(shadowed) === undefined)
		)
			shadowedSent.delete(intentId);
		const held = faulted.get(intentId);
		if (held === undefined) return;
		const { fencedSent, handedSent, ...rest } = held;
		const clearWrite = covers(held);
		const clearSent = covers(fencedSent);
		const id = pendingKey(intentId, idempotencyKey);
		const clearHanded = covers(handedSent?.get(id));
		if (!clearWrite && !clearSent && !clearHanded) return;
		const remaining = new Map(handedSent);
		if (clearHanded) remaining.delete(id);
		const carried = clearSent ? undefined : fencedSent;
		if (clearWrite) {
			held.takeBackAdmitted?.();
			keepSentFaults(intentId, held.shadowedPeerKey, remaining, carried);
		} else if (held.undo !== undefined) {
			faulted.set(intentId, freeze(withHandedSent(rest, remaining, carried)));
		} else {
			const primary = liveSent(sentOf(held));
			if (primary === undefined) keepSentFaults(intentId, held.shadowedPeerKey, remaining);
			else {
				const next = mergeHandedSent(primary, remaining);
				faulted.set(intentId, freeze({ ...rest, ...(next.size > 1 ? { handedSent: next } : {}) }));
			}
		}
	}

	/** Remember that the peer's record with `peerKey` is now the only fence of `sent`. See `shadowedSent`. */
	function rememberShadowed(intentId: string, peerKey: string, sent: SentAttempt): void {
		const newest = newerSent(liveSent(shadowedSent.get(intentId)?.sent), sent);
		// Deleted first, so an intent added again becomes the newest.
		shadowedSent.delete(intentId);
		shadowedSent.set(intentId, { peerKey, sent: newest });
		dropOldest(shadowedSent);
	}

	/** The record with `idempotencyKey` is gone: a sent attempt it stood for is faulted again. */
	function promoteShadowed(intentId: string, idempotencyKey: string): void {
		const shadowed = shadowedSent.get(intentId);
		if (shadowed?.peerKey !== idempotencyKey) return;
		shadowedSent.delete(intentId);
		if (liveSent(shadowed.sent) === undefined) return;
		// A submission that waits meanwhile must not be sent, also when the fault is recovered by then.
		faultGeneration += 1;
		// A peer may bring its record back before the attempt has a fence of its own.
		holdSentFault(shadowed.sent, idempotencyKey);
	}

	/**
	 * Whether the application's store may hold the command of `record`, as far as `isUnsaved` and a
	 * fault held now tell: a submission that was never sent may not have saved it either. The fault only
	 * tells about its own record, not about a sent attempt with the same key. See `undoUnsent`.
	 */
	function mayDeleteStoreOf(record: IntentRecord): boolean {
		if (isUnsaved(record.intentId, record.idempotencyKey)) return false;
		// Also when a later submission with the same key wrote the same bytes and was never saved.
		if (isSaved(record.intentId, record.idempotencyKey)) return true;
		const held = faulted.get(record.intentId);
		return held?.record.idempotencyKey === record.idempotencyKey &&
			serializeIntentRecord(held.record) === serializeIntentRecord(record)
			? held.deleteRetryStore !== false
			: true;
	}

	type Preservation =
		| {
				readonly verified: true;
				readonly fence: PreservedFence;
				/** The attempt was settled or released here meanwhile, so it needs no fence any more. */
				readonly settled?: true;
		  }
		| {
				readonly verified: false;
		  };

	/**
	 * Hold the fault of an attempt that was sent. An earlier attempt never replaces a newer one that was
	 * also sent, which is the only fence here. A write that was never sent is no fence itself, but when it
	 * is the newer one, its record may be what is stored: the attempt is then held with it, so that the undo
	 * still to be repeated puts the attempt in its place. `shadowedPeerKey` is that of `FaultEntry`. The
	 * newer attempt relies on the same record, so it is kept whichever of the two stays. Attempts with one
	 * key are held as one: the newer `order`, with the stricter retry horizon, whichever failed first.
	 */
	function holdSentFault(incoming: SentAttempt, shadowedPeerKey?: string): void {
		const { record, order } = incoming;
		const held = faulted.get(record.intentId);
		const peerKey = shadowedPeerKey ?? held?.shadowedPeerKey;
		const peer = withShadowedPeer(peerKey);
		const attempt = boundSentAttempt(incoming);
		if (held?.undo === "begin" && order < held.order) {
			faulted.set(record.intentId, freeze({ ...withHandedSent(held, attempt), ...peer }));
			return;
		}
		const sent = sentOf(held);
		const sameKeySent = sent?.record.idempotencyKey === record.idempotencyKey ? sent : undefined;
		const superseded = sent !== undefined && sameKeySent === undefined && order < sent.order;
		if (!superseded) {
			// An unsent write that gives way is undone no more.
			held?.takeBackAdmitted?.();
			const newest = newerSent(sameKeySent, attempt);
			if (
				(held?.handedSent !== undefined && held.undo === undefined) ||
				(held?.undo === "begin" &&
					(held.handedSent !== undefined ||
						sent !== undefined ||
						held.history?.connectedSent !== undefined))
			)
				keepSentFaults(
					record.intentId,
					peerKey,
					sent,
					held.handedSent,
					held.history?.connectedSent,
					newest,
				);
			else faulted.set(record.intentId, freeze({ ...newest, ...peer }));
		} else if (held !== undefined) {
			const handed = held.handedSent?.has(pendingKey(record.intentId, record.idempotencyKey));
			if (held.undo !== undefined)
				faulted.set(
					record.intentId,
					freeze({ ...withHandedSent(held, handed ? attempt : undefined), ...peer }),
				);
			else if (handed) keepSentFaults(record.intentId, peerKey, sent, held.handedSent, attempt);
			else faulted.set(record.intentId, freeze({ ...held, ...peer }));
		}
	}

	/** A failed undo and a failed late repair must retry the same conditional swap. */
	function holdUndoFault(own: FaultEntry, sent: SentAttempt | undefined): void {
		faultGeneration += 1;
		const { record: written, order } = own;
		const { intentId, idempotencyKey } = written;
		const existing = faulted.get(intentId);
		if (own.undo === "claim") {
			// An entry already held for the intent may be the only fence of a sent attempt.
			if (existing === undefined) faulted.set(intentId, freeze(own));
			return;
		}
		const handed = withHandedSent(own, existing?.handedSent, sentOf(existing), sent);
		const merged = handed.fencedSent;
		// Whichever unsent write is held no more is undone no more either.
		if (existing === undefined || existing.order <= order) {
			if (existing?.record !== written) existing?.takeBackAdmitted?.();
			faulted.set(intentId, freeze(handed));
			clearCancelled(pendingKey(intentId, idempotencyKey), written);
			return;
		}
		own.takeBackAdmitted?.();
		const peer = withShadowedPeer(own.shadowedPeerKey);
		if (existing.undo === "begin") {
			// A later submission, still to be undone itself, also when it has the same key.
			const owed = withSettledKey(own.settledKeyToDelete);
			faulted.set(
				intentId,
				freeze({ ...owed, ...withHandedSent(existing, handed.handedSent), ...peer }),
			);
		} else if (merged !== undefined && merged.order >= existing.order) {
			// Sent after this record was written, which is therefore gone or a peer's to settle.
			keepSentFaults(intentId, own.shadowedPeerKey ?? existing.shadowedPeerKey, handed.handedSent);
		}
	}

	/**
	 * The one way an attempt that did not settle conclusively leaves the intent: atomically make sure
	 * an unresolved fence exists (same key kept as `unknown`, or `abandoned` kept; absence restored
	 * as the original key `unknown`; another key left untouched as the fence). A store that cannot
	 * do or confirm this marks the intent faulted in this runner.
	 *
	 * Another key is no fence of its own while this runner may still undo it because it was never sent.
	 * `record` is then handed to whatever would undo it, which puts `record` in its place instead.
	 * `projected` is its command, when known: a fault keeps it for a retry after the recovery.
	 *
	 * A record of `shadowedPeerKey` is a peer's: it was written here, and the peer changed it since. While it
	 * is the fence, `record` is kept in `shadowedSent`. A fault keeps the key for the next try, and so does
	 * whatever `record` is handed to: the peer may bring its record back in the place of that one.
	 *
	 * Another call may settle or release the attempt before this starts, or while it waits for the store.
	 * Then nothing is left to fence: a record this created since is removed again, and no fault is held. When
	 * the attempt was not released, others with the key that may stay still take its retry horizon.
	 *
	 * While a release that may have deleted the record of this attempt is not confirmed, this waits for it, also
	 * when that starts before the store runs the preservation (`withPreserveGuard`): the attempt must neither be
	 * restored nor merged into the record of a later submission.
	 *
	 * An earlier or later attempt with the same key may be held here without a fence of its own. Success ends
	 * its fault too, so what is stored must first be as strict as its retry horizon.
	 */
	async function preserveUnresolved(
		{ record, order, ownSaveMark, projected }: SentAttempt,
		shadowedPeerKey?: string,
	): Promise<Preservation> {
		const { intentId } = record;
		const at = now();
		const id = pendingKey(intentId, record.idempotencyKey);
		const settledSince = (): boolean => (settledKeys.get(id) ?? 0) > order;
		/**
		 * `record`, with the stricter retry horizon of every attempt with its key that is held here, or that was
		 * applied while this one was unresolved.
		 */
		let effective = record;
		const effectiveSent = (): SentAttempt => sentAttempt(effective, order, ownSaveMark, projected);
		const tighten = (): void => {
			for (const sent of heldAttempts(record)) effective = withSentHorizon(effective, order, sent);
			effective = withAppliedHorizon(effective, order);
		};
		/**
		 * Whether `fence` allows a retry for longer than `effective` does, or on a clock that was set back since
		 * `effective` was updated. Asked right after `tighten()`, so that includes every attempt with the key, also one held only since the store was asked.
		 */
		const tooLoose = ({ fence, record: stored }: PreservedFence): boolean =>
			fence !== "other_key" &&
			stored.status !== "abandoned" &&
			(looserHorizon(stored, effective) || stored.updatedAt < effective.updatedAt);
		/** The key of the peer's record that this attempt relied on last. Asked before its fault is cleared. */
		const knownPeerKey = (): string | undefined =>
			shadowedPeerKey ??
			faulted.get(intentId)?.shadowedPeerKey ??
			shadowedSent.get(intentId)?.peerKey;
		const unreleased = (): boolean => (releasedKeys.get(id) ?? 0) <= order;
		/**
		 * The answer that settled the key was about another attempt, and this one still bounds whatever stays
		 * with the key: the server may have seen the key first with it. Nothing is created. Without a horizon for
		 * the key, no attempt with it was applied that another one may outlive, and nothing is bounded. Returns
		 * the `sequence` just before the store was asked when that confirmed that nothing is stored.
		 */
		const boundOthers = async (): Promise<number | undefined> => {
			const { idempotencyKey } = record;
			if (!unreleased() || !appliedHorizons.has(id)) return undefined;
			tighten();
			keepAppliedHorizon(effective, order);
			if (hasPendingReleaseFor(id, order)) return undefined;
			const beforeBound = ++sequence;
			const seen: LeftRecord = { askedAt: 0, left: undefined };
			const result = await contained(() =>
				registry.transition(intentId, idempotencyKey, (current) => {
					seen.askedAt = ++sequence;
					seen.left = serializeIntentRecord(current);
					if (!unreleased() || hasPendingReleaseFor(id, order)) return undefined;
					// One left `pending` by an attempt whose answer could not be stored: nothing compares it with
					// what was written any more.
					const answered =
						current.status === "pending" &&
						!admittedSince(intentId, idempotencyKey, settledKeys.get(id) ?? 0) &&
						!hasPendingHooklessBegin(intentId);
					let next: IntentRecord | undefined;
					if (answered) {
						// Also when its window is as short already: it must not stay `pending`.
						const tightened = tightenWindow({ ...current, status: "unknown" as const }, effective);
						next = freeze({ ...tightened, updatedAt: stamp(tightened) });
					} else next = boundedUnknown(current, effective);
					if (next !== undefined) seen.left = serializeIntentRecord(next);
					return next;
				}),
			);
			const stored = result.ok ? result.value.record : undefined;
			if (!result.ok) noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeBound);
			else noteTransitionRecord(intentId, idempotencyKey, stored, seen, beforeBound);
			// It may have been forgotten while the store answered.
			if ((!result.ok || stored?.idempotencyKey === idempotencyKey) && unreleased())
				keepAppliedHorizon(effective, order);
			// Nothing may be stored only because of a release of this attempt, which may still fail. One that ended
			// only earlier attempts keeps their horizons by itself: see `forgetUnsaved`.
			if (hasPendingReleaseFor(id, order)) return undefined;
			return result.ok && stored === undefined ? beforeBound : undefined;
		};
		const alreadySettled = async (
			fence: PreservedFence = freeze({ fence: "same_key" as const, record }),
		): Promise<Preservation> => {
			const emptyAt = await boundOthers();
			// `record`, not `effective`: an earlier attempt whose horizon that has is not settled by this.
			clearFaultForKey(intentId, record.idempotencyKey, { record, order });
			// Nothing with the key is left to bound, unless an attempt was restored since.
			if (
				emptyAt !== undefined &&
				!hasPendingReleaseFor(id, order) &&
				(restoredKeys.get(id) ?? 0) <= emptyAt
			) {
				// A later attempt may have left a record that a peer still brings back, which needs the horizons.
				const clearBase = Math.max(order, horizonsClearedUpTo.get(id) ?? 0);
				const confirmedAt = hasUnclearedAdmittedSince(id, clearBase) ? clearBase : emptyAt;
				const gone = { confirmedAt, emptyAt, observedEmptyAt: emptyAt };
				const forgetting = forgetUnsaved(intentId, record.idempotencyKey, gone);
				if (forgetting !== undefined) await forgetting;
			}
			return freeze({ verified: true as const, fence, settled: true as const });
		};
		/** A fence restored from absence or in place of a cancelled write may need verification again. */
		let restoredOnce = false;
		/** An unguarded merge may have committed before undo and answered only after undo missed it. */
		const repairCancelledMerge = async (
			cancelled: CancelledUnsent,
			merge: UnguardedMerge,
		): Promise<"none" | "retry" | Preservation> => {
			const { written, order: cancelledOrder } = cancelled;
			const history = observePreserve(
				cancelled.history,
				{ ...merge, sent: effectiveSent() },
				written,
			);
			cancelled.history = history;
			effective = tightenRecord(effective, merge.after);
			tighten();
			const reachable = reachablePreserved(written, history.preservedEdges);
			// A missing earlier answer can still connect the chain. A failed undo owns its own recovery.
			if (reachable.size === 0 || faulted.get(intentId)?.record === written) return "none";

			const resolveTarget = (): SentAttempt | undefined => {
				const held = faulted.get(intentId);
				return newestLiveSent(
					cancelled.fencedSent,
					cancelled.handedSent,
					history.connectedSent,
					sentOf(held),
					held?.handedSent,
					shadowedSent.get(intentId)?.sent,
					effectiveSent(),
				);
			};
			const initial = resolveTarget();
			if (initial === undefined) return await alreadySettled();
			let target = initial;
			refreshHandoffs(cancelled, effectiveSent(), target);
			const beforeRepair = ++sequence;
			const failed = async (): Promise<Preservation> => {
				if (settledSince()) return await alreadySettled();
				const liveTarget = resolveTarget();
				if (liveTarget === undefined) return await alreadySettled();
				target = liveTarget;
				cancelled.fencedSent = target;
				const { command, takeBackAdmitted, deleteRetryStore, ownSaveMark } = cancelled;
				const held = faulted.get(intentId);
				holdUndoFault(
					{
						record: written,
						order: cancelledOrder,
						undo: "begin",
						handedSent: mergeHandedSent(
							cancelled.handedSent,
							cancelled.fencedSent,
							history.connectedSent,
							effectiveSent(),
						),
						history,
						deleteRetryStore,
						...withProjected(command),
						...withOwnSaveMark(ownSaveMark),
						...withShadowedPeer(cancelled.shadowedPeerKey ?? held?.shadowedPeerKey),
						...(takeBackAdmitted === undefined ? {} : { takeBackAdmitted }),
					},
					target,
				);
				return freeze({ verified: false as const });
			};
			// A stricter window or a newer send may have arrived after the last store callback.
			const settleTargetFault = (stored: IntentRecord, replacedPeer: boolean): void => {
				const latest = resolveTarget();
				const satisfies = (candidate: SentAttempt): boolean => {
					const candidateRecord = withAppliedHorizon(candidate.record, candidate.order);
					return (
						stored.status !== "pending" &&
						stored.idempotencyKey === candidateRecord.idempotencyKey &&
						stored.revisionDigest === candidateRecord.revisionDigest &&
						!looserHorizon(stored, candidateRecord) &&
						stored.updatedAt >= candidateRecord.updatedAt
					);
				};
				const targetKey = target.record.idempotencyKey;
				let effectiveTarget = target;
				for (const source of [
					...heldAttempts(target.record),
					cancelled.handedSent?.get(pendingKey(intentId, targetKey)),
					cancelled.fencedSent,
				]) {
					const live = liveSent(source);
					if (live?.record.idempotencyKey === targetKey)
						effectiveTarget = newerSent(effectiveTarget, live);
				}
				const storedTarget = satisfies(effectiveTarget);
				const satisfied = latest !== undefined && satisfies(latest);
				if (latest !== undefined && !satisfied) {
					if (storedTarget && targetKey !== latest.record.idempotencyKey)
						clearFaultForKey(intentId, targetKey, effectiveTarget.order);
					faultGeneration += 1;
					holdSentFault(latest);
				} else {
					if (storedTarget) clearFaultForKey(intentId, targetKey, effectiveTarget.order);
					if (latest !== undefined)
						clearFaultForKey(intentId, latest.record.idempotencyKey, latest.order);
				}
				// Retire the replaced peer only after its window is stored or included in the fault.
				if (
					replacedPeer &&
					stored.idempotencyKey !== record.idempotencyKey &&
					shadowedSent.get(intentId)?.peerKey === record.idempotencyKey
				)
					shadowedSent.delete(intentId);
			};
			type Decline =
				| "mismatch"
				| "settled"
				| "release"
				| "superseded"
				| "hookless"
				| "already_matches";
			const seen: LeftRecord & { reason: Decline; replaced?: string } = {
				askedAt: 0,
				left: undefined,
				reason: "mismatch",
			};
			const decline = (reason: Decline): undefined => {
				seen.reason = reason;
				return undefined;
			};
			const result = await contained(() =>
				registry.transition(intentId, record.idempotencyKey, (current) => {
					seen.askedAt = ++sequence;
					seen.left = serializeIntentRecord(current);
					if (!reachable.has(seen.left)) return decline("mismatch");
					if (settledSince()) return decline("settled");
					if (hasPendingReleaseFor(id, order)) return decline("release");
					if (
						admittedSince(intentId, record.idempotencyKey, cancelledOrder) ||
						hasUnreportedThrowSince(intentId, record.idempotencyKey, cancelledOrder)
					)
						return decline("superseded");
					if (hasPendingHooklessBegin(intentId)) return decline("hookless");
					// Another key may have settled while the store waited or repeated its callback.
					const nextTarget = resolveTarget();
					if (nextTarget === undefined) return decline("settled");
					target = nextTarget;
					if (
						hasPendingReleaseFor(pendingKey(intentId, target.record.idempotencyKey), target.order)
					)
						return decline("release");
					let nextRecord = withAppliedHorizon(target.record, target.order);
					if (current.idempotencyKey === nextRecord.idempotencyKey) {
						nextRecord = tightenRecord(nextRecord, current);
						if (
							current.revisionDigest === nextRecord.revisionDigest &&
							!looserHorizon(current, nextRecord) &&
							current.updatedAt >= nextRecord.updatedAt
						)
							return decline("already_matches");
					}
					const next = freeze({
						...nextRecord,
						status: "unknown" as const,
						updatedAt: Math.max(stamp(nextRecord), current.updatedAt),
					});
					seen.replaced = seen.left;
					seen.left = serializeIntentRecord(next);
					return next;
				}),
			);
			if (!result.ok) {
				noteSameKeyRetained(intentId, record.idempotencyKey, ++sequence, beforeRepair);
				return await failed();
			}
			const repaired = result.value;
			const stored = repaired.record;
			noteTransitionRecord(intentId, record.idempotencyKey, stored, seen, beforeRepair);
			if (repaired.changed) {
				// A newer answer may still need to replace the record this repair just wrote.
				if (seen.replaced !== undefined && seen.left !== undefined) {
					addEdge(history.preservedEdges, seen.replaced, seen.left, target);
					connectMerges(written, history);
				}
				cancelled.fencedSent = target;
				clearCancelled(id, written);
				cancelled.takeBackAdmitted?.();
				retireKey(intentId, record.idempotencyKey, undefined, beforeRepair, cancelledOrder);
				if (stored !== undefined) {
					settleTargetFault(stored, true);
					markRestored(intentId, target.record.idempotencyKey);
					rememberRestored(stored, target.record, target.projected, beforeRepair);
					effective = tightenRecord(effective, stored);
					restoredOnce = true;
				}
				return "retry";
			}
			// A final store callback may have found absence or a different key and skipped the change.
			if (stored === undefined || stored.idempotencyKey !== record.idempotencyKey) {
				clearCancelled(id, written);
				return "retry";
			}
			switch (seen.reason) {
				case "settled":
					return await alreadySettled();
				case "release": {
					const key = pendingKey(intentId, target.record.idempotencyKey);
					await Promise.all(blockingReleasesFor(key, target.order).map(({ done }) => done));
					return "retry";
				}
				case "hookless":
					return await failed();
				case "superseded":
					if (admittedSince(intentId, record.idempotencyKey, cancelledOrder))
						clearCancelled(id, written);
					break;
				case "already_matches":
					clearCancelled(id, written);
					cancelled.takeBackAdmitted?.();
					settleTargetFault(stored, false);
					rememberRestored(stored, target.record, target.projected, beforeRepair);
					break;
				case "mismatch":
					effective = tightenRecord(effective, stored);
					break;
			}
			return "none";
		};
		for (;;) {
			/** Whether the last run of the store callback left everything as it is. See `withPreserveGuard`. */
			let deferredInStore = false;
			/** Just before the store was asked. */
			let beforePreserve = ++sequence;
			try {
				if (settledSince()) return await alreadySettled();
				tighten();
				const blockingReleases = blockingReleasesFor(id, order);
				if (blockingReleases.length > 0) {
					// The record of a later submission would take the horizon of this attempt for good, and need not
					// once the release is confirmed. It then ends this attempt; otherwise, look again.
					keepAppliedHorizon(effective, order);
					await Promise.all(blockingReleases.map(({ done }) => done));
					continue;
				}
				const undo = blockingUndos(id, record);
				if (undo.length > 0) {
					await Promise.all(undo);
					continue;
				}
				const asked = effective;
				const removalsBefore = removals;
				const keyRemovalsBefore = keyRemovals.get(id) ?? 0;
				let handedToFault = false;
				const handToFault = (held: FaultEntry, observation?: PreserveObservation): void => {
					const history =
						observation === undefined
							? held.history
							: observePreserve(held.history, observation, held.record);
					const handed = withHandedSent(held, effectiveSent(), history?.connectedSent);
					const peer = withShadowedPeer(knownPeerKey() ?? held.shadowedPeerKey);
					faulted.set(
						intentId,
						freeze({ ...handed, ...peer, ...(history === undefined ? {} : { history }) }),
					);
					handedToFault = true;
				};
				const handToUnsent = (unsent: UnsentAdmission, observation?: PreserveObservation): void => {
					if (observation !== undefined)
						unsent.history = observePreserve(unsent.history, observation, unsent.written);
					refreshHandoffs(unsent, effectiveSent());
					const peer = knownPeerKey();
					if (peer !== undefined) unsent.shadowedPeerKey = peer;
				};
				const handToPending = (key: string, observation?: PreserveObservation): void => {
					const waiting = pendingHandoff(key);
					const sent = effectiveSent();
					const peer = knownPeerKey();
					if (peer !== undefined) waiting.shadowedPeerKey = peer;
					if (observation === undefined) {
						waiting.handedSent = mergeHandedSent(waiting.handedSent, waiting.sent, sent);
						const newest = newestLiveSent(waiting.handedSent);
						if (newest === undefined) delete waiting.sent;
						else waiting.sent = newest;
					} else waiting.history = observePreserve(waiting.history, { ...observation, sent });
				};
				const handSameKey = (observation?: PreserveObservation): void => {
					const unsent = unsentPending.get(id);
					const held = faulted.get(intentId);
					if (unsent !== undefined) handToUnsent(unsent, observation);
					else if (
						held?.undo === "begin" &&
						held.record.idempotencyKey === record.idempotencyKey &&
						held.order > order
					)
						handToFault(held, observation);
					else if (observation !== undefined && hooklessBegins > 0) handToPending(id, observation);
				};
				const unsentAtStart = unsentPending.get(id);
				const waiting =
					unsentAtStart === undefined && hasPendingHooklessBegin(intentId)
						? pendingHandoff(id)
						: undefined;
				let guardCalled = false;
				let seenBeforePreserve: string | null | undefined;
				const guardedRecord = withPreserveGuard(asked, (current, next) => {
					if (next === undefined) {
						guardCalled = true;
						seenBeforePreserve = current;
						deferredInStore =
							settledSince() ||
							hasPendingReleaseFor(id, order) ||
							blockingUndos(id, asked).length > 0;
						return deferredInStore;
					}
					// Undo may finish before the registry answers, or the answer may never arrive.
					if (current !== null && current === seenBeforePreserve)
						handSameKey({ before: current, after: next, sent: effectiveSent() });
					return false;
				});
				beforePreserve = ++sequence;
				const fence = await registry.preserve(
					guardedRecord,
					Number.isFinite(at) ? at : asked.updatedAt,
				);
				if (deferredInStore) continue;
				if (fence.fence === "other_key") {
					const at = ++sequence;
					const toldAt = toldAtOf(fence.record, beforePreserve);
					noteSameKeyRetained(intentId, fence.record.idempotencyKey, at, toldAt);
					noteOtherKeySeen(id, at);
				} else if (fence.fence === "same_key") {
					// Also when the attempt was settled or released meanwhile, or this record is not strict enough.
					const toldAt = toldAtOf(fence.record, beforePreserve);
					noteSameKeyRetained(intentId, record.idempotencyKey, ++sequence, toldAt);
				}
				// A registry that does not ask the guard may have answered although a release deleted the record
				// meanwhile. Whether what it restored has to go is only known once that release has answered.
				let waitedForRelease = false;
				while (!settledSince()) {
					const pending = blockingReleasesFor(id, order);
					if (pending.length === 0) break;
					waitedForRelease = true;
					keepAppliedHorizon(effective, order);
					await Promise.all(pending.map(({ done }) => done));
				}
				if (settledSince()) {
					if (fence.fence === "restored") {
						const recreated = serializeIntentRecord(fence.record);
						const seen: LeftRecord = { askedAt: 0, left: undefined };
						const beforeClean = ++sequence;
						// Kept when this fails: it then blocks the command until it is resolved again.
						const cleaned = await contained(() =>
							registry.transition(intentId, record.idempotencyKey, (current) => {
								seen.askedAt = ++sequence;
								seen.left = serializeIntentRecord(current);
								// A later submission of the same instant may have ended with the same bytes.
								if (
									admittedSince(intentId, record.idempotencyKey, order) ||
									hasPendingHooklessBegin(intentId) ||
									hasUnreportedThrowSince(intentId, record.idempotencyKey, order) ||
									seen.left !== recreated
								)
									return undefined;
								seen.left = undefined;
								return null;
							}),
						);
						// Another preservation may have taken it for a fence.
						noteRemoval(intentId, record.idempotencyKey);
						// Also of a released attempt, which bounds nothing: what is stored needs the command.
						const { idempotencyKey } = record;
						if (!cleaned.ok) noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeClean);
						else
							noteTransitionRecord(
								intentId,
								idempotencyKey,
								cleaned.value.record,
								seen,
								beforeClean,
							);
					}
					return await alreadySettled(fence);
				}
				if (!guardCalled && fence.fence === "same_key" && fence.record.status === "unknown") {
					const after = fence.record;
					const merge = { asked, after, sent: effectiveSent() };
					// Give an undo still waiting to run its callback the chance to do the swap itself.
					handSameKey(merge);
					const trackedUnsent = unsentAtStart ?? waiting?.admission;
					// Even a matching revision may be swapped for a different sent attempt by this undo.
					const waitForAll =
						trackedUnsent?.cancelled ||
						unsentPending.get(id)?.cancelled ||
						cancelledUnsent.has(id) ||
						after.revisionDigest !== effective.revisionDigest;
					const undos = waitForAll ? blockingUndos(id) : blockingUndos(id, asked);
					if (undos.length > 0) await Promise.all(undos);
					if (settledSince()) return await alreadySettled(fence);
					const shared = cancelledUnsent.get(id);
					const cancelled =
						shared !== undefined && shared.order > order
							? shared
							: trackedUnsent?.ambiguousOrder
								? undefined
								: trackedUnsent?.cancelled;
					if (cancelled !== undefined) {
						const repair = await repairCancelledMerge(cancelled, merge);
						if (repair === "retry") continue;
						if (repair !== "none") return repair;
						if (settledSince()) return await alreadySettled(fence);
					}
					if (undos.length > 0) continue;
				}
				if (fence.fence === "restored") restoredOnce = true;
				// Whatever may have removed the record since the store was asked: a release that failed, also when
				// it did so before the registry answered. A count that was dropped by the limit counts as one.
				const sameKeyRemoved =
					fence.fence !== "other_key" &&
					((keyRemovals.get(id) ?? 0) !== keyRemovalsBefore ||
						removals - removalsBefore >= MAX_RETIRED_KEYS);
				// The fence may be gone, and the stricter horizon that it had is then stored nowhere.
				if (waitedForRelease || sameKeyRemoved) {
					const stricter = fence.fence === "other_key" ? requiredHorizonFrom(fence) : fence.record;
					if (stricter !== undefined) effective = tightenRecord(effective, stricter);
					continue;
				}
				tighten();
				if (tooLoose(fence)) {
					const unchanged = effective === asked;
					const looser = looserHorizon(fence.record, effective);
					// It may be stricter in another way, and be gone before the store is asked again.
					effective = tightenRecord(effective, fence.record);
					// Asked for that already, so a registry that does not keep it would be asked forever.
					if (unchanged) {
						throw new SharingKitUnavailableError(
							"STORAGE_UNAVAILABLE",
							looser
								? "The intent registry did not keep the retry window"
								: "The intent registry did not keep the update time",
						);
					}
					continue;
				}
				// The registry may have merged the record of an earlier attempt that is not known here, or have
				// found it just before another key took its place.
				const stricter = fence.fence === "other_key" ? requiredHorizonFrom(fence) : fence.record;
				if (stricter !== undefined) effective = tightenRecord(effective, stricter);
				let reliesOnPeer = false;
				if (fence.fence === "other_key") {
					const { idempotencyKey } = fence.record;
					const found = pendingKey(intentId, idempotencyKey);
					const undos = blockingUndos(found);
					if (undos.length > 0) {
						// Too late to hand it over: look again once that record is gone, or is known to stay.
						await Promise.all(undos);
						continue;
					}
					const unsent = unsentPending.get(found);
					const held = faulted.get(intentId);
					if (unsent !== undefined) {
						handToUnsent(unsent);
					} else if (removals !== removalsBefore) {
						// The record found may have been removed here before its answer arrived.
						continue;
					} else if (held?.undo === "begin" && held.record.idempotencyKey === idempotencyKey) {
						handToFault(held);
					} else {
						if (hooklessBegins > 0) {
							// It may be the record of a submission here whose registry has not answered yet.
							handToPending(found);
						}
						// An overlapping call may have learned of the peer's record after this one started.
						reliesOnPeer = [
							shadowedPeerKey,
							held?.shadowedPeerKey,
							shadowedSent.get(intentId)?.peerKey,
						].includes(idempotencyKey);
					}
				} else {
					// A later submission may have the same key (a custom `newKey`), and its undo must then leave
					// what this attempt needs: the record, or its command when the record is not the undo's.
					const undos = fence.fence === "same_key" ? blockingUndos(id, record) : [];
					if (undos.length > 0) {
						// A custom registry may not have called the guard.
						await Promise.all(undos);
						continue;
					}
					handSameKey();
				}
				if (fence.fence !== "other_key") markRestored(intentId, record.idempotencyKey);
				if (!handedToFault) clearFaultForKey(intentId, record.idempotencyKey, order);
				if (reliesOnPeer) {
					rememberShadowed(intentId, fence.record.idempotencyKey, effectiveSent());
				}
				if (restoredOnce && fence.fence === "same_key") {
					const restored = freeze({ fence: "restored" as const, record: fence.record });
					return freeze({ verified: true as const, fence: restored });
				}
				return freeze({ verified: true as const, fence });
			} catch (error) {
				// The store could not tell, or keeps a record that allows a retry for too long.
				noteSameKeyRetained(intentId, record.idempotencyKey, ++sequence, beforePreserve);
				if (settledSince()) return await alreadySettled();
				// Retry only while the release or conflicting undo that deferred the write still runs.
				if (deferredInStore && (hasPendingReleaseFor(id, order) || hasBlockingUndo(id, record)))
					continue;
				// What the store held may have been stricter than every attempt here, and be gone by now.
				const required = requiredHorizonFrom(error);
				if (required !== undefined) effective = tightenRecord(effective, required);
				faultGeneration += 1;
				holdSentFault(effectiveSent(), shadowedPeerKey);
				return freeze({ verified: false as const });
			}
		}
	}

	/**
	 * Recovery can expose another key. Never repeat an unchanged fault or a failed attempt.
	 * A successful undo can leave storage empty, so only `recovered` tells whether to replace a prior read.
	 */
	async function recoverIntent(
		intentId: string,
		expected?: FaultEntry,
	): Promise<{ readonly recovered: boolean; readonly record: IntentRecord | undefined }> {
		let recovered = false;
		let restored: IntentRecord | undefined;
		let first = true;
		const seen = new Set<FaultEntry>();
		const attempted = new Set<string>();
		for (;;) {
			const current = faulted.get(intentId);
			if (current === undefined) break;
			if (first && expected !== undefined && current !== expected) break;
			first = false;
			const { record, undo, order, projected } = current;
			const key = `${undo ?? "sent"}:${record.idempotencyKey}:${order}`;
			if (seen.has(current) || attempted.has(key)) break;
			seen.add(current);
			attempted.add(key);
			const generation = faultGeneration;
			if (undo === undefined) {
				const beforeRestore = ++sequence;
				const kept = await preserveUnresolved(current, current.shadowedPeerKey);
				if (!kept.verified) break;
				if (kept.settled !== true) {
					recovered = true;
					restored = kept.fence.record;
					rememberRestored(restored, record, projected, beforeRestore);
				}
			} else {
				const undoOutcome = { failed: false };
				const left = await undoUnsent(
					record,
					undo,
					order,
					current.deleteRetryStore,
					undefined,
					projected,
					current,
					undefined,
					undefined,
					undoOutcome,
				);
				if (undoOutcome.failed) break;
				recovered = true;
				restored = left;
				if (faulted.get(intentId) === current) break;
			}
			// A failure during this wait belongs to the next recovery, including a failed undo
			// that just took over the sent attempt. Only drain keys exposed by successful recovery.
			if (faultGeneration !== generation) break;
		}
		return { recovered, record: restored };
	}

	/** Try to establish the fence, or finish the undo, of every faulted intent again. */
	async function recoverFaults(): Promise<boolean> {
		for (const entry of Array.from(faulted.values()))
			await recoverIntent(entry.record.intentId, entry);
		return faulted.size === 0;
	}

	function storageFault(record: IntentRecord, code: string): SharingMutationOutcome {
		return freeze({ status: "storage_fault", kind: record.kind, intentId: record.intentId, code });
	}

	/**
	 * End an attempt whose outcome is unknown. A verified fence gives `unknown` (with
	 * `concurrentAttempt` when the fence is a restored original or another key); an unverifiable one
	 * gives `storage_fault`, never an `unknown` that would imply a durable record.
	 */
	async function unknownEnding(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		order: number,
		ownSaveMark: number,
		code: string,
		extra: { readonly retryRefusedCode?: string; readonly settlementFailed?: true } = {},
	): Promise<SharingMutationOutcome> {
		const beforeRestore = ++sequence;
		const kept = await preserveUnresolved(sentAttempt(record, order, ownSaveMark, projected));
		if (!kept.verified || kept.settled !== true) {
			// Whatever settles this attempt, or what now fences it, later forgets the command.
			deferredRefusals.delete(pendingKey(record.intentId, record.idempotencyKey));
		}
		if (kept.verified && kept.settled !== true)
			rememberRestored(kept.fence.record, record, projected, beforeRestore);
		changed(scope, projected.resource);
		if (!kept.verified) return storageFault(record, code);
		const concurrent = kept.fence.fence !== "same_key" || kept.fence.record.attempts > 1;
		return freeze({
			status: "unknown",
			kind: record.kind,
			intentId: record.intentId,
			code,
			...extra,
			...(concurrent && extra.settlementFailed === undefined
				? { concurrentAttempt: true as const }
				: {}),
		});
	}

	/**
	 * A first-attempt refusal. `not_applied` only when this very call atomically deleted the
	 * untouched original, byte for byte, and the store confirmed it. Every other ending (another attempt
	 * recorded or merged into it, a later submission here with its key, a status a peer changed, the
	 * record already gone, another key, or any thrown transition, which may have applied before failing)
	 * goes through `preserveUnresolved`.
	 *
	 * The refusal is about this attempt alone, whose own preservation never started. It neither settles its
	 * key nor ends a fault: an earlier attempt that a custom `newKey` gave the same key may have applied. While
	 * the request of such an attempt is still running, the command is kept for it. See `deferredRefusals`. It is
	 * also kept for one that ended as unresolved while the store confirmed the delete. With `ambiguousOrder`
	 * (see `UnsentAdmission`), the record may be another submission's, and nothing is deleted. So may it once a
	 * registry threw since this attempt was admitted.
	 */
	async function initialRefusal(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		order: number,
		ownSaveMark: number,
		ambiguousOrder: boolean,
		code: string,
	): Promise<SharingMutationOutcome> {
		const { intentId, idempotencyKey } = record;
		const id = pendingKey(intentId, idempotencyKey);
		let deleted = false;
		let deletedAt = 0;
		const seen: LeftRecord = { askedAt: 0, left: undefined };
		let ambiguous = false;
		let result: Awaited<ReturnType<IntentRegistry["transition"]>> | undefined;
		const beforeTransition = boundary();
		try {
			result = await registry.transition(intentId, idempotencyKey, (current) => {
				// A store may run this again: only its last run counts.
				deleted = false;
				seen.askedAt = ++sequence;
				seen.left = serializeIntentRecord(current);
				if (ambiguousOrder) return undefined;
				// The record is then a later submission's, or may be, also when both have the same bytes.
				if (
					admittedSince(intentId, idempotencyKey, order) ||
					hasPendingHooklessBegin(intentId) ||
					hasUnreportedThrowSince(intentId, idempotencyKey, order)
				)
					return undefined;
				if (seen.left !== serializeIntentRecord(record)) return undefined;
				deleted = true;
				deletedAt = seen.askedAt;
				seen.left = undefined;
				return null;
			});
		} catch {
			// The delete may have been applied before the store failed to confirm it.
			ambiguous = true;
		}
		if (result === undefined || mayHaveRemoved(result)) noteRemoval(intentId, idempotencyKey);
		// Whoever forgets what an earlier empty store left, or was about to, must not.
		const { sequence: startedAt } = beforeTransition;
		if (result === undefined) noteSameKeyRetained(intentId, idempotencyKey, ++sequence, startedAt);
		else noteTransitionRecord(intentId, idempotencyKey, result.record, seen, startedAt);
		if (!ambiguous && deleted && result?.changed === true && result.record === undefined) {
			markAdmittedCleared(intentId, idempotencyKey, order);
			const sole = (): boolean => (sendingKeys.get(id) ?? 0) <= 1;
			/**
			 * Whether another attempt with the key ended as unresolved while the store answered, or is held here:
			 * what a retry of it needs stays.
			 */
			const neededByAnother = (): boolean =>
				(restoredKeys.get(id) ?? 0) > beforeTransition.sequence ||
				isHeldHere(intentId, idempotencyKey);
			const mayConsume = (refusal: DeferredRefusal): boolean =>
				refusal.verifyEmpty !== true &&
				sole() &&
				mayForgetRefused(intentId, idempotencyKey, refusal, Math.max(order, refusal.order));
			/**
			 * Nothing is forgotten for this refusal then. A later one with the key, confirmed after the other attempt
			 * was restored, also confirmed that nothing is stored of that. This is the last request that can forget
			 * what it left. Not when the store was not found empty at `initialFailedAt`, or is not here, after that
			 * one deleted its record.
			 */
			const forgetLaterRefusal = async (initialFailedAt = 0): Promise<void> => {
				const mayCover = (refusal: DeferredRefusal | undefined): boolean =>
					sole() &&
					!isHeldHere(intentId, idempotencyKey) &&
					refusal !== undefined &&
					refusal.clearedSince.sequence >= (restoredKeys.get(id) ?? 0);
				let failedAt = initialFailedAt;
				let since = deferredRefusals.get(id);
				if (mayCover(since) && since?.verifyEmpty === true) {
					const check = await verifyDeferredRefusal(intentId, idempotencyKey);
					failedAt = check.confirmed ? 0 : Math.max(failedAt, check.failedAt);
					since = deferredRefusals.get(id);
				}
				// Whoever forgets it once this request has ended would not ask.
				dropDisprovedRefusal(id, failedAt);
				since = deferredRefusals.get(id);
				if (since === undefined || !mayConsume(since)) {
					promoteShadowed(intentId, idempotencyKey);
					return;
				}
				deferredRefusals.delete(id);
				const saveMark = Math.max(ownSaveMark, since.ownSaveMark);
				await forgetRefused(intentId, idempotencyKey, since, saveMark, true);
			};
			if (!sole()) {
				promoteShadowed(intentId, idempotencyKey);
				// Not when an attempt with the key was stored as unresolved while the store answered: what a retry
				// of it needs stays.
				if ((restoredKeys.get(id) ?? 0) <= beforeTransition.sequence) {
					const previous = deferredRefusals.get(id);
					// It covers what was saved for those before. The store may confirm the refusal of a later one
					// first, and that one stays the latest.
					const ownCovered = Math.max(ownSaveMark, previous?.ownSaveMark ?? 0);
					const latest =
						previous !== undefined && previous.order > order
							? previous
							: { order, clearedSince: beforeTransition, deletedAt };
					// Also when a success found another key, or anything the same one, before the store confirmed this
					// delete.
					const verifyEmpty = previous?.verifyEmpty === true || lastSeenAt(id) > latest.deletedAt;
					// Deleted first, so a key added again becomes the newest.
					deferredRefusals.delete(id);
					deferredRefusals.set(id, {
						...latest,
						ownSaveMark: ownCovered,
						...(verifyEmpty ? { verifyEmpty: true } : {}),
					});
					dropOldest(deferredRefusals);
				}
			} else if (neededByAnother()) {
				await forgetLaterRefusal();
			} else {
				/** Whether a peer's record may be stored by now, which may need the saved command. */
				let unverified = false;
				let verifyFailedAt = 0;
				/** When nothing was stored, for `forgetCommand`. */
				let empty: EmptySince = { emptyAt: 0, observedEmptyAt: deletedAt };
				const verified = ({ confirmed, failedAt, confirmedAt }: EmptyCheck): void => {
					unverified = !confirmed;
					verifyFailedAt = failedAt;
					empty = laterEmpty(empty, { emptyAt: confirmedAt, observedEmptyAt: confirmedAt });
				};
				// A success found another key after this delete, before the store confirmed it, and has ended since.
				// Or something else found a record with this one.
				if (lastSeenAt(id) > deletedAt)
					verified(await confirmEmptyForRefusal(intentId, idempotencyKey));
				/** That later refusal, when it was dropped although its own record is gone all the same. */
				let refusedElsewhere: DroppedRefusal | undefined;
				// The same for a later refusal with the key that was confirmed first.
				if (deferredRefusals.get(id)?.verifyEmpty === true) {
					const { dropped, ...check } = await verifyDeferredRefusal(intentId, idempotencyKey);
					verified(check);
					if (dropped?.answer.found === "other_key" || dropped?.answer.found === "nothing")
						refusedElsewhere = dropped;
				}
				if (!sole() || neededByAnother()) {
					// Another attempt with the key started or ended while the store was read.
					await forgetLaterRefusal(verifyFailedAt);
				} else {
					let upTo = order;
					let upToSaveMark = ownSaveMark;
					let clearedBefore = beforeTransition;
					// Not for one that took the place of the refusal which the store was asked about, when that answer
					// disproves it too.
					dropDisprovedRefusal(id, verifyFailedAt);
					// The last request with the key also forgets for the others that were refused meanwhile.
					const deferred = deferredRefusals.get(id);
					if (deferred !== undefined && mayConsume(deferred)) {
						deferredRefusals.delete(id);
						// It found nothing else stored after the other key was seen, and after the store was read.
						if (provesEmpty(id, deferred, verifyFailedAt)) unverified = false;
						upTo = Math.max(order, deferred.order);
						upToSaveMark = Math.max(ownSaveMark, deferred.ownSaveMark);
						if (deferred.clearedSince.sequence > clearedBefore.sequence)
							clearedBefore = deferred.clearedSince;
						empty = laterEmpty(empty, emptySinceOf(deferred));
					}
					// Asked only now: another one may have been admitted while the store answered.
					const ownCutoff = ownCutoffOf(
						intentId,
						idempotencyKey,
						upTo,
						upToSaveMark,
						clearedBefore,
					);
					const keepOwnSince = keepOwnSinceOf(
						intentId,
						idempotencyKey,
						upTo,
						ownCutoff,
						clearedBefore,
					);
					const clearedSince = keepOwnSince === undefined ? clearedBefore : ownCutoff;
					// The record with this key is gone all the same.
					if (unverified) promoteShadowed(intentId, idempotencyKey);
					await forgetCommand(
						intentId,
						idempotencyKey,
						!unverified,
						unverified ? undefined : clearedSince,
						keepOwnSince,
						ownCutoff,
						true,
						empty,
					);
					// Without `clearedSince`, that leaves the horizons to this. The refusal deleted its own record all the
					// same, so they stay only when a record with the key was found since, or something else needs them.
					if (unverified) {
						const { observedEmptyAt } = empty;
						const emptyAt = Math.max(clearedBefore.sequence, empty.emptyAt);
						// Never remembered as cleared: something else may be stored, and a peer may bring back what that
						// replaced. Up to the later refusal too, as in `settle`.
						const forgetting =
							refusedElsewhere === undefined
								? forgetReplacedHorizons(
										intentId,
										idempotencyKey,
										ownCutoff.sequence,
										observedEmptyAt,
										true,
										emptyAt,
									)
								: forgetReplacedHorizons(
										intentId,
										idempotencyKey,
										Math.max(ownCutoff.sequence, refusedElsewhere.order),
										Math.max(observedEmptyAt, refusedElsewhere.observedEmptyAt),
										true,
										Math.max(emptyAt, refusedElsewhere.answer.readAt),
									);
						if (forgetting !== undefined) await forgetting;
					}
				}
			}
			changed(scope, projected.resource);
			return freeze({ status: "not_applied", kind: record.kind, intentId: record.intentId, code });
		}
		if (ambiguous) {
			return unknownEnding(scope, record, projected, order, ownSaveMark, code, {
				settlementFailed: true,
			});
		}
		const outcome = await unknownEnding(scope, record, projected, order, ownSaveMark, code);
		// A refusal that did not settle is always reported as a possible concurrent attempt.
		return outcome.status === "unknown" && outcome.concurrentAttempt === undefined
			? freeze({ ...outcome, concurrentAttempt: true as const })
			: outcome;
	}

	async function deliver(
		resource: SharingResource,
		invitation: { readonly id: string; readonly token: string },
	) {
		const invitationId = invitation.id;
		if (delivered.has(invitationId) || onInvitationIssued === undefined) {
			return freeze({ delivery: "failed" as const, invitationId });
		}
		delivered.add(invitationId);
		const handed = await contained(() =>
			onInvitationIssued(freeze({ resource, invitationId, token: invitation.token })),
		);
		if (!handed.ok) return freeze({ delivery: "failed" as const, invitationId });
		const handoff = handed.value;
		let copy: (() => void | Promise<void>) | undefined;
		try {
			const candidate = (handoff as InvitationHandoff | undefined)?.copyLink;
			copy = typeof candidate === "function" ? candidate : undefined;
		} catch {
			copy = undefined;
		}
		if (copy === undefined) return freeze({ delivery: "delivered" as const, invitationId });
		return freeze({
			delivery: "copy_available" as const,
			invitationId,
			copyLink: async () => {
				const once = copy;
				copy = undefined;
				if (once === undefined) return false;
				return (await contained(once)).ok;
			},
		});
	}

	async function appliedOutcome(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		order: number,
		ownSaveMark: number,
		ambiguousOrder: boolean,
		result: Extract<WireMutationResult, { ok: true }>,
	): Promise<SharingMutationOutcome> {
		// Settle before the callback: whatever the callback does, the applied result stands.
		const cleared = await settle(record, order, ownSaveMark, ambiguousOrder, projected);
		changed(scope, projected.resource);
		let invitation: InvitationOutcome | undefined;
		if (projected.kind === "issueInvitation") {
			invitation =
				result.code === "APPLIED" && result.invitation !== undefined
					? await deliver(projected.resource, result.invitation)
					: freeze({ delivery: "token_lost" as const });
		}
		return freeze({
			status: "applied",
			kind: record.kind,
			intentId: record.intentId,
			code: result.code,
			sharingRevision: result.sharingRevision,
			...(invitation === undefined ? {} : { invitation }),
			...(cleared && faulted.get(record.intentId) === undefined
				? {}
				: { recordRetained: true as const }),
		});
	}

	/**
	 * Send one attempt and settle its answer. The caller holds the in-flight claim until this ends.
	 * `order` is that of `FaultEntry`. Of what is saved for the key, only a save up to `ownSaveMark` may be
	 * this attempt's own. `ambiguousOrder` is that of `UnsentAdmission`.
	 */
	async function send(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		attempt: "initial" | "retry",
		order: number,
		ownSaveMark: number,
		ambiguousOrder = false,
	): Promise<SharingMutationOutcome> {
		const id = pendingKey(record.intentId, record.idempotencyKey);
		sendingKeys.set(id, (sendingKeys.get(id) ?? 0) + 1);
		let outcome: SharingMutationOutcome | undefined;
		try {
			outcome = await sendAndSettle(
				scope,
				record,
				projected,
				attempt,
				order,
				ownSaveMark,
				ambiguousOrder,
			);
			return outcome;
		} finally {
			const others = (sendingKeys.get(id) ?? 1) - 1;
			if (others === 0) {
				sendingKeys.delete(id);
				const refused = outcome?.status === "not_applied";
				const forgetting = forgetAfterLastSend(record, order, refused);
				if (forgetting !== undefined) await forgetting;
			} else sendingKeys.set(id, others);
		}
	}

	/**
	 * The last request with the key has ended: that of the attempt with `order`. What only running requests
	 * kept from being forgotten is forgotten now, when that attempt is settled and nothing else needs it. An
	 * attempt that stays unresolved needs it for a retry, and so does a later admission. One that was `refused`
	 * settles no key, but needs nothing either: refusals that the store confirmed together each found the other
	 * still running, and left what they had to forget.
	 */
	function forgetAfterLastSend(
		record: IntentRecord,
		order: number,
		refused: boolean,
	): Promise<void> | undefined {
		const { intentId, idempotencyKey } = record;
		const id = pendingKey(intentId, idempotencyKey);
		const refusal = deferredRefusals.get(id);
		const deferred = forgetAfterSends.get(id);
		deferredRefusals.delete(id);
		forgetAfterSends.delete(id);
		const settled = (settledKeys.get(id) ?? 0) > order;
		if (!settled && !refused) return undefined;
		// Not when an attempt was restored since: the record that is stored now needs it.
		const counts = (gone: ConfirmedGone | undefined): gone is ConfirmedGone =>
			settled && gone !== undefined && (restoredKeys.get(id) ?? 0) <= gone.confirmedAt;
		/** Each part by itself: see `DeferredGone`. */
		const forgetConfirmed = (): Promise<void> | undefined => {
			const { retire, cleared, horizons } = deferred ?? {};
			if (counts(retire)) retireUnsavedAdmission(intentId, idempotencyKey, retire, false);
			const forgetting = [
				counts(cleared)
					? forgetHorizonsIfGone(intentId, idempotencyKey, cleared, false, true)
					: undefined,
				counts(horizons)
					? forgetHorizonsIfGone(intentId, idempotencyKey, horizons, false, false)
					: undefined,
			].filter((asking) => asking !== undefined);
			return forgetting.length === 0 ? undefined : Promise.all(forgetting).then(() => undefined);
		};
		const mayForget = (left: DeferredRefusal): boolean =>
			mayForgetRefused(intentId, idempotencyKey, left, Math.max(order, left.order));
		if (refusal === undefined || !mayForget(refusal)) return forgetConfirmed();
		const forget = async (): Promise<void> => {
			await forgetRefused(intentId, idempotencyKey, refusal, refusal.ownSaveMark);
		};
		if (refusal.verifyEmpty !== true) return forget();
		return (async () => {
			const check = await confirmEmptyForRefusal(intentId, idempotencyKey);
			const { confirmed, failedAt, confirmedAt, answer } = check;
			if (!confirmed) {
				// Another request may have left a refusal meanwhile, which this answer disproves too.
				dropDisprovedRefusal(id, failedAt);
				// The refused attempt deleted its own record, so its key needs no horizons for that.
				if ((answer.found === "other_key" || answer.found === "nothing") && mayForget(refusal)) {
					const upTo = hasUnclearedAdmittedSince(id, refusal.order)
						? refusal.order
						: Math.max(order, refusal.order);
					const { observedEmptyAt } = emptySinceOf(refusal);
					const forgetting = forgetReplacedHorizons(
						intentId,
						idempotencyKey,
						upTo,
						observedEmptyAt,
						false,
						answer.readAt,
					);
					if (forgetting !== undefined) await forgetting;
				}
				return;
			}
			refusal.confirmedAt = confirmedAt;
			// Another request with the key may have started meanwhile, or even ended.
			if (
				(sendingKeys.get(id) ?? 0) === 0 &&
				deferredRefusals.get(id) === undefined &&
				mayForget(refusal)
			)
				await forget();
			else await forgetConfirmed();
		})();
	}

	async function sendAndSettle(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		attempt: "initial" | "retry",
		order: number,
		ownSaveMark: number,
		ambiguousOrder: boolean,
	): Promise<SharingMutationOutcome> {
		/** The first attempt was refused: see `initialRefusal`. */
		const refused = (code: string) =>
			initialRefusal(scope, record, projected, order, ownSaveMark, ambiguousOrder, code);
		let result: WireMutationResult;
		try {
			result = await client.execute(commandFromProjection(projected, record.idempotencyKey));
		} catch (error) {
			const code = errorCode(error);
			// Only the first attempt can be proven not applied by a pre-execution refusal: a retry's
			// refusal says nothing about what the first attempt did.
			if (attempt === "initial" && provesNotApplied(error)) return refused(code);
			return unknownEnding(scope, record, projected, order, ownSaveMark, code);
		}
		if (result.ok)
			return appliedOutcome(scope, record, projected, order, ownSaveMark, ambiguousOrder, result);
		if (attempt === "initial") return refused(result.code);
		return unknownEnding(scope, record, projected, order, ownSaveMark, "RETRY_REFUSED", {
			retryRefusedCode: result.code,
		});
	}

	/**
	 * Undo the write of an attempt that was never sent, and return the record that now stands for the
	 * intent, or `undefined` when nothing is stored. Only that exact write is undone: `begin()`'s record
	 * is deleted, and a claimed one becomes `unknown`, also when it was `pending` before the claim. A
	 * claim keeps the attempt it counted: `attempts` never goes down while the record exists, so a claim
	 * a peer makes after this undo cannot equal the one written here, not even within one clock reading.
	 * Only a record that was settled and then restored by `preserve()` can be claimed again with the same
	 * bytes. A repeated undo then marks that claim `unknown` and keeps its `attempts`, at least 2: it
	 * deletes nothing, and the claim's own answer still settles it. A record a peer changed, settled or
	 * replaced since is left as it is.
	 *
	 * A store that throws may or may not have applied this: the intent is then faulted here as
	 * `unknown`, and `recoverFaults` repeats the same conditional undo. It is never preserved instead,
	 * because that could recreate a record a peer settled, or mark a peer's newer claim `unknown`.
	 * `deleteRetryStore` is false when the command was never saved, so the application's store is not
	 * asked to delete it.
	 *
	 * An earlier attempt that was sent may have found the record written here as its only fence. It is then
	 * the `fencedSent` of `unsent`, or of the fault this call recovers, and takes the place of the deleted
	 * record in the same store update, as `unknown`: storage never holds nothing in between. When this undo
	 * finds another record instead, or none, the sent attempt is preserved again: that record may be one
	 * more submission that is undone next, also with the same key. When it is the record written here, which
	 * a peer changed, that is the fence now, and the sent attempt is kept in `shadowedSent`. When the store
	 * throws, the sent attempt stays with this undo in the fault: on its own it would find the record written
	 * here and take it for a fence.
	 *
	 * `projected` belongs to the write being undone. A sent attempt carries its own command for restoration.
	 * `entry` is the fault whose undo this repeats. `claimSaveMark` is the `ownSaveMark` of a claim. When the
	 * undo leaves nothing stored and no sent attempt to fence, `deferForget` is given what forgets the key and
	 * its command, instead of that being done here: the caller may still find that a record needs the command.
	 * It then runs that with when nothing was stored as of its own last check, or not at all.
	 *
	 * A custom `newKey` may have repeated the key for a later submission, whose record may be the same bytes.
	 * That one is left alone too, with its command. Whenever an unresolved record with the key stays, so
	 * does the command in the page, for a retry of it. With `ambiguousOrder` (see `UnsentAdmission`), what is
	 * stored may be such a record, so nothing is deleted, and the admission is taken back. Nor is anything
	 * deleted once a registry threw since then, which may have stored such a record without telling.
	 */
	async function undoUnsent(
		written: IntentRecord,
		undo: UnsentWrite,
		order: number,
		deleteRetryStore = true,
		unsent?: UnsentAdmission,
		projected?: ProjectedCommand,
		entry?: FaultEntry,
		claimSaveMark?: number,
		deferForget?: (forget: (since: EmptySince) => Promise<void>) => void,
		outcome?: { failed: boolean },
	): Promise<IntentRecord | undefined> {
		const { intentId, idempotencyKey } = written;
		const id = pendingKey(intentId, idempotencyKey);
		// Now, because another undo of this intent may drop it from the page before this one ends.
		const command = projected ?? commands.get(intentId)?.keys.get(idempotencyKey)?.command;
		if (undo === "begin" && !deleteRetryStore) markUnsaved(intentId, idempotencyKey);
		const expected = serializeIntentRecord(written);
		// A repeated undo may share the same admission with another recovery. Never borrow
		// preserved bytes from a different admission, even one with the same key.
		const history = (): PreserveHistory | undefined => {
			const held = faulted.get(intentId);
			return (
				(held?.record === written ? held.history : undefined) ?? unsent?.history ?? entry?.history
			);
		};
		const preservedExpected = () => reachablePreserved(written, history()?.preservedEdges);
		const beforeTransition = boundary();
		const ownSaveMark = unsent?.ownSaveMark ?? entry?.ownSaveMark ?? claimSaveMark;
		const takeBackAdmitted = unsent?.takeBackAdmitted ?? entry?.takeBackAdmitted;
		const ambiguousOrder =
			undo === "begin" && (unsent?.ambiguousOrder ?? entry?.ambiguousOrder) === true;
		const cancelled: CancelledUnsent = {
			handedSent: mergeHandedSent(unsent?.handedSent, entry?.handedSent),
			intentId,
			key: idempotencyKey,
			written,
			order,
			deleteRetryStore,
			...withShadowedPeer(unsent?.shadowedPeerKey ?? entry?.shadowedPeerKey),
			...withOwnSaveMark(ownSaveMark),
			...(takeBackAdmitted === undefined ? {} : { takeBackAdmitted }),
			...(command === undefined ? {} : { command }),
		};
		if (unsent !== undefined) unsent.cancelled = cancelled;
		// Before the store is asked: from now on `preserveUnresolved` waits instead of handing over.
		const [undos, endUndo] = undo === "begin" ? beginUndo(written) : [undefined, undefined];
		const ended = () => {
			noteRemoval(intentId, idempotencyKey);
			endUndo?.();
			if (unsent !== undefined) endUnsent(unsent);
		};
		const handoffs = (preserved: PreserveHistory | undefined, sent?: SentAttempt): SentSource[] => {
			if (undo !== "begin") return [];
			const held = faulted.get(intentId);
			// A sent attempt faulted on its own needs a fence just as well. It may be the newer one.
			const fault = held?.undo === undefined || held.record === written ? held : undefined;
			return [
				sentOf(fault),
				fault?.handedSent,
				unsent?.fencedSent,
				unsent?.handedSent,
				entry?.handedSent,
				cancelled.handedSent,
				preserved?.connectedSent,
				sent,
			];
		};
		const sentFence = (): SentAttempt | undefined => {
			const newest = newestLiveSent(...handoffs(history()));
			return newest === undefined ? undefined : boundSentAttempt(newest);
		};
		/** Also what a settlement that overlaps this undo added since. */
		const owedDelete = (): DeferredDelete | undefined => {
			const held = faulted.get(intentId);
			return (
				entry?.settledKeyToDelete ??
				(held?.record === written ? held.settledKeyToDelete : undefined)
			);
		};
		let stored: IntentRecord | undefined;
		let sent: SentAttempt | undefined;
		/** When nothing was stored: as of the delete, or else of just before the store was asked. */
		let observedEmptyAt = beforeTransition.sequence;
		const seen: LeftRecord = { askedAt: 0, left: undefined };
		try {
			const result = await registry.transition(intentId, idempotencyKey, (current) => {
				observedEmptyAt = beforeTransition.sequence;
				seen.askedAt = ++sequence;
				seen.left = serializeIntentRecord(current);
				if (ambiguousOrder) return undefined;
				// The record is then a later submission's, also when both have the same bytes.
				if (admittedSince(intentId, idempotencyKey, order)) return undefined;
				if (
					undo === "begin" &&
					(hasPendingHooklessBegin(intentId) ||
						hasUnreportedThrowSince(intentId, idempotencyKey, order))
				)
					return undefined;
				const fenced = sentFence()?.record;
				const merged = seen.left !== expected;
				if (merged && (undo !== "begin" || !preservedExpected().has(seen.left))) return undefined;
				const leave = (next: IntentRecord): IntentRecord => {
					seen.left = serializeIntentRecord(next);
					return freeze(next);
				};
				if (undo === "claim")
					return leave({ ...withAppliedHorizon(current, order), status: "unknown" as const });
				observedEmptyAt = ++sequence;
				seen.left = undefined;
				if (fenced === undefined) return null;
				const next = merged ? tightenRecord(fenced, current) : fenced;
				return leave({
					...next,
					status: "unknown" as const,
					updatedAt: merged ? Math.max(stamp(next), current.updatedAt) : stamp(next),
				});
			});
			sent = sentFence();
			// Before this undo ends: one that overlaps it may hear that nothing is stored, and must keep the
			// saved command, which the sent attempt still needs.
			if (sent !== undefined && undos !== undefined) undos.waited = true;
			// A preservation already in flight may still refer to this admission after the undo ends.
			const preserved = history();
			if (preserved !== undefined) cancelled.history = preserved;
			if (sent !== undefined) cancelled.fencedSent = sent;
			stored = result.record;
			noteTransitionRecord(intentId, idempotencyKey, stored, seen, beforeTransition.sequence);
			// Gone, or replaced here or by a peer: the key stands for what was admitted before it. A peer that
			// changed the record instead relies on it. With an ambiguous order, the other admission may be what is
			// stored, and must not count as the earlier one.
			const superseded = admittedSince(intentId, idempotencyKey, order);
			if (
				ambiguousOrder ||
				result.changed ||
				stored?.idempotencyKey !== idempotencyKey ||
				superseded
			) {
				clearCancelled(id, written);
				takeBackAdmitted?.();
			} else if (undo === "begin" && stored.status === "unknown") {
				// A recovery can receive additional faults while the transition is pending.
				cancelled.handedSent = mergeHandedSent(...handoffs(preserved, sent));
				retainCancelled(cancelled);
			}
			ended();
		} catch {
			sent = sentFence();
			ended();
			noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeTransition.sequence);
			// This undo deletes nothing, whether it is repeated or not.
			if (ambiguousOrder) takeBackAdmitted?.();
			const existing = faulted.get(intentId);
			const owed = withSettledKey(owedDelete());
			const peer = withShadowedPeer(unsent?.shadowedPeerKey ?? existing?.shadowedPeerKey);
			const preserved = history();
			const own: FaultEntry = {
				record: written,
				undo,
				handedSent: mergeHandedSent(...handoffs(preserved, sent)),
				...(preserved === undefined ? {} : { history: preserved }),
				deleteRetryStore,
				order,
				...withProjected(command),
				...peer,
				...owed,
				...(takeBackAdmitted === undefined ? {} : { takeBackAdmitted }),
				...withOwnSaveMark(ownSaveMark),
				...(ambiguousOrder ? { ambiguousOrder } : {}),
			};
			holdUndoFault(own, sent);
			if (outcome !== undefined) outcome.failed = true;
			return freeze({ ...written, status: "unknown" as const });
		}
		// With one key for both (a custom `newKey`), a `pending` record is another submission's. Undoing that
		// one would leave nothing for the sent attempt. An `unknown` one may belong to another revision,
		// allow a longer retry window or allow a retry on a clock that was set back.
		const needsPreserve =
			sent !== undefined &&
			(stored?.idempotencyKey !== sent.record.idempotencyKey ||
				stored.status === "pending" ||
				(stored.status === "unknown" &&
					(stored.revisionDigest !== sent.record.revisionDigest ||
						looserHorizon(stored, sent.record) ||
						stored.updatedAt < sent.record.updatedAt)));
		const deleteLater = owedDelete();
		// The record written here, which a peer changed.
		const shadowedPeerKey =
			stored?.idempotencyKey === idempotencyKey && sent?.record.idempotencyKey !== idempotencyKey
				? idempotencyKey
				: undefined;
		// The record of a peer that the sent attempt relied on before. The peer may have brought it back.
		const heldPeerKey = faulted.get(intentId)?.shadowedPeerKey;
		const peerKey = shadowedPeerKey ?? unsent?.shadowedPeerKey ?? heldPeerKey;
		const surviving = mergeHandedSent(...handoffs(history(), sent));
		if (faulted.get(intentId)?.record === written) faulted.delete(intentId);
		// Nothing fences the sent attempt until the preservation below has ended, so it stays faulted
		// meanwhile. No store call failed here, so `faultGeneration` does not change.
		if (sent !== undefined && needsPreserve) holdSurvivingSent(intentId, peerKey, surviving);
		if (sent !== undefined) {
			const sentKey = sent.record.idempotencyKey;
			if (!needsPreserve) {
				clearFaultForKey(intentId, sentKey, sent.order);
				if (stored !== undefined) {
					markRestored(intentId, sentKey);
					rememberRestored(stored, sent.record, sent.projected, beforeTransition.sequence);
				}
			} else {
				// The record was gone or replaced before the sent attempt could take its place. What stands for
				// the intent now is that attempt, restored or faulted here, or the other record, which may be
				// a submission still to be undone here. Nothing it needs is cleaned up below.
				const beforeRestore = ++sequence;
				const generation = faultGeneration;
				const kept = await preserveUnresolved(sent, peerKey);
				if (kept.verified && kept.settled !== true) {
					stored = kept.fence.record;
					rememberRestored(stored, sent.record, sent.projected, beforeRestore);
				}
				if (kept.verified && faultGeneration === generation) {
					const next = await recoverIntent(intentId);
					if (next.recovered) stored = next.record;
				}
			}
		}
		const left = stored;
		// With one key for both, what is remembered of the key is about the sent attempt too.
		const sentSameKey = sent?.record.idempotencyKey === idempotencyKey;
		// A sent attempt that could not be restored is faulted now, and still needs the command.
		const cleared = left === undefined && sent === undefined;
		const forget = async (since: EmptySince = { emptyAt: 0, observedEmptyAt }): Promise<void> => {
			const empty = laterEmpty({ emptyAt: 0, observedEmptyAt }, since);
			// `forgetCommand` does this below, once it knows that no record with the key is stored.
			const later = undo === "begin" && cleared;
			// Only what is remembered of the saves: a peer removed or replaced the record, and may bring it back.
			if (!later && left?.idempotencyKey !== idempotencyKey && !sentSameKey) {
				const emptyAt = Math.max(beforeTransition.sequence, empty.emptyAt);
				const gone = { ...empty, confirmedAt: order, emptyAt };
				retireUnsavedAdmission(intentId, idempotencyKey, gone, false);
			}
			// Otherwise the key stands for the record that stays: a restored attempt, a later one, or a peer's.
			if (
				undo !== "begin" ||
				survives(left, idempotencyKey) ||
				(sentSameKey && liveSent(sent) !== undefined)
			)
				return;
			// A preservation that waited is about to restore a sent attempt, which needs the saved command. Asked
			// again after every wait: it may wait for another undo of the record that overlaps this one.
			const unneeded = (): boolean => undos?.waited !== true;
			const mayDelete = cleared && unneeded();
			const ownCutoff = ownCutoffOf(intentId, idempotencyKey, order, ownSaveMark, beforeTransition);
			const keepOwnSince = keepOwnSinceOf(
				intentId,
				idempotencyKey,
				order,
				ownCutoff,
				beforeTransition,
			);
			const clearedSince = keepOwnSince === undefined ? beforeTransition : ownCutoff;
			const forgotten = await forgetCommand(
				intentId,
				idempotencyKey,
				mayDelete && deleteRetryStore,
				cleared ? clearedSince : undefined,
				keepOwnSince,
				ownCutoff,
				false,
				cleared ? empty : undefined,
				unneeded,
				// This admission was never sent: an earlier attempt with the key may still need them.
				false,
			);
			// The application's store may hold one command per intent. A surviving key may still need it.
			if (forgotten.kind === "same_key" || !mayDelete || deleteLater?.key === undefined) return;
			/** When nothing was stored, for the settled key. */
			let settledEmptyAt = empty.observedEmptyAt;
			if (retainedSince(id, settledEmptyAt)) {
				// Check again before deleting the shared copy, because nobody else deletes it later.
				const { gone, at } = await recheckGone(intentId, idempotencyKey);
				if (!gone) {
					dropDisprovedRefusal(id, at);
					return;
				}
				settledEmptyAt = at;
			}
			const settledKey = deleteLater.key;
			if (settledKey === undefined || !unneeded()) return;
			// Taken before anything is awaited: an undo that overlaps this one must not ask again.
			deleteLater.key = undefined;
			await forgetCommand(
				intentId,
				settledKey,
				true,
				beforeTransition,
				undefined,
				deleteLater.cutoff,
				false,
				{ emptyAt: 0, observedEmptyAt: settledEmptyAt },
				unneeded,
			);
		};
		if (deferForget !== undefined && cleared) deferForget(forget);
		else await forget();
		return left;
	}

	/** `record`, unless it is another admission's: nothing about a replacement is reported. */
	function sameKey(record: IntentRecord | undefined, key: string): IntentRecord | undefined {
		return record?.idempotencyKey === key ? record : undefined;
	}

	function blocked(reason: MutationBlockReason, record?: IntentRecord): SharingMutationOutcome {
		return freeze({
			status: "blocked",
			reason,
			...(record === undefined
				? {}
				: { kind: record.kind, intentId: record.intentId, intentStatus: record.status }),
		});
	}

	interface ObservedRecord {
		readonly record: IntentRecord;
		/** Taken just before the read: whatever is admitted later is not what was read. */
		readonly observedBoundary: Boundary;
		/** The `sequence` just after the read. */
		readonly afterReadAt: number;
	}
	/**
	 * The record of `intentId`, only when it belongs to this scope's actor, tenant and resource. A submission
	 * here may repeat the key while the store reads, and nothing then tells which of the two was read, so the
	 * record is read once more. One that is admitted during that read too is later than the boundary.
	 */
	async function owned(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<ObservedRecord | undefined> {
		const read = async () => {
			const observedBoundary = boundary();
			const record = await registry.get(intentId);
			// At once, before anything else is awaited: a deletion may be confirmed meanwhile. As of before the
			// read, which may be slow: it says nothing about a deletion since it started.
			if (record !== undefined) {
				const { sequence: at } = observedBoundary;
				noteSameKeyRetained(intentId, record.idempotencyKey, at, toldAtOf(record, at));
			}
			return { record, observedBoundary, afterReadAt: ++sequence };
		};
		let found = await read();
		if (
			found.record !== undefined &&
			admittedSince(intentId, found.record.idempotencyKey, found.observedBoundary.sequence)
		)
			found = await read();
		const { record, ...observed } = found;
		if (record === undefined) return undefined;
		const digest = await resourceDigestFor(scope, resource);
		return record.resourceDigest === digest ? { record, ...observed } : undefined;
	}

	/**
	 * `owned()` (`durable: true`), or this runner's faulted record of the intent when storage holds
	 * none it can read, or only the unsent write that stands for it (`durable: false`). `mayDeleteStore`
	 * is false when a fault held now says that the command was never saved in the application's store.
	 * `observedBoundary` is that of `owned()`, or for a fault just after the `order` of its attempt: whatever
	 * is admitted later is not part of it, also when that was before the fault was read. `observedAt` is when
	 * either was read, for what is known of the intent as a whole.
	 */
	async function ownedOrFaulted(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<
		| {
				readonly record: IntentRecord;
				readonly durable: boolean;
				readonly mayDeleteStore: boolean;
				readonly observedBoundary: Boundary;
				readonly observedAt: Boundary;
		  }
		| undefined
	> {
		const read = async (): Promise<ObservedRecord | undefined> => {
			const found = await contained(() => owned(scope, resource, intentId));
			return found.ok ? found.value : undefined;
		};
		const beforeHeld = faulted.get(intentId);
		let stored = await read();
		// A recovery that ended the fault while this read ran also changed what is stored.
		if (
			beforeHeld !== undefined &&
			faulted.get(intentId) !== beforeHeld &&
			(stored === undefined || isUnchangedPairedUndo(beforeHeld, stored.record))
		)
			stored = await read();
		const held = faulted.get(intentId);
		if (stored !== undefined && !isUnchangedPairedUndo(held, stored.record)) {
			const { record, observedBoundary } = stored;
			const mayDeleteStore = mayDeleteStoreOf(record);
			const observedAt = observedBoundary;
			return freeze({ record, durable: true, mayDeleteStore, observedBoundary, observedAt });
		}
		if (held === undefined) return undefined;
		// Before the await: a concurrent recovery may end the fault meanwhile.
		const observedAt = boundary();
		const { order, ownSaveMark } = held.fencedSent ?? held;
		const observedBoundary: Boundary = {
			sequence: order + 1,
			saveMark: ownSaveMark ?? observedAt.saveMark,
		};
		const record = faultedRecord(held);
		const mayDeleteStore =
			held.fencedSent === undefined ? held.deleteRetryStore !== false : mayDeleteStoreOf(record);
		return record.resourceDigest === (await resourceDigestFor(scope, resource))
			? freeze({ record, durable: false, mayDeleteStore, observedBoundary, observedAt })
			: undefined;
	}

	async function guarded(
		run: () => Promise<SharingMutationOutcome>,
		kind?: SharingKitCommandKind,
	): Promise<SharingMutationOutcome> {
		try {
			return await run();
		} catch (error) {
			const outcome = unavailableFrom(error, kind);
			if (outcome !== undefined) return outcome;
			throw error;
		}
	}

	function captureRetry(options: { readonly command?: unknown }) {
		if (!("command" in options)) return undefined;
		try {
			return projectCommand(options.command);
		} catch (error) {
			if (error instanceof SharingCommandError) return "COMMAND_MISMATCH" as const;
			throw error;
		}
	}

	// The same intent can be submitted with a different precondition. Only the original
	// may be retried, including when a page or application store supplies the command.
	async function matchesRevision(record: IntentRecord, projected: ProjectedCommand) {
		const revision = projected.expectedSharingRevision;
		if (revision === undefined) return record.revisionDigest === undefined;
		return (await revisionDigestFor(record.intentId, revision)) === record.revisionDigest;
	}

	async function retryCommand(
		record: IntentRecord,
		scope: SharingScope,
		supplied: ProjectedCommand | "COMMAND_MISMATCH" | undefined,
	) {
		const { intentId, idempotencyKey } = record;
		if (supplied === "COMMAND_MISMATCH") return supplied;
		if (supplied !== undefined) {
			const identity = await intentIdentity(scope, supplied);
			return identity.intentId === intentId && (await matchesRevision(record, supplied))
				? supplied
				: "COMMAND_MISMATCH";
		}
		const keys = commands.get(intentId)?.keys;
		if (keys !== undefined) {
			const own = keys.get(idempotencyKey);
			if (own !== undefined && (await matchesRevision(record, own.command))) return own.command;
			for (const held of keys.values()) {
				if (held !== own && (await matchesRevision(record, held.command))) return held.command;
			}
		}
		if (!retryCommands.hasLoadStore(intentId, idempotencyKey)) return undefined;
		const loaded = await contained(() => retryCommands.load(intentId, idempotencyKey));
		if (!loaded.ok || loaded.value === undefined || loaded.value === null) return undefined;
		let projected: ProjectedCommand;
		try {
			projected = parseProjection(loaded.value);
		} catch {
			return undefined;
		}
		// A stored command is used only when it is exactly the command the intent was admitted for.
		const identity = await intentIdentity(scope, projected);
		return identity.intentId === intentId && (await matchesRevision(record, projected))
			? projected
			: undefined;
	}

	const runner: SharingMutationRunner = {
		capabilities: freeze({
			retry: registry.retryWindow !== undefined,
			resolve: resolveOutcome !== undefined,
			release: acknowledgeDuplicateRisk !== undefined,
		}),
		async submit(scopeInput, command, expectedResource) {
			if (!active()) return blocked("SCOPE_CHANGED");
			const stillActive = activeSinceNow();
			// Snapshot synchronously, before the first await.
			let projected: ProjectedCommand;
			let scope: SharingScope;
			try {
				projected = projectCommand(command);
				if (expectedResource !== undefined) {
					const expected = normalizeResource(expectedResource);
					if (projected.resource.id !== expected.id || projected.resource.type !== expected.type)
						return freeze({ status: "invalid", code: "COMMAND_INVALID" });
				}
				scope = normalizeScope(scopeInput);
			} catch {
				return freeze({ status: "invalid", code: "COMMAND_INVALID" });
			}
			if (projected.kind === "issueInvitation" && onInvitationIssued === undefined) {
				return freeze({
					status: "unavailable",
					code: "INVITATION_CALLBACK_MISSING",
					kind: projected.kind,
				});
			}
			return guarded(async () => {
				// Before the recovery: while it waits, another call may lose its fence and a third recover it.
				let startFaultGen = faultGeneration;
				const recovered = await recoverFaults();
				if (!stillActive()) return blocked("SCOPE_CHANGED");
				// Fail closed while a fence this runner owes could not be established.
				if (!recovered || faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
				const hooked = hasAdmissionHook(registry);
				let ownIntentId: string | undefined;
				if ((!hooked || shadowedSent.size > 0) && hasWebCrypto()) {
					ownIntentId = (await intentIdentity(scope, projected)).intentId;
					if (!stillActive()) return blocked("SCOPE_CHANGED");
					if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
				}
				const expectedIntentId = hooked ? undefined : ownIntentId;
				if (ownIntentId !== undefined && shadowedSent.has(ownIntentId)) {
					// A sent attempt relies on a peer's record, which that peer may have removed since.
					const beforeRead = ++sequence;
					const current = await registry.get(ownIntentId);
					if (current !== undefined) {
						const toldAt = toldAtOf(current, beforeRead);
						noteSameKeyRetained(ownIntentId, current.idempotencyKey, beforeRead, toldAt);
					}
					if (!stillActive()) return blocked("SCOPE_CHANGED");
					if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
					const shadowed = shadowedSent.get(ownIntentId);
					if (current === undefined && shadowed !== undefined) {
						const { sent } = shadowed;
						promoteShadowed(ownIntentId, shadowed.peerKey);
						// That fault is this call's own, and is recovered here.
						startFaultGen = faultGeneration;
						const beforeRestore = ++sequence;
						const restored = await preserveUnresolved(sent, shadowed.peerKey);
						if (!stillActive()) return blocked("SCOPE_CHANGED");
						if (!restored.verified) return blocked("STORAGE_FAULT");
						if (restored.settled !== true) {
							const { record } = restored.fence;
							rememberRestored(record, sent.record, sent.projected, beforeRestore);
							if (isInflight(ownIntentId)) return blocked("IN_FLIGHT", record);
							return blocked(
								record.status === "abandoned" ? "ABANDONED_NEEDS_RESOLUTION" : "UNRESOLVED_INTENT",
								record,
							);
						}
						// Resolved or released meanwhile: this submission is a new one.
						if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
					}
				}
				const beforeBegin = ++sequence;
				/** Before any save of another admission that repeats the key while this one waits. */
				let ownSaveMark = retryCommands.mark();
				/** When the store created the record, which may be long after this call asked it to. */
				let admittedOrder: number | undefined;
				/** The key that the hook told for that record. */
				let createdKey: string | undefined;
				/** Whether the registry passed the hook on in this call: it may do so in one, and not in another. */
				let calledHook = false;
				/** The record that was there before, and when the hook told of it. */
				interface FoundInHook {
					readonly at: number;
					readonly intentId: string;
					readonly text: string | undefined;
				}
				/** Only that of the hook's last run. */
				let foundInHook: FoundInHook | undefined;
				// Another registry may store the record long before it answers, and never say so. The kit's own
				// tells in the hook below, so a record that was there before can be retried until then.
				// Held apart from `claim`, because such a registry may pass the hook on and tell of another id there
				// than the one calculated here, which it may still answer with.
				let preClaim: InflightClaim | undefined =
					expectedIntentId === undefined ? undefined : claimInflight(expectedIntentId);
				const releasePreClaim = () => {
					preClaim?.release();
					preClaim = undefined;
				};
				/** On the intent that the hook told of, or that was answered, unless `preClaim` is on that one. */
				let claim: InflightClaim | undefined;
				/** The intent that the hook told of, or that was answered. */
				let claimedIntentId: string | undefined;
				/** Kept while the record may still be undone: until it is sent, or given to `undoUnsent`. */
				let unsent: UnsentAdmission | undefined;
				let ended = false;
				const release = () => {
					claim?.release();
					claim = undefined;
					claimedIntentId = undefined;
				};
				const claimFor = (intentId: string) => {
					if (claim !== undefined && claimedIntentId === intentId) return;
					release();
					claimedIntentId = intentId;
					// One claim is enough for this call.
					if (preClaim !== undefined && intentId === expectedIntentId) return;
					claim = claimInflight(intentId);
				};
				const giveUp = (mayHaveCommitted: boolean) => {
					if (unsent !== undefined) giveUpUnsent(unsent, mayHaveCommitted);
					unsent = undefined;
				};
				/** Whether what `begin()` answered is noted. What its hook found is then judged by that answer. */
				let began = false;
				let hookless = hooked ? undefined : beginHookless(expectedIntentId);
				const foundHold = hooked ? beginFoundHold() : undefined;
				/** The horizons that only stay because a registry threw while this call ran: see `forgetHeldHorizons`. */
				const recheck = new Map<string, HeldHorizons>();
				let rechecking: Promise<void> | undefined;
				const endHookless = () => {
					for (const [id, held] of hookless?.end() ?? []) recheck.set(id, held);
					hookless = undefined;
				};
				const endFoundHold = () => {
					for (const [id, held] of foundHold?.end() ?? []) recheck.set(id, held);
				};
				/** Ask the store about what is held for `intent`, and `key` when known, before it is forgotten. */
				const recheckHeld = (intent: string | undefined, key: string | undefined) => {
					for (const [id, held] of heldHorizonsFor(intent, key)) {
						recheck.set(id, held);
						forgetHorizonsAfterHookless.delete(id);
					}
				};
				try {
					// Claimed in the very store callback that creates the record, before any other call can see
					// it, so nothing else in this runner retries, settles or abandons the intent while its
					// first attempt is about to be sent. Held until that attempt has ended.
					const begun = await registry.begin(
						withAdmissionHook(
							{ scope, projected },
							(intentId, creating, key, existing, candidate) => {
								// A registry other than the kit's own may pass the hook on, and still answer with an id of its
								// own. Its call therefore stays counted in `hookless`, and keeps its claims, until `begin()`
								// returns or throws. An earlier run of the callback was not committed.
								if (hooked) release();
								hookless?.track(undefined);
								calledHook = true;
								giveUp(false);
								admittedOrder = undefined;
								createdKey = undefined;
								foundInHook =
									creating || ended ? undefined : { at: ++sequence, intentId, text: existing };
								// Until this call notes that record, whoever hears only now that nothing was stored before
								// that must not forget the horizon.
								foundHold?.track(foundInHook?.intentId);
								// A store that runs it once this call has ended must leave no claim behind.
								if (!creating || ended) return undefined;
								admittedOrder = nextOrder();
								createdKey = key;
								// The id is not the one that this registry answers with, so nothing can be noted for an
								// intent before it does.
								if (!hooked && customHooklessIntentIds) return undefined;
								// Until it answers or throws, it may have created the record of that intent instead.
								if (intentId !== expectedIntentId) hookless?.track(intentId);
								claimFor(intentId);
								if (key === undefined) return undefined;
								unsent = beginUnsent(intentId, key);
								noteUnsent(unsent, admittedOrder);
								// Other tabs then know the window of an earlier attempt with the key that was applied, also
								// while this one is still `pending`. `createdAt` and `attempts` stay its own, because they
								// tell it from that one.
								if (candidate === undefined) return undefined;
								const bounded = withAppliedHorizon(candidate, admittedOrder);
								unsent.written = bounded;
								return bounded === candidate ? undefined : bounded;
							},
						),
					);
					const { record } = begun;
					// Read before anything is changed: an answer without a record throws here.
					const { intentId: answeredId } = record;
					if (expectedIntentId !== undefined) {
						// Deleted first, so an id answered again becomes the newest.
						mappedIntentId.delete(expectedIntentId);
						mappedIntentId.set(expectedIntentId, answeredId);
						dropOldest(mappedIntentId);
					}
					// Assigned in the callback, which the compiler does not follow.
					const noted = unsent as UnsentAdmission | undefined;
					const claimedId = claimedIntentId as string | undefined;
					// Each of them: a registry may answer with the id that its hook told, which is not the one
					// calculated here.
					if (
						(expectedIntentId !== undefined && record.intentId !== expectedIntentId) ||
						(claimedId !== undefined && record.intentId !== claimedId) ||
						(noted !== undefined && record.intentId !== noted.intentId)
					)
						customHooklessIntentIds = true;
					if (!begun.admitted) {
						// This call sends nothing: only another call's claim means that the intent is in flight.
						release();
						releasePreClaim();
						// Its own record, if the callback created one, is not what the store kept.
						// Still, the store may have committed it and answered with what a peer made of it since. A
						// claim made before that is then gone.
						const created = admittedOrder as number | undefined;
						if (created !== undefined) mark(intentReplacedAt, record.intentId, created);
						// What the hook told of was there by then, and may be gone by the time of this answer. Otherwise
						// only the answer tells: the registry called no hook, or answers with an id of its own, or a peer
						// changed what the hook told of or what this call created.
						const told = foundInHook as FoundInHook | undefined;
						const exactHook =
							told?.intentId === record.intentId && told.text === serializeIntentRecord(record)
								? told.at
								: undefined;
						noteSameKeyRetained(
							record.intentId,
							record.idempotencyKey,
							exactHook,
							toldAtOf(record, exactHook ?? created ?? beforeBegin),
						);
						const createdRecordKey = noted?.key ?? (createdKey as string | undefined);
						const createdAdmittedKey =
							noted?.key ?? (!hooked && customHooklessIntentIds ? createdKey : undefined);
						if (
							created !== undefined &&
							createdAdmittedKey !== undefined &&
							(noted === undefined || noted.intentId !== record.intentId)
						) {
							// The hook told of the id of a registry that this one wraps, which was noted unless this one
							// was known to answer with its own. What may be stored has the id that was answered.
							giveUp(false);
							const { intentId } = record;
							const endUnsaved = beginUnsaved(intentId, createdAdmittedKey);
							// Never pending: another submission here may have the same key, and is.
							const transferred: UnsentAdmission = {
								intentId,
								key: createdAdmittedKey,
								endUnsaved,
							};
							noteUnsent(transferred, created);
							giveUpUnsent(transferred, true);
						} else giveUp(created !== undefined);
						// It may have created this record, which a peer changed since, without telling, or not
						// with which key.
						if (
							hookless !== undefined &&
							(!calledHook || (created !== undefined && createdAdmittedKey === undefined))
						)
							noteUnreportedNonAdmitted(record.intentId, record.idempotencyKey);
						// Only now, so that what the store may have created counts as admitted.
						began = true;
						endHookless();
						endFoundHold();
						// A registry that ignores what the hook returns may have stored it with a window of its own. Also
						// for a call that may no longer act: other tabs have to know the earlier window all the same.
						let found = record;
						if (needsTightening(record))
							found =
								(await tightenStoredUnknown(record.intentId, record.idempotencyKey)) ?? record;
						const reusable =
							found.status !== "abandoned" && (await matchesRevision(found, projected));
						if (!stillActive()) return blocked("SCOPE_CHANGED");
						// The identical command, submitted again, is a complete command for an explicit retry.
						// It is held for the stored key, which a peer may have admitted or restored, unless this
						// runner retired that key or superseded the intent while the store was answering. An
						// abandoned intent can never be retried. When this call created the record with that key, which a
						// peer changed since, the command is held as of then: an earlier attempt with the key may have been
						// retired since this call started.
						if (reusable) {
							const createdSameKey =
								created !== undefined && createdRecordKey === record.idempotencyKey;
							rememberCommand(
								record.intentId,
								record.idempotencyKey,
								projected,
								beforeBegin,
								createdSameKey,
								createdSameKey ? created : undefined,
							);
						}
						if (isInflight(record.intentId)) return blocked("IN_FLIGHT", found);
						return blocked(
							found.status === "abandoned" ? "ABANDONED_NEEDS_RESOLUTION" : "UNRESOLVED_INTENT",
							found,
						);
					}
					// Created from absence, so a peer removed the record a sent attempt relied on, only after the
					// check above. The fault stops this submission, whose undo then restores that attempt.
					const relied = shadowedSent.get(record.intentId);
					if (relied !== undefined) promoteShadowed(record.intentId, relied.peerKey);
					// For a registry that did not call the hook. It may also identify the intent in its own way.
					if (preClaim !== undefined && record.intentId === expectedIntentId) {
						release();
						claim = preClaim;
						preClaim = undefined;
						claimedIntentId = record.intentId;
					} else {
						claimFor(record.intentId);
						releasePreClaim();
					}
					// Without a hook that told of it, as of now: only what is retired later than that is meant.
					const order = (admittedOrder as number | undefined) ?? nextOrder();
					rememberCommand(
						record.intentId,
						record.idempotencyKey,
						projected,
						beforeBegin,
						true,
						order,
					);
					mark(intentReplacedAt, record.intentId, order);
					/** What the hook noted under an id or a key that is not the one answered, for that one. */
					let carriedSent: SentAttempt | undefined;
					let handedSent: Map<string, SentAttempt> | undefined;
					let carriedPeer: string | undefined;
					if (
						noted !== undefined &&
						(noted.intentId !== record.intentId || noted.key !== record.idempotencyKey)
					) {
						carriedSent = liveSent(noted.fencedSent);
						const live = mergeHandedSent(noted.handedSent, noted.history?.connectedSent);
						if (live.size > 0) handedSent = live;
						carriedPeer = noted.shadowedPeerKey;
						// Handed over below, so nothing is faulted.
						delete noted.fencedSent;
						delete noted.handedSent;
						delete noted.history;
						giveUp(false);
					}
					if (unsent === undefined) {
						// Another one with the key, whose record may have been created before or after this one.
						const ambiguous = admittedSince(record.intentId, record.idempotencyKey, beforeBegin);
						const admitted = beginUnsent(record.intentId, record.idempotencyKey);
						if (ambiguous) admitted.ambiguousOrder = true;
						noteUnsent(admitted, order);
						// A sent attempt may have found the record before this answer said whose it is.
						const id = pendingKey(record.intentId, record.idempotencyKey);
						const carried = pendingOtherKey.get(id);
						if (carried !== undefined) {
							pendingOtherKey.delete(id);
							carried.admission = admitted;
							if (carried.history !== undefined) {
								admitted.history = carried.history;
								connectMerges(record, carried.history);
							}
						}
						if (carried !== undefined || handedSent !== undefined || carriedSent !== undefined) {
							refreshHandoffs(
								admitted,
								handedSent,
								carriedSent,
								carried?.handedSent,
								carried?.sent,
							);
							if (admitted.fencedSent !== undefined) {
								const peer =
									carried?.shadowedPeerKey ??
									(carriedSent !== undefined || handedSent !== undefined ? carriedPeer : undefined);
								if (peer !== undefined) admitted.shadowedPeerKey = peer;
							}
						}
						unsent = admitted;
					}
					unsent.written = record;
					if (unsent.history !== undefined) {
						connectMerges(record, unsent.history);
						refreshHandoffs(unsent);
					}
					// Before anything is awaited: the send may take long.
					began = true;
					endHookless();
					endFoundHold();
					// The record of this intent is stored now, so its own are only asked about at the end. The others need
					// not wait for that, nor the send for them.
					const others = [...recheck].filter(([, held]) => held.intentId !== record.intentId);
					for (const [id] of others) recheck.delete(id);
					if (others.length > 0) rechecking = forgetHeldIfEmpty(others);
					const admission = unsent;
					// A wrapped registry may bind the revision to a different intent or omit it.
					// Verify the admitted record before saving or sending the command.
					let revisionValid: boolean;
					if (projected.expectedSharingRevision === undefined) {
						revisionValid = record.revisionDigest === undefined;
					} else if (record.revisionDigest === undefined) {
						revisionValid = false;
					} else {
						const checked = await contained(() => matchesRevision(record, projected));
						revisionValid = checked.ok && checked.value;
					}
					const refused = (): "SCOPE_CHANGED" | "STORAGE_FAULT" | undefined => {
						if (!stillActive()) return "SCOPE_CHANGED";
						if (!revisionValid) return "STORAGE_FAULT";
						// Another call may have lost its fence since the recovery above, even if a third one
						// has recovered it by now.
						return faultedSince(startFaultGen) ? "STORAGE_FAULT" : undefined;
					};
					// Before the save, so the application's store never receives a fenced command.
					let refusal = refused();
					let didSave = false;
					if (refusal === undefined && retryCommands.hasSaveStore()) {
						const saving = contained(() =>
							retryCommands.save(record.intentId, record.idempotencyKey, projected),
						);
						// Now, because another admission with the key may save its command while this one waits.
						ownSaveMark = retryCommands.mark();
						const saved = await saving;
						// A save that fails may still have stored the command.
						didSave = !saved.ok || saved.value;
						// Asked again now, with nothing awaited before the send.
						refusal = refused();
					}
					if (didSave) markSaved(record.intentId, record.idempotencyKey, ownSaveMark);
					admission.endUnsaved(!didSave);
					if (refusal !== undefined) {
						unsent = undefined;
						admission.ownSaveMark = ownSaveMark;
						const undone = await undoUnsent(record, "begin", order, didSave, admission, projected);
						return blocked(
							refusal,
							refusal === "STORAGE_FAULT" ? undefined : sameKey(undone, record.idempotencyKey),
						);
					}
					// Sent from here on, and never undone: its record is a fence like any other.
					unsent = undefined;
					endUnsent(admission);
					admission.commitAdmitted?.();
					return await send(
						scope,
						record,
						projected,
						"initial",
						order,
						ownSaveMark,
						admission.ambiguousOrder,
					);
				} finally {
					ended = true;
					// Still counted only when `begin()` threw.
					const threwHookless = hookless !== undefined;
					// It may have stored a record without telling, or told of an id that is not known to be the one it
					// answers with.
					const mayHaveUnreportedCommit =
						threwHookless &&
						(!calledHook ||
							(admittedOrder !== undefined &&
								(customHooklessIntentIds ||
									unsent === undefined ||
									unsent.intentId !== expectedIntentId)));
					const unreportedIntentId = customHooklessIntentIds ? undefined : expectedIntentId;
					// The hook told of a record for another id than the calculated one, but not of its key.
					const toldIntentId =
						mayHaveUnreportedCommit &&
						admittedOrder !== undefined &&
						createdKey === undefined &&
						claimedIntentId !== expectedIntentId
							? claimedIntentId
							: undefined;
					/** The record that the hook found, unless `begin()` answered, which then tells more. */
					const told = began ? undefined : (foundInHook as FoundInHook | undefined);
					// A registry may identify intents in its own way, also when it has not answered yet, or only with the
					// ids calculated here: the record may then be of any intent that has a horizon here.
					const bounded = threwHookless ? [...intentsWithHorizon()] : [];
					// All before the call stops counting as running, which forgets what is held for it.
					if (mayHaveUnreportedCommit) {
						recheckHeld(unreportedIntentId, createdKey);
						if (toldIntentId !== undefined) recheckHeld(toldIntentId, undefined);
						for (const intent of bounded) recheckHeld(intent, createdKey);
						noteUnreportedThrow(unreportedIntentId, createdKey);
						if (toldIntentId !== undefined) noteUnreportedThrow(toldIntentId, undefined);
						// Without an id, that already counts for every intent.
						if (unreportedIntentId !== undefined)
							for (const intent of bounded)
								if (intent !== unreportedIntentId && intent !== toldIntentId)
									noteHorizonRecheck(intent, createdKey);
					}
					/**
					 * Otherwise its hook told of the only record that it may have created or found: for the id that it
					 * told, the calculated one, the one that it answered with before, or any in `bounded`.
					 */
					const knownThrownIntents = new Set<string>();
					if (threwHookless && !mayHaveUnreportedCommit) {
						const mapped =
							expectedIntentId === undefined ? undefined : mappedIntentId.get(expectedIntentId);
						for (const intent of [
							unsent?.intentId,
							told?.intentId,
							expectedIntentId,
							mapped,
							...bounded,
						])
							if (intent !== undefined) knownThrownIntents.add(intent);
					}
					// The store is asked about those before their horizons are forgotten: the record that was found may
					// not have the window yet.
					for (const intent of knownThrownIntents) recheckHeld(intent, undefined);
					if (told !== undefined) {
						recheckHeld(told.intentId, undefined);
						const parsed =
							told.text === undefined ? undefined : parseIntentRecord(told.intentId, told.text);
						// As of when the hook found it: whoever observed an empty store before that must not forget the
						// horizon, while the check below, which is later, still may.
						if (parsed !== undefined)
							noteSameKeyRetained(
								told.intentId,
								parsed.idempotencyKey,
								told.at,
								toldAtOf(parsed, told.at),
							);
						else if (threwHookless) noteUnreportedThrow(told.intentId, undefined);
						// Nothing was found under the other ids, only maybe: the store tells.
						for (const intent of knownThrownIntents)
							if (intent !== told.intentId)
								noteHorizonRecheck(
									intent,
									parsed?.idempotencyKey,
									parsed === undefined ? undefined : told.at,
								);
					} else
						// The hook told of a record that it created. That one counts as admitted, for the id that it told.
						for (const intent of knownThrownIntents)
							if (intent !== unsent?.intentId) noteHorizonRecheck(intent, createdKey);
					endHookless();
					endFoundHold();
					// Something is left to give up only when `begin()` threw.
					giveUp(true);
					release();
					releasePreClaim();
					if (rechecking !== undefined) await rechecking;
					// Whatever is held for an intent is asked about here.
					const askedIntents = new Set([...recheck.values()].map((held) => held.intentId));
					if (recheck.size > 0) await forgetHeldIfEmpty([...recheck]);
					const thrown = !threwHookless
						? new Set(told === undefined ? [] : [told.intentId])
						: mayHaveUnreportedCommit
							? unreportedIntents(expectedIntentId, toldIntentId)
							: knownThrownIntents;
					// Once for all of them. An intent without a horizon has nothing to give, and is not asked about.
					const stillBounded = intentsWithHorizon();
					for (const intent of thrown)
						if (stillBounded.has(intent) && !askedIntents.has(intent))
							await tightenUnreported(intent);
				}
			}, projected.kind);
		},
		retry(scopeInput, resourceInput, intentId, retryOptions = {}) {
			if (!active()) return Promise.resolve(blocked("SCOPE_CHANGED"));
			const stillActive = activeSinceNow();
			// Claimed synchronously, before any await, so two concurrent retries in this runner never
			// both get past this point; the claim is what `unresolved()` reports as in flight.
			if (isInflight(intentId)) return Promise.resolve(blocked("IN_FLIGHT"));
			const claim = claimInflight(intentId);
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				const resource = normalizeResource(resourceInput);
				// Capture before storage work. Report a malformed command only after the
				// usual ownership, retry-window and key checks on the stored intent.
				const supplied = captureRetry(retryOptions);
				// Before the recovery, as in `submit`.
				const startFaultGen = faultGeneration;
				const recovered = await recoverFaults();
				if (!stillActive()) return blocked("SCOPE_CHANGED");
				if (!recovered || faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
				const observed = await owned(scope, resource, intentId);
				// Before the application's store is asked for the command. Another call may have lost its
				// fence since the recovery above, so that is asked again too, here and after each wait below,
				// also when yet another one has recovered it by then.
				if (!stillActive()) return blocked("SCOPE_CHANGED");
				if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
				if (observed === undefined) return blocked("NOT_FOUND");
				const { record, observedBoundary: observedRetry } = observed;
				// A submission created this record after this call claimed the intent, and is sending it.
				if (!claim.sole()) return blocked("IN_FLIGHT", record);
				if (record.status === "abandoned") return blocked("ABANDONED_NEEDS_RESOLUTION", record);
				const window = retryBlock(withAppliedHorizon(record), now(), registry.retryWindow);
				if (window !== undefined) return blocked(window, record);
				if (!IDEMPOTENCY_KEY_PATTERN.test(record.idempotencyKey)) {
					return freeze({
						status: "unavailable",
						code: "IDEMPOTENCY_KEY_INVALID",
						kind: record.kind,
					});
				}
				const projected = await retryCommand(record, scope, supplied);
				// The answer of a runner that became inactive says nothing about the command.
				if (!stillActive()) return blocked("SCOPE_CHANGED", record);
				if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
				if (projected === "COMMAND_MISMATCH") return blocked("COMMAND_MISMATCH", record);
				if (projected === undefined) return blocked("RETRY_COMMAND_UNAVAILABLE", record);
				if (projected.kind === "issueInvitation" && onInvitationIssued === undefined) {
					return freeze({
						status: "unavailable",
						code: "INVITATION_CALLBACK_MISSING",
						kind: record.kind,
					});
				}
				// The resource must still be readable in this scope: a moved or deleted resource's
				// idempotency records are gone, so a retry could apply to whatever holds the key now.
				const readable = await contained(() => client.permissions({ resource }));
				if (!stillActive()) return blocked("SCOPE_CHANGED", record);
				if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
				if (!readable.ok || readable.value.ok !== true)
					return blocked("RESOURCE_UNAVAILABLE", record);
				// Claim atomically, re-checking this runner, the window and the status on the stored record.
				let refusal: MutationBlockReason | undefined;
				let candidate: IntentRecord | undefined;
				/** When the store claimed the record, which may be long after this call asked it to. */
				let claimOrder: number | undefined;
				const id = pendingKey(intentId, record.idempotencyKey);
				const seen: LeftRecord = { askedAt: 0, left: undefined };
				const beforeClaim = ++sequence;
				const claimed = await notingFailure(intentId, record.idempotencyKey, () =>
					registry.transition(intentId, record.idempotencyKey, (current) => {
						// A store may run this again: only its last run counts.
						refusal = undefined;
						candidate = undefined;
						claimOrder = undefined;
						seen.askedAt = ++sequence;
						seen.left = serializeIntentRecord(current);
						if (!stillActive()) {
							refusal = "SCOPE_CHANGED";
							return undefined;
						}
						if (!claim.sole()) {
							refusal = "IN_FLIGHT";
							return undefined;
						}
						if (faultedSince(startFaultGen)) {
							refusal = "STORAGE_FAULT";
							return undefined;
						}
						// A later submission that repeats the key (a custom `newKey`), here or in another tab, is not
						// what was read above. A claim that a peer made of the same attempt is.
						if (!isStillObserved(current, record, observedRetry.sequence)) return undefined;
						if (current.status === "abandoned") {
							refusal = "ABANDONED_NEEDS_RESOLUTION";
							return undefined;
						}
						const at = now();
						const bounded = withAppliedHorizon(current);
						refusal = retryBlock(bounded, at, registry.retryWindow);
						if (refusal !== undefined) return undefined;
						const persisted = withAppliedHorizon(current, observedRetry.sequence);
						candidate = freeze({
							...persisted,
							status: "pending" as const,
							updatedAt: at,
							attempts: persisted.attempts + 1,
						});
						claimOrder = nextOrder();
						seen.left = serializeIntentRecord(candidate);
						return candidate;
					}),
				);
				// A store that reads the record back after its commit may answer with what a peer wrote since.
				const stored = claimed.record;
				noteTransitionRecord(intentId, record.idempotencyKey, stored, seen, beforeClaim);
				if (refusal !== undefined) {
					// The store may report the refusal long after its callback judged it.
					const reason = stillActive() ? (refusal as MutationBlockReason) : "SCOPE_CHANGED";
					return blocked(
						reason,
						reason === "STORAGE_FAULT" ? undefined : sameKey(stored, record.idempotencyKey),
					);
				}
				// Assigned in the callback, which the compiler does not follow.
				const written = candidate as IntentRecord | undefined;
				if (!claimed.changed || written === undefined) {
					if (!stillActive()) return blocked("SCOPE_CHANGED");
					if (faultedSince(startFaultGen)) return blocked("STORAGE_FAULT");
					// A submission here created the record that was found instead, and is sending it.
					if (!claim.sole()) return blocked("IN_FLIGHT", sameKey(stored, record.idempotencyKey));
					return blocked("NOT_FOUND");
				}
				const order = (claimOrder as number | undefined) ?? nextOrder();
				// The store may confirm the claim long after its callback judged the window. Judge it, and
				// whether this runner may still act and has had no fault, again now, with nothing awaited
				// before the send. A peer may also have deleted the claimed record meanwhile, and a submission
				// here have replaced it, with its key or another: the claim then stands for nothing any more,
				// also when that submission was undone since. One admitted before the claim does not matter: the
				// store claimed what was read here all the same.
				const interruption = (): MutationBlockReason | undefined => {
					if (!stillActive()) return "SCOPE_CHANGED";
					if (faultedSince(startFaultGen)) return "STORAGE_FAULT";
					if (!claim.sole()) return "IN_FLIGHT";
					return (intentReplacedAt.get(intentId) ?? 0) > order ||
						admittedIntentSince(intentId, order)
						? "NOT_FOUND"
						: undefined;
				};
				let interrupted = interruption();
				// Nothing is reported of a record that replaced the claim, nor of one that a fault leaves open.
				const reported = (current: IntentRecord | undefined): IntentRecord | undefined =>
					interrupted === "STORAGE_FAULT" || interrupted === "NOT_FOUND" ? undefined : current;
				// What a peer wrote is not this claim: nothing is sent, and there is nothing of ours to undo.
				if (
					stored === undefined ||
					serializeIntentRecord(stored) !== serializeIntentRecord(written)
				) {
					const own = sameKey(stored, written.idempotencyKey);
					if (interrupted !== undefined) return blocked(interrupted, reported(own));
					if (own === undefined) return blocked("NOT_FOUND");
					if (own.status === "abandoned") return blocked("ABANDONED_NEEDS_RESOLUTION", own);
					return blocked(
						retryBlock(withAppliedHorizon(own), now(), registry.retryWindow) ?? "UNRESOLVED_INTENT",
						own,
					);
				}
				// A registry of the application may have stored such a replacement without telling, or have only
				// found the claim: a double click does. What is stored now tells, unless another one ends meanwhile.
				for (
					let since = order;
					interrupted === undefined && hasPossibleHooklessReplaceSince(intentId, since);
				) {
					since = ++sequence;
					const latest = await contained(() => registry.get(intentId));
					if (!latest.ok) noteSameKeyRetained(intentId, written.idempotencyKey, ++sequence, since);
					else if (latest.value !== undefined) {
						const { idempotencyKey } = latest.value;
						noteSameKeyRetained(intentId, idempotencyKey, since, toldAtOf(latest.value, since));
						if (idempotencyKey !== written.idempotencyKey) noteOtherKeySeen(id, ++sequence);
					}
					interrupted = interruption();
					if (interrupted !== undefined) break;
					if (!latest.ok) interrupted = "STORAGE_FAULT";
					else if (
						latest.value === undefined ||
						serializeIntentRecord(latest.value) !== serializeIntentRecord(written)
					)
						return blocked("NOT_FOUND");
				}
				const lateRefusal =
					interrupted ?? retryBlock(withAppliedHorizon(written), now(), registry.retryWindow);
				if (lateRefusal !== undefined) {
					const undone = await undoUnsent(
						written,
						"claim",
						order,
						true,
						undefined,
						undefined,
						undefined,
						observedRetry.saveMark,
					);
					return blocked(lateRefusal, reported(sameKey(undone, written.idempotencyKey)));
				}
				return send(scope, written, projected, "retry", order, observedRetry.saveMark);
			}).finally(() => {
				claim.release();
			});
		},
		reconcile(scopeInput, resourceInput, intentId) {
			if (!active()) return Promise.resolve(blocked("SCOPE_CHANGED"));
			// Claimed synchronously, before any await, like `retry()`: while the resolver is awaited
			// no send, retry or second reconcile of this intent starts in this runner. Peers in other
			// tabs are caught at settlement, which compares the stored record with the observed one.
			const claim = isInflight(intentId) ? undefined : claimInflight(intentId);
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				await recoverFaults();
				// An intent faulted in this runner has no verified durable record; the application's
				// authoritative resolver is still how it gets resolved.
				const observed = await ownedOrFaulted(scope, normalizeResource(resourceInput), intentId);
				if (observed === undefined) return blocked("NOT_FOUND");
				const { record, durable, mayDeleteStore, observedBoundary, observedAt } = observed;
				if (resolveOutcome === undefined) return blocked("RESOLVER_MISSING", record);
				// Also when a submission created this record after this call claimed the intent.
				if (claim === undefined || !claim.sole()) return blocked("IN_FLIGHT", record);
				// Before the resolver is awaited: see `settleResolved`.
				const pageCommand = commandForRecord(record, durable);
				const answer = await contained(() =>
					resolveOutcome(
						freeze({
							intentId,
							idempotencyKey: record.idempotencyKey,
							kind: record.kind,
							createdAt: record.createdAt,
							sentAt: record.sentAt,
						}),
					),
				);
				const resolution = answer.ok ? answer.value : "unknown";
				if (resolution !== "applied" && resolution !== "not_applied") {
					return freeze({ status: "unknown", kind: record.kind, intentId, code: "UNRESOLVED" });
				}
				const settlement = await settleResolved(
					record,
					durable,
					mayDeleteStore,
					observedBoundary,
					observedAt,
					resolution === "applied",
					pageCommand,
				);
				const resource = normalizeResource(resourceInput);
				changed(scope, resource);
				if (settlement.kind === "stale") {
					// A peer changed the intent while the resolver ran: the answer may be about an
					// earlier attempt. Nothing was cleared, and at most its retry window got shorter; the intent stays unresolved for this runner
					// and every other, and can be reconciled again.
					return freeze({
						status: "unknown",
						kind: record.kind,
						intentId,
						code: "RESOLUTION_STALE",
					});
				}
				if (settlement.kind === "unconfirmed" && resolution === "not_applied") {
					// "Not applied" frees the command for a new key, so it is reported only once the
					// delete is confirmed. The record may still block; reconcile again.
					return freeze({ status: "unknown", kind: record.kind, intentId, code: "UNRESOLVED" });
				}
				// An unconfirmed settlement of an applied intent still reports the server's outcome.
				const cleared = settlement.kind === "settled" && settlement.cleared;
				if (resolution === "not_applied") {
					return freeze({
						status: "not_applied",
						kind: record.kind,
						intentId,
						code: "RESOLVED_NOT_APPLIED",
					});
				}
				return freeze({
					status: "applied",
					kind: record.kind,
					intentId,
					code: "RESOLVED_APPLIED",
					...(record.kind === "issueInvitation"
						? { invitation: freeze({ delivery: "token_lost" as const }) }
						: {}),
					...(cleared ? {} : { recordRetained: true as const }),
				});
			}).finally(() => {
				claim?.release();
			});
		},
		abandon(scopeInput, resourceInput, intentId) {
			if (!active()) return Promise.resolve(blocked("SCOPE_CHANGED"));
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				// As in `reconcile`: a submission that was never sent may still have to give way to the sent
				// attempt it stands for, which is then what is abandoned.
				await recoverFaults();
				const resource = normalizeResource(resourceInput);
				let observed: ObservedRecord | undefined;
				let readFailed = false;
				let readError: unknown;
				const read = async (): Promise<void> => {
					observed = undefined;
					readFailed = false;
					try {
						observed = await owned(scope, resource, intentId);
					} catch (error) {
						readFailed = true;
						readError = error;
					}
				};
				const beforeHeld = faulted.get(intentId);
				await read();
				// As in `ownedOrFaulted`: a recovery that ended the fault meanwhile also changed what is stored.
				if (
					beforeHeld !== undefined &&
					faulted.get(intentId) !== beforeHeld &&
					(readFailed ||
						observed === undefined ||
						isUnchangedPairedUndo(beforeHeld, observed.record))
				)
					await read();
				const record = observed?.record;
				// The recovery did not finish: what is stored may be a submission that was never sent, or stand
				// for another attempt that was. Abandoning it would keep it for good, and hide that one. When
				// nothing could be read, the intent is still unresolved here. Only its own scope hears of it.
				const held = faulted.get(intentId);
				if (
					held !== undefined &&
					(readFailed ||
						record === undefined ||
						held.undo === "begin" ||
						held.record.idempotencyKey !== record.idempotencyKey) &&
					faultedRecord(held).resourceDigest === (await resourceDigestFor(scope, resource))
				) {
					return blocked("STORAGE_FAULT");
				}
				if (readFailed) throw readError;
				if (observed === undefined || record === undefined) return blocked("NOT_FOUND");
				const observedAbandon = observed.observedBoundary.sequence;
				if (isInflight(intentId)) return blocked("IN_FLIGHT", record);
				const beforeTransition = ++sequence;
				let blockedByInflight = false;
				/** When the store abandoned the record, which may be after a retry claimed it and faulted. */
				let abandonedAt = observedAbandon;
				const id = pendingKey(intentId, record.idempotencyKey);
				const seen: LeftRecord = { askedAt: 0, left: undefined };
				const result = await notingFailure(intentId, record.idempotencyKey, () =>
					registry.transition(intentId, record.idempotencyKey, (current) => {
						// A store may run this again: only its last run counts.
						blockedByInflight = false;
						abandonedAt = observedAbandon;
						seen.askedAt = ++sequence;
						seen.left = serializeIntentRecord(current);
						// As in `retry`: a later submission that repeats the key is not what was read.
						if (!isStillObserved(current, record, observedAbandon)) return undefined;
						// Claimed since the check above, or created by a submission that is not announced yet.
						if (isInflight(intentId)) {
							blockedByInflight = true;
							return undefined;
						}
						abandonedAt = ++sequence;
						const next = freeze({
							...current,
							status: "abandoned" as const,
							updatedAt: stamp(current),
						});
						seen.left = serializeIntentRecord(next);
						return next;
					}),
				);
				noteTransitionRecord(
					intentId,
					record.idempotencyKey,
					result.record,
					seen,
					beforeTransition,
				);
				if (blockedByInflight)
					return blocked("IN_FLIGHT", sameKey(result.record, record.idempotencyKey));
				// The identical command under a new key has the same intent id. A replacement written since
				// the read above is another intent: it is left alone, and nothing about it is reported.
				if (
					!result.changed ||
					result.record?.idempotencyKey !== record.idempotencyKey ||
					result.record.status !== "abandoned"
				) {
					return blocked("NOT_FOUND");
				}
				// Only faults of what was abandoned: its answer may come after a later attempt has faulted.
				const abandoned = { record: result.record, order: abandonedAt };
				clearFaultForKey(intentId, record.idempotencyKey, abandoned);
				// The command is no longer needed in this page; an application store keeps its copy so a
				// resolver or a later explicit retry decision is still possible. Another key admitted here,
				// or seen by a submission that started, since `beforeTransition` may belong to a
				// replacement, so the command stays held for it. The abandoned key itself is dropped, unless
				// a release here read it as abandoned since `beforeTransition`: a submission that started
				// after that read and saw the key unresolved saw it restored, so it stays held. That is also
				// so when this abandonment itself committed only after the restore: the answer does not tell.
				const releaseBoundary = releasedAt.get(id);
				const keepOwnSince =
					releaseBoundary !== undefined && releaseBoundary > beforeTransition
						? releaseBoundary
						: undefined;
				markIntentSuperseded(intentId, beforeTransition);
				retireKey(
					intentId,
					record.idempotencyKey,
					beforeTransition,
					keepOwnSince,
					observedAbandon,
					abandonedAt,
				);
				return freeze({ status: "abandoned", kind: record.kind, intentId });
			});
		},
		release(scopeInput, resourceInput, intentId) {
			if (!active()) return Promise.resolve(blocked("SCOPE_CHANGED"));
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				const observed = await owned(scope, normalizeResource(resourceInput), intentId);
				if (observed === undefined) return blocked("NOT_FOUND");
				// From before the acknowledgment, which may take long enough for the key to be restored, or for a
				// later submission to repeat it (a custom `newKey`). The acknowledgment is about this attempt alone.
				const { record, observedBoundary: observedAbandoned, afterReadAt } = observed;
				if (record.status !== "abandoned" || acknowledgeDuplicateRisk === undefined) {
					return blocked("ACKNOWLEDGEMENT_REQUIRED", record);
				}
				const acknowledged = await contained(() =>
					acknowledgeDuplicateRisk(
						freeze({
							intentId,
							kind: record.kind,
							createdAt: record.createdAt,
							sentAt: record.sentAt,
						}),
					),
				);
				if (!acknowledged.ok || acknowledged.value !== true) {
					return blocked("ACKNOWLEDGEMENT_REQUIRED", record);
				}
				const beforeTransition = boundary();
				// Before the store is asked, so an older `abandon` answered during the release sees it.
				const id = pendingKey(intentId, record.idempotencyKey);
				mark(releasedAt, id, afterReadAt);
				/** When the store deleted the record, which may be long before it says so. */
				let releaseCommittedAt = observedAbandoned.sequence;
				const pending = beginRelease(id);
				const seen: LeftRecord = { askedAt: 0, left: undefined };
				/** The horizons that were only kept here while the release was open count for what is stored. */
				const bindHorizons = async (): Promise<void> => {
					if (!pending.deletedOnce() || !appliedHorizons.has(id)) return;
					const { idempotencyKey } = record;
					const seen: LeftRecord = { askedAt: 0, left: undefined };
					const beforeBind = ++sequence;
					const bound = await contained(() =>
						registry.transition(intentId, record.idempotencyKey, (current) => {
							// As of now: another release may have deleted the record while this waited for the store.
							seen.askedAt = ++sequence;
							const bounded = boundedUnknown(current, withAppliedHorizon(current, seen.askedAt));
							seen.left = serializeIntentRecord(bounded ?? current);
							return bounded;
						}),
					);
					if (!bound.ok) noteSameKeyRetained(intentId, idempotencyKey, ++sequence, beforeBind);
					else noteTransitionRecord(intentId, idempotencyKey, bound.value.record, seen, beforeBind);
				};
				let result: Awaited<ReturnType<IntentRegistry["transition"]>>;
				try {
					result = await registry.transition(intentId, record.idempotencyKey, (current) => {
						// A store may run this again: only its last run counts.
						releaseCommittedAt = observedAbandoned.sequence;
						// A rerun that finds nothing or another key does not get here, so this tells of the last run
						// that saw the key. When the store then throws, the horizon stays: that fails closed.
						pending.deletedAt(0);
						seen.askedAt = ++sequence;
						seen.left = serializeIntentRecord(current);
						const { idempotencyKey } = record;
						const { sequence: since } = observedAbandoned;
						if (
							current.status !== "abandoned" ||
							admittedSince(intentId, idempotencyKey, since) ||
							hasPendingHooklessBegin(intentId) ||
							// A registry may have replaced the record without telling, and a peer have abandoned that one.
							hasUnreportedThrowSince(intentId, idempotencyKey, since) ||
							(hasUnreportedNonAdmittedSince(intentId, idempotencyKey, since)
								? seen.left !== serializeIntentRecord(record)
								: !sameAttempt(current, record))
						)
							return undefined;
						seen.left = undefined;
						releaseCommittedAt = ++sequence;
						pending.deletedAt(releaseCommittedAt, {
							record: current,
							order: observedAbandoned.sequence,
							earliestOrder: observedAbandoned.sequence,
						});
						return null;
					});
				} catch (error) {
					// The delete may have landed.
					noteRemoval(intentId, record.idempotencyKey);
					const { sequence: startedAt } = beforeTransition;
					noteSameKeyRetained(intentId, record.idempotencyKey, ++sequence, startedAt);
					// Nothing says that the attempt was released, so it still bounds whatever has its key, unless
					// another release of it was confirmed meanwhile.
					const deleted = pending.deletedHorizon();
					if (deleted !== undefined && (releasedKeys.get(id) ?? 0) <= deleted.order) {
						mark(failedReleaseKeys, id, releaseCommittedAt);
						keepAppliedHorizon(deleted.record, deleted.order);
					}
					pending.end();
					await bindHorizons();
					throw error;
				}
				// Nothing is awaited until the release is recorded below.
				pending.end();
				if (mayHaveRemoved(result)) noteRemoval(intentId, record.idempotencyKey);
				// A released attempt may still run, and must not forget what bounds that record once it has ended.
				noteTransitionRecord(
					intentId,
					record.idempotencyKey,
					result.record,
					seen,
					beforeTransition.sequence,
				);
				if (!result.changed) {
					if (result.record === undefined) {
						// A peer deleted the record first. Nothing was released here, so the application's
						// stored copy stays, but what this page saw before the transition is out of date.
						// Not for a submission here that was admitted during the acknowledgment, with this key or another
						// one: a preservation of it that started before the store was asked still needs the command.
						const { sequence: since } = observedAbandoned;
						const { sequence: before } = beforeTransition;
						const supersededAt = admittedIntentSince(intentId, since) ? since : before;
						const retiredAt = admittedSince(intentId, record.idempotencyKey, since)
							? since
							: before;
						markIntentSuperseded(intentId, supersededAt);
						retireKey(intentId, record.idempotencyKey, supersededAt, retiredAt, since, before);
						promoteShadowed(intentId, record.idempotencyKey);
					}
					await bindHorizons();
					return blocked("ACKNOWLEDGEMENT_REQUIRED", sameKey(result.record, record.idempotencyKey));
				}
				// Only an abandoned record is deleted here, and a submission never holds a key it saw
				// abandoned. One that started since `beforeTransition` and holds this key therefore saw it
				// restored after the delete, by another tab whose request timed out: it stays held, also
				// when the store reports that restored record instead of nothing.
				let clearedSince = result.record === undefined ? beforeTransition : undefined;
				/** Up to where whoever saw the key is out of date. Later once the store was asked again. */
				let keepOwnSince = beforeTransition.sequence;
				// A submission made after the release is a new one, with a retry window of its own, or that of
				// another one made since, which was applied before the store confirmed the release.
				mark(releasedKeys, id, releaseCommittedAt);
				clearAdmittedUpTo(id, releaseCommittedAt);
				dropReleasedHorizons(id, releaseCommittedAt);
				if ((failedReleaseKeys.get(id) ?? 0) <= releaseCommittedAt) failedReleaseKeys.delete(id);
				// Up to where the store deleted it: a retry here may have claimed the attempt again during the
				// acknowledgment, after a peer restored it. A submission here that repeated the key by then stops
				// the release, and one that did so since is later.
				markSettled(intentId, record.idempotencyKey, releaseCommittedAt);
				if (result.record === undefined) {
					// A sent attempt that relied on the released record is then faulted on its own.
					const upTo = { record, order: releaseCommittedAt };
					clearFaultForKey(intentId, record.idempotencyKey, upTo);
				} else if (result.record.idempotencyKey !== record.idempotencyKey) {
					// The released record is gone all the same.
					promoteShadowed(intentId, record.idempotencyKey);
				}
				const released = freeze({ status: "released" as const, kind: record.kind, intentId });
				// A record that can still be retried needs the command, but not one that a peer abandoned again.
				let observedEmpty: EmptySince | undefined =
					result.record === undefined || survives(result.record, record.idempotencyKey)
						? { emptyAt: 0, observedEmptyAt: releaseCommittedAt }
						: undefined;
				/** Whether the last answer may be older than what was found while the store was read. */
				let forceRecheck = false;
				/**
				 * Whether the key was found or restored since the read that found another key, or an abandoned record.
				 * As of now, because the caller hears of that answer only some steps after the store gave it. That
				 * another read found the same abandoned record changes nothing, and does not count.
				 */
				const staleNonEmpty = (
					found: "other_key" | "same_key",
					{ readAt }: Pick<StoredNow, "readAt">,
				): boolean =>
					found === "other_key"
						? foundSince(id, readAt)
						: (sameKeyHeardAt.get(id) ?? 0) > readAt ||
							(sameKeyFailedReadAt.get(id) ?? 0) > readAt ||
							(restoredKeys.get(id) ?? 0) > readAt;
				/**
				 * Whether a submission here repeated the key since the release read its record. `keepOwnSince` then
				 * stays: a preservation of that one may have started before the store was asked again.
				 */
				const repeated = (): boolean =>
					admittedSince(intentId, record.idempotencyKey, observedAbandoned.sequence);
				for (;;) {
					// The store told only late that nothing is stored, and a record was found since: it is asked again.
					while (
						clearedSince !== undefined &&
						observedEmpty !== undefined &&
						(forceRecheck || retainedSince(id, observedEmpty.observedEmptyAt))
					) {
						forceRecheck = false;
						const recheck = await recheckGone(intentId, record.idempotencyKey);
						const { found, at, readAt } = recheck;
						if (recheck.gone) {
							observedEmpty = { emptyAt: at, observedEmptyAt: at };
							// A submission that saw the record which was found saw what is gone by now.
							if (!repeated()) keepOwnSince = at;
							continue;
						}
						dropDisprovedRefusal(id, at);
						// A retry may need everything as it is, also when the store gave no answer, or a submission here
						// was admitted with the key meanwhile.
						if (found !== "other_key" && found !== "same_key") return released;
						if (found === "same_key" && recheck.record?.status !== "abandoned") return released;
						if (admittedSince(intentId, record.idempotencyKey, readAt)) return released;
						if (staleNonEmpty(found, recheck)) {
							forceRecheck = true;
							continue;
						}
						if (found === "other_key") promoteShadowed(intentId, record.idempotencyKey);
						// As when the store had answered with that record: only the page forgets the command of this key,
						// also for a submission that saw it before the store was asked.
						if (!repeated()) keepOwnSince = readAt;
						clearedSince = undefined;
						observedEmpty = undefined;
					}
					const forgotten = await forgetCommand(
						intentId,
						record.idempotencyKey,
						clearedSince !== undefined,
						clearedSince,
						keepOwnSince,
						observedAbandoned,
						false,
						observedEmpty,
					);
					// Another key was found, and the store was asked about that. It may hold this key, abandoned again.
					if (forgotten.kind !== "same_key" || forgotten.record?.status !== "abandoned")
						return released;
					const { readAt } = forgotten;
					if (admittedSince(intentId, record.idempotencyKey, readAt)) return released;
					if (staleNonEmpty("same_key", forgotten)) {
						forceRecheck = true;
						continue;
					}
					// Then only the page forgets the command, as above, and the store is not asked any more.
					if (!repeated()) keepOwnSince = Math.max(keepOwnSince, readAt);
					clearedSince = undefined;
					observedEmpty = undefined;
				}
			});
		},
		async unresolved(scopeInput, resourceInput) {
			const scope = normalizeScope(scopeInput);
			const resource = normalizeResource(resourceInput);
			const beforeFaults = faulted.size === 0 ? undefined : new Map(faulted);
			const list = async (): Promise<readonly IntentRecord[]> => {
				const beforeList = ++sequence;
				const listed = await registry.list(scope, resource);
				// As in `owned`: at once, and as of before the list was read.
				for (const record of listed)
					noteSameKeyRetained(
						record.intentId,
						record.idempotencyKey,
						beforeList,
						toldAtOf(record, beforeList),
					);
				return listed;
			};
			let records = await list();
			// A recovery that ended a fault while this list was read also changed what is stored.
			if (
				beforeFaults !== undefined &&
				[...beforeFaults].some(([id, entry]) => faulted.get(id) !== entry)
			)
				records = await list();
			const durableRecords =
				faulted.size === 0
					? records
					: records.filter(
							(record) => !isUnchangedPairedUndo(faulted.get(record.intentId), record),
						);
			// Before the digest is awaited: a recovery may end a fault meanwhile, whose record is left out above.
			const faultedRecords = [...faulted.values()].map(faultedRecord);
			const at = now();
			// Almost always empty; the digest and the comparison are only for a runner that saw a fault.
			let local: readonly UnresolvedIntent[] = [];
			if (faultedRecords.length > 0) {
				const digest = await resourceDigestFor(scope, resource);
				const listed = new Set(durableRecords.map((record) => record.intentId));
				local = faultedRecords
					.filter((record) => record.resourceDigest === digest && !listed.has(record.intentId))
					.map((record) =>
						freeze({
							intentId: record.intentId,
							kind: record.kind,
							status: "unknown" as const,
							createdAt: record.createdAt,
							sentAt: record.sentAt,
							attempts: record.attempts,
							inFlight: isInflight(record.intentId),
							storageFault: true as const,
						}),
					);
			}
			return Object.freeze([
				...local,
				...durableRecords.map((record) => {
					const inFlight = isInflight(record.intentId);
					const retryBlocked = inFlight
						? ("IN_FLIGHT" as const)
						: record.status === "abandoned"
							? ("ABANDONED_NEEDS_RESOLUTION" as const)
							: retryBlock(withAppliedHorizon(record), at, registry.retryWindow);
					return freeze({
						intentId: record.intentId,
						kind: record.kind,
						status: record.status,
						createdAt: record.createdAt,
						sentAt: record.sentAt,
						attempts: record.attempts,
						inFlight,
						...(retryBlocked === undefined ? {} : { retryBlocked }),
					});
				}),
			]);
		},
	};
	return freeze(runner);
}
