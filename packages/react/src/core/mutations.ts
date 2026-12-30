import type { WireMutationResult } from "@rolebook/client";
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
	type PreservedFence,
	type RetryBlockReason,
	retryBlock,
	serializeIntentRecord,
} from "./intents.js";
import {
	commandFromProjection,
	intentIdentity,
	parseProjection,
	projectCommand,
	type ProjectedCommand,
	resourceDigestFor,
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
	/** Release needs `acknowledgeDuplicateRisk`, it must answer `true`, and the intent must be abandoned. */
	| "ACKNOWLEDGEMENT_REQUIRED";

/**
 * Every result of a kit mutation call. Only `applied`, `not_applied`, `unknown` and
 * `storage_fault` follow an `execute` request that was sent; every other status sent nothing.
 * `storage_fault` may have applied, like `unknown`; it differs from `unknown` in having no verified
 * durable unresolved fence (see its member comment).
 *
 * - `applied`: `APPLIED` now, `ALREADY_APPLIED` (the server replayed this key), or
 *   `RESOLVED_APPLIED` (the application's resolver). `recordRetained` means the server decided but
 *   the local record could not be cleared, so the same command stays blocked until reconciled.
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
			 * The first attempt was refused, but the stored record shows another attempt with the same
			 * key (a retry from another tab or runner), which may have applied. The intent stays unknown.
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
 * How many retired idempotency keys, released keys and superseded intents one runner remembers, each
 * counted separately. The oldest is dropped beyond this.
 */
const MAX_RETIRED_KEYS = 4096;

/**
 * Sends management commands through `client.execute()` behind a durable, atomically admitted
 * idempotency intent. See DESIGN.md for the state machine.
 */
export function createSharingMutationRunner(
	options: SharingMutationRunnerOptions,
): SharingMutationRunner {
	const {
		client,
		registry,
		onInvitationIssued,
		resolveOutcome,
		retryCommands,
		acknowledgeDuplicateRisk,
	} = options;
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
	/** `updatedAt` for a transition: never earlier than stored, and the stored value on a bad clock. */
	const stamp = (current: IntentRecord): number => {
		const at = now();
		return Number.isFinite(at) ? Math.max(at, current.updatedAt) : current.updatedAt;
	};
	/** Intents this runner is sending now. */
	const inflight = new Set<string>();
	/**
	 * Orders what this runner holds, retires and supersedes. Incremented for every key added to
	 * `commands`, for every key retired without a boundary (`retireKey`), just before every store call
	 * whose answer may add, retire or supersede one, and when `release` has read its key as abandoned,
	 * so no two of these share a value. A value taken just before a store call tells what happened here
	 * before that call from what happened while it ran.
	 */
	let sequence = 0;
	/** When a key of `commands` was seen, added and admitted, as `sequence` values. */
	interface HeldKey {
		readonly startedAt: number;
		readonly addedAt: number;
		readonly admittedAt?: number;
	}
	/**
	 * Projected commands of unresolved intents admitted or resubmitted in this page, by intent id,
	 * each with the keys it is held for. `startedAt` is the `sequence` at which the latest submission
	 * that saw the key started, and `addedAt` the one at which the key was last added. `admittedAt` is
	 * the `addedAt` of the submission here that admitted the key; it is absent when the key was only
	 * seen in an existing record. A key is removed when this runner abandons, releases or settles its
	 * intent, or when a later store answer shows that it is no longer stored. The command goes with its
	 * last key. Never persisted.
	 */
	const commands = new Map<
		string,
		{
			readonly keys: Map<string, HeldKey>;
			readonly command: ProjectedCommand;
		}
	>();
	/**
	 * The last `MAX_RETIRED_KEYS` keys retired here, settled or superseded, oldest first, each with the
	 * `sequence` it was retired as of. While a key is remembered here, a submission that started before
	 * that cannot add it to `commands` again. A submission that started later can: the store may have
	 * restored the key as unresolved. A key dropped by the limit is no longer suppressed.
	 */
	const retiredKeys = new Map<string, number>();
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
		if (marks.size > MAX_RETIRED_KEYS) {
			const oldest = marks.keys().next().value;
			if (oldest !== undefined) marks.delete(oldest);
		}
	}

	function markRetired(idempotencyKey: string, at: number): void {
		mark(retiredKeys, idempotencyKey, at);
	}

	function markIntentSuperseded(intentId: string, at: number): void {
		mark(intentSupersededAt, intentId, at);
	}

	/**
	 * Hold `command` for `idempotencyKey`, the key the store reported to a submission. `startedAt` is
	 * the `sequence` taken just before that submission asked the store. Does nothing when the key was
	 * retired, or the intent's earlier records superseded, as of a later point: the answer may then be
	 * out of date. A key this very submission `admitted` is new, so an earlier record being superseded
	 * meanwhile does not matter. Seeing an existing record again never changes when its key was
	 * admitted. Other keys last added before `startedAt` are superseded and retired; keys added while
	 * the store was answering stay.
	 */
	function rememberCommand(
		intentId: string,
		idempotencyKey: string,
		command: ProjectedCommand,
		startedAt: number,
		admitted: boolean,
	): void {
		if ((retiredKeys.get(idempotencyKey) ?? startedAt) > startedAt) return;
		if (!admitted && (intentSupersededAt.get(intentId) ?? startedAt) > startedAt) return;
		const addedAt = ++sequence;
		const existing = commands.get(intentId);
		const previous = existing?.keys.get(idempotencyKey);
		const admittedAt = admitted ? addedAt : previous?.admittedAt;
		const entry: HeldKey = {
			startedAt: Math.max(previous?.startedAt ?? startedAt, startedAt),
			addedAt,
			...(admittedAt === undefined ? {} : { admittedAt }),
		};
		if (existing === undefined) {
			commands.set(intentId, { keys: new Map([[idempotencyKey, entry]]), command });
			return;
		}
		retireSuperseded(existing.keys, idempotencyKey, startedAt, false);
		existing.keys.set(idempotencyKey, entry);
	}

	/**
	 * Drop every key other than `idempotencyKey` last added before `before`, the `sequence` taken just
	 * before the store call that showed it is no longer stored. When `clearing`, also drop a key added
	 * since then by a submission that started before `before` and only saw an existing record: that
	 * answer may be out of date. A key admitted here since `before` is new and stays. Dropped keys are
	 * retired as of `before`, not now, so a submission that started after it can still add a key that
	 * was restored while the store was answering.
	 */
	function retireSuperseded(
		keys: Map<string, HeldKey>,
		idempotencyKey: string,
		before: number,
		clearing: boolean,
	): void {
		for (const [otherKey, entry] of keys) {
			if (otherKey === idempotencyKey) continue;
			const staleDuringClear =
				clearing && entry.startedAt < before && (entry.admittedAt ?? 0) <= before;
			if (entry.addedAt > before && !staleDuringClear) continue;
			keys.delete(otherKey);
			markRetired(otherKey, before);
		}
	}

	/**
	 * Stop holding the intent's command for `idempotencyKey`. Submissions that started before now
	 * cannot add the key again while it is one of the last `MAX_RETIRED_KEYS` retired; later ones can.
	 * `supersededBefore` is the `sequence` taken just before a transition that confirmed this key was
	 * the stored one, or confirmed nothing is stored: every other key is then retired as of that point,
	 * unless it was admitted here, or seen by a submission that started, since then. With
	 * `keepOwnSince`, the key itself is retired as of that point instead of now, and stays held when a
	 * submission that started since then saw it. True when the command is held for no key.
	 */
	function retireKey(
		intentId: string,
		idempotencyKey: string,
		supersededBefore?: number,
		keepOwnSince?: number,
	): boolean {
		markRetired(idempotencyKey, keepOwnSince ?? ++sequence);
		const held = commands.get(intentId);
		if (held !== undefined) {
			const own = held.keys.get(idempotencyKey);
			if (own !== undefined && (keepOwnSince === undefined || own.startedAt < keepOwnSince)) {
				held.keys.delete(idempotencyKey);
			}
			if (supersededBefore !== undefined) {
				retireSuperseded(held.keys, idempotencyKey, supersededBefore, true);
			}
			if (held.keys.size === 0) commands.delete(intentId);
		}
		return !commands.has(intentId);
	}

	/**
	 * Retire `idempotencyKey` (see `retireKey` for `keepOwnSince`). `clearedSince` is the `sequence`
	 * taken just before the caller's transition, given only when that transition confirmed nothing is
	 * stored, whether it deleted the record or found it already gone: the intent is marked superseded
	 * as of that point, and its other keys are retired as `retireKey` describes for `supersededBefore`.
	 * The application's stored copy is per intent, not per key. It is kept when this page still holds
	 * the command for a key, or when `deleteRetryStore` is false because the caller's own committed
	 * transition reported another record in storage. A record a peer writes after that transition is
	 * not seen, and neither is one in storage that could not be read.
	 */
	async function forgetCommand(
		intentId: string,
		idempotencyKey: string,
		deleteRetryStore = true,
		clearedSince?: number,
		keepOwnSince?: number,
	): Promise<void> {
		if (clearedSince !== undefined) markIntentSuperseded(intentId, clearedSince);
		const empty = retireKey(intentId, idempotencyKey, clearedSince, keepOwnSince);
		if (deleteRetryStore && empty && retryCommands !== undefined) {
			await contained(() => retryCommands.delete(intentId));
		}
	}

	async function settle(record: IntentRecord): Promise<boolean> {
		try {
			const beforeTransition = ++sequence;
			const result = await registry.transition(record.intentId, record.idempotencyKey, () => null);
			// Also when a peer deleted the record first: nothing is stored either way.
			const clearedSince = result.record === undefined ? beforeTransition : undefined;
			await forgetCommand(
				record.intentId,
				record.idempotencyKey,
				result.record === undefined,
				clearedSince,
			);
			return result.record === undefined;
		} catch {
			return false;
		}
	}

	/**
	 * Whether `current` is still the attempt a faulted intent's outcome was resolved about: the same
	 * key (checked by `transition`), the same admission and first send, and no attempt added since.
	 * A restoration of the faulted record (`unknown`, a later `updatedAt`) is the same attempt.
	 */
	function sameAttempt(current: IntentRecord, observed: IntentRecord): boolean {
		return (
			current.resourceDigest === observed.resourceDigest &&
			current.kind === observed.kind &&
			current.createdAt === observed.createdAt &&
			current.sentAt === observed.sentAt &&
			current.attempts === observed.attempts
		);
	}

	type Settlement =
		/** Nothing is stored for the key now (`cleared`), or another key is the fence (not cleared). */
		| { readonly kind: "settled"; readonly cleared: boolean }
		/** A peer changed the record while the resolver ran. Nothing was deleted or forgotten. */
		| { readonly kind: "stale" }
		/** The store threw: the delete may or may not have landed. Nothing was forgotten. */
		| { readonly kind: "unconfirmed" };

	/**
	 * Settle an intent the resolver answered about, only while storage still holds the record that
	 * answer was about. A `durable` observation (the record read before the resolver was awaited)
	 * must still be stored byte for byte: another attempt, a status change, a release or another
	 * runner's settlement all make the answer stale. A faulted observation (this runner's record,
	 * storage holding none it could read) settles when storage still holds nothing, the same attempt
	 * restored, or another key's fence, and when storage cannot be reached at all: the authoritative
	 * answer is how a runner-local fault ends (DESIGN.md, "Storage faults").
	 */
	async function settleResolved(observed: IntentRecord, durable: boolean): Promise<Settlement> {
		let result: Awaited<ReturnType<IntentRegistry["transition"]>>;
		const beforeTransition = ++sequence;
		try {
			result = await registry.transition(observed.intentId, observed.idempotencyKey, (current) => {
				const same = durable
					? serializeIntentRecord(current) === serializeIntentRecord(observed)
					: sameAttempt(current, observed);
				return same ? null : undefined;
			});
		} catch {
			if (durable) return freeze({ kind: "unconfirmed" as const });
			faulted.delete(observed.intentId);
			await forgetCommand(observed.intentId, observed.idempotencyKey);
			return freeze({ kind: "settled" as const, cleared: false });
		}
		const stored = result.record;
		const deleted = result.changed && stored === undefined;
		// For a faulted intent, nothing stored is what was observed; another key is its fence.
		const faultedSettles =
			!durable &&
			!result.changed &&
			(stored === undefined || stored.idempotencyKey !== observed.idempotencyKey);
		if (!deleted && !faultedSettles) return freeze({ kind: "stale" as const });
		faulted.delete(observed.intentId);
		const clearedSince = stored === undefined ? beforeTransition : undefined;
		await forgetCommand(
			observed.intentId,
			observed.idempotencyKey,
			stored === undefined,
			clearedSince,
		);
		return freeze({ kind: "settled" as const, cleared: stored === undefined });
	}

	/**
	 * Intents whose unresolved fence could not be verified in durable storage after an ambiguous
	 * store result (a write whose acknowledgement failed, then a preservation that failed too). This
	 * is a runner-local safety fence only: it blocks this runner, it cannot protect another tab or a
	 * reloaded page, which see whatever the store kept. See DESIGN.md, "Storage faults".
	 */
	const faulted = new Map<string, { readonly record: IntentRecord }>();

	type Preservation =
		| { readonly verified: true; readonly fence: PreservedFence }
		| {
				readonly verified: false;
		  };

	/**
	 * The one way an attempt that did not settle conclusively leaves the intent: atomically make sure
	 * an unresolved fence exists (same key kept as `unknown`, or `abandoned` kept; absence restored
	 * as the original key `unknown`; another key left untouched as the fence). A store that cannot
	 * do or confirm this marks the intent faulted in this runner.
	 */
	async function preserveUnresolved(record: IntentRecord): Promise<Preservation> {
		const at = now();
		try {
			const fence = await registry.preserve(record, Number.isFinite(at) ? at : record.updatedAt);
			faulted.delete(record.intentId);
			return freeze({ verified: true as const, fence });
		} catch {
			faulted.set(record.intentId, freeze({ record }));
			return freeze({ verified: false as const });
		}
	}

	/** Try to establish the fence of every faulted intent again. True when none is left faulted. */
	async function recoverFaults(): Promise<boolean> {
		// A snapshot: `preserveUnresolved` removes recovered entries while this loop runs.
		for (const { record } of Array.from(faulted.values())) await preserveUnresolved(record);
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
		code: string,
		extra: { readonly retryRefusedCode?: string; readonly settlementFailed?: true } = {},
	): Promise<SharingMutationOutcome> {
		const kept = await preserveUnresolved(record);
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
	 * untouched original (`attempts === 1`, same key) and the store confirmed it. Every other ending
	 * (another attempt recorded, the record already gone, another key, or any thrown transition,
	 * which may have applied before failing) goes through `preserveUnresolved`.
	 */
	async function initialRefusal(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		code: string,
	): Promise<SharingMutationOutcome> {
		let deleted = false;
		let ambiguous = false;
		let result: Awaited<ReturnType<IntentRegistry["transition"]>> | undefined;
		const beforeTransition = ++sequence;
		try {
			result = await registry.transition(record.intentId, record.idempotencyKey, (current) => {
				if (current.attempts !== 1) return undefined;
				deleted = true;
				return null;
			});
		} catch {
			// The delete may have been applied before the store failed to confirm it.
			ambiguous = true;
		}
		if (!ambiguous && deleted && result?.changed === true && result.record === undefined) {
			await forgetCommand(record.intentId, record.idempotencyKey, true, beforeTransition);
			faulted.delete(record.intentId);
			changed(scope, projected.resource);
			return freeze({ status: "not_applied", kind: record.kind, intentId: record.intentId, code });
		}
		if (ambiguous) {
			return unknownEnding(scope, record, projected, code, { settlementFailed: true });
		}
		const outcome = await unknownEnding(scope, record, projected, code);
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
		result: Extract<WireMutationResult, { ok: true }>,
	): Promise<SharingMutationOutcome> {
		// Settle before the callback: whatever the callback does, the applied result stands.
		faulted.delete(record.intentId);
		const cleared = await settle(record);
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
			...(cleared ? {} : { recordRetained: true as const }),
		});
	}

	async function send(
		scope: SharingScope,
		record: IntentRecord,
		projected: ProjectedCommand,
		attempt: "initial" | "retry",
	): Promise<SharingMutationOutcome> {
		inflight.add(record.intentId);
		try {
			let result: WireMutationResult;
			try {
				result = await client.execute(commandFromProjection(projected, record.idempotencyKey));
			} catch (error) {
				const code = errorCode(error);
				// Only the first attempt can be proven not applied by a pre-execution refusal: a retry's
				// refusal says nothing about what the first attempt did.
				if (attempt === "initial" && provesNotApplied(error)) {
					return await initialRefusal(scope, record, projected, code);
				}
				return await unknownEnding(scope, record, projected, code);
			}
			if (result.ok) return await appliedOutcome(scope, record, projected, result);
			if (attempt === "initial") return await initialRefusal(scope, record, projected, result.code);
			return await unknownEnding(scope, record, projected, "RETRY_REFUSED", {
				retryRefusedCode: result.code,
			});
		} finally {
			inflight.delete(record.intentId);
		}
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

	/** The record of `intentId`, only when it belongs to this scope's actor, tenant and resource. */
	async function owned(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<IntentRecord | undefined> {
		const record = await registry.get(intentId);
		if (record === undefined) return undefined;
		const digest = await resourceDigestFor(scope, resource);
		return record.resourceDigest === digest ? record : undefined;
	}

	/**
	 * `owned()` (`durable: true`), or this runner's faulted record of the intent when storage holds
	 * none it can read (`durable: false`).
	 */
	async function ownedOrFaulted(
		scope: SharingScope,
		resource: SharingResource,
		intentId: string,
	): Promise<{ readonly record: IntentRecord; readonly durable: boolean } | undefined> {
		let record: IntentRecord | undefined;
		try {
			record = await owned(scope, resource, intentId);
		} catch {
			record = undefined;
		}
		if (record !== undefined) return freeze({ record, durable: true });
		const held = faulted.get(intentId)?.record;
		if (held === undefined) return undefined;
		return held.resourceDigest === (await resourceDigestFor(scope, resource))
			? freeze({ record: held, durable: false })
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

	async function retryCommand(
		intentId: string,
		scope: SharingScope,
		supplied: ProjectedCommand | "COMMAND_MISMATCH" | undefined,
	) {
		if (supplied === "COMMAND_MISMATCH") return supplied;
		if (supplied !== undefined) {
			const identity = await intentIdentity(scope, supplied);
			return identity.intentId === intentId ? supplied : "COMMAND_MISMATCH";
		}
		const inPage = commands.get(intentId);
		if (inPage !== undefined) return inPage.command;
		if (retryCommands === undefined) return undefined;
		const loaded = await contained(() => retryCommands.load(intentId));
		if (!loaded.ok || loaded.value === undefined || loaded.value === null) return undefined;
		let projected: ProjectedCommand;
		try {
			projected = parseProjection(loaded.value);
		} catch {
			return undefined;
		}
		// A stored command is used only when it is exactly the command the intent was admitted for.
		const identity = await intentIdentity(scope, projected);
		return identity.intentId === intentId ? projected : undefined;
	}

	const runner: SharingMutationRunner = {
		capabilities: freeze({
			retry: registry.retryWindow !== undefined,
			resolve: resolveOutcome !== undefined,
			release: acknowledgeDuplicateRisk !== undefined,
		}),
		async submit(scopeInput, command, expectedResource) {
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
				// Fail closed while a fence this runner owes could not be established.
				if (!(await recoverFaults())) return blocked("STORAGE_FAULT");
				const beforeBegin = ++sequence;
				const begun = await registry.begin({ scope, projected });
				const { record } = begun;
				if (!begun.admitted) {
					// The identical command, submitted again, is a complete command for an explicit retry.
					// It is held for the stored key, which a peer may have admitted or restored, unless this
					// runner retired that key or superseded the intent while the store was answering. An
					// abandoned intent can never be retried.
					if (record.status !== "abandoned") {
						rememberCommand(record.intentId, record.idempotencyKey, projected, beforeBegin, false);
					}
					if (inflight.has(record.intentId)) return blocked("IN_FLIGHT", record);
					return blocked(
						record.status === "abandoned" ? "ABANDONED_NEEDS_RESOLUTION" : "UNRESOLVED_INTENT",
						record,
					);
				}
				rememberCommand(record.intentId, record.idempotencyKey, projected, beforeBegin, true);
				// Claimed before the next await, so a reconcile in this runner cannot settle the intent
				// while its first attempt is about to be sent. `send` releases the claim.
				inflight.add(record.intentId);
				if (retryCommands !== undefined) {
					await contained(() => retryCommands.save(record.intentId, projected));
				}
				return send(scope, record, projected, "initial");
			}, projected.kind);
		},
		retry(scopeInput, resourceInput, intentId, retryOptions = {}) {
			// Claimed synchronously, before any await, so two concurrent retries in this runner never
			// both get past this point; the claim is what `unresolved()` reports as in flight.
			if (inflight.has(intentId)) return Promise.resolve(blocked("IN_FLIGHT"));
			inflight.add(intentId);
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				const resource = normalizeResource(resourceInput);
				// Capture before storage work. Report a malformed command only after the
				// usual ownership, retry-window and key checks on the stored intent.
				const supplied = captureRetry(retryOptions);
				if (!(await recoverFaults())) return blocked("STORAGE_FAULT");
				const record = await owned(scope, resource, intentId);
				if (record === undefined) return blocked("NOT_FOUND");
				if (record.status === "abandoned") return blocked("ABANDONED_NEEDS_RESOLUTION", record);
				const window = retryBlock(record, now(), registry.retryWindow);
				if (window !== undefined) return blocked(window, record);
				if (!IDEMPOTENCY_KEY_PATTERN.test(record.idempotencyKey)) {
					return freeze({
						status: "unavailable",
						code: "IDEMPOTENCY_KEY_INVALID",
						kind: record.kind,
					});
				}
				const projected = await retryCommand(intentId, scope, supplied);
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
				if (!readable.ok || readable.value.ok !== true)
					return blocked("RESOURCE_UNAVAILABLE", record);
				// Claim atomically, re-checking the window and status on the stored record.
				let refusal: MutationBlockReason | undefined;
				const claimed = await registry.transition(intentId, record.idempotencyKey, (current) => {
					if (current.status === "abandoned") {
						refusal = "ABANDONED_NEEDS_RESOLUTION";
						return undefined;
					}
					const at = now();
					refusal = retryBlock(current, at, registry.retryWindow);
					if (refusal !== undefined) return undefined;
					return freeze({
						...current,
						status: "pending" as const,
						updatedAt: at,
						attempts: current.attempts + 1,
					});
				});
				if (refusal !== undefined) return blocked(refusal, claimed.record ?? record);
				if (!claimed.changed || claimed.record === undefined) return blocked("NOT_FOUND");
				return send(scope, claimed.record, projected, "retry");
			}).finally(() => {
				inflight.delete(intentId);
			});
		},
		reconcile(scopeInput, resourceInput, intentId) {
			// Claimed synchronously, before any await, like `retry()`: while the resolver is awaited
			// no send, retry or second reconcile of this intent starts in this runner. Peers in other
			// tabs are caught at settlement, which compares the stored record with the observed one.
			const claimed = !inflight.has(intentId);
			if (claimed) inflight.add(intentId);
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				await recoverFaults();
				// An intent faulted in this runner has no verified durable record; the application's
				// authoritative resolver is still how it gets resolved.
				const observed = await ownedOrFaulted(scope, normalizeResource(resourceInput), intentId);
				if (observed === undefined) return blocked("NOT_FOUND");
				const { record, durable } = observed;
				if (resolveOutcome === undefined) return blocked("RESOLVER_MISSING", record);
				if (!claimed) return blocked("IN_FLIGHT", record);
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
				const settlement = await settleResolved(record, durable);
				const resource = normalizeResource(resourceInput);
				changed(scope, resource);
				if (settlement.kind === "stale") {
					// A peer changed the intent while the resolver ran: the answer may be about an
					// earlier attempt. Nothing was cleared; the intent stays unresolved for this runner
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
				if (claimed) inflight.delete(intentId);
			});
		},
		abandon(scopeInput, resourceInput, intentId) {
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				const record = await owned(scope, normalizeResource(resourceInput), intentId);
				if (record === undefined) return blocked("NOT_FOUND");
				if (inflight.has(intentId)) return blocked("IN_FLIGHT", record);
				const beforeTransition = ++sequence;
				const result = await registry.transition(intentId, record.idempotencyKey, (current) =>
					freeze({
						...current,
						status: "abandoned" as const,
						updatedAt: stamp(current),
					}),
				);
				// The identical command under a new key has the same intent id. A replacement written since
				// the read above is another intent: it is left alone, and nothing about it is reported.
				if (
					!result.changed ||
					result.record?.idempotencyKey !== record.idempotencyKey ||
					result.record.status !== "abandoned"
				) {
					return blocked("NOT_FOUND");
				}
				// The command is no longer needed in this page; an application store keeps its copy so a
				// resolver or a later explicit retry decision is still possible. Another key admitted here,
				// or seen by a submission that started, since `beforeTransition` may belong to a
				// replacement, so the command stays held for it. The abandoned key itself is dropped, unless
				// a release here read it as abandoned since `beforeTransition`: a submission that started
				// after that read and saw the key unresolved saw it restored, so it stays held. That is also
				// so when this abandonment itself committed only after the restore: the answer does not tell.
				const releaseBoundary = releasedAt.get(record.idempotencyKey);
				const keepOwnSince =
					releaseBoundary !== undefined && releaseBoundary > beforeTransition
						? releaseBoundary
						: undefined;
				markIntentSuperseded(intentId, beforeTransition);
				retireKey(intentId, record.idempotencyKey, beforeTransition, keepOwnSince);
				return freeze({ status: "abandoned", kind: record.kind, intentId });
			});
		},
		release(scopeInput, resourceInput, intentId) {
			return guarded(async () => {
				const scope = normalizeScope(scopeInput);
				const record = await owned(scope, normalizeResource(resourceInput), intentId);
				if (record === undefined) return blocked("NOT_FOUND");
				if (record.status !== "abandoned" || acknowledgeDuplicateRisk === undefined) {
					return blocked("ACKNOWLEDGEMENT_REQUIRED", record);
				}
				// Before the acknowledgment, which may take long enough for the key to be restored.
				const observedAbandonedAt = ++sequence;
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
				const beforeTransition = ++sequence;
				// Before the store is asked, so an older `abandon` answered during the release sees it.
				mark(releasedAt, record.idempotencyKey, observedAbandonedAt);
				const result = await registry.transition(intentId, record.idempotencyKey, (current) =>
					current.status === "abandoned" ? null : undefined,
				);
				if (!result.changed) {
					if (result.record === undefined) {
						// A peer deleted the record first. Nothing was released here, so the application's
						// stored copy stays, but what this page saw before the transition is out of date.
						markIntentSuperseded(intentId, beforeTransition);
						retireKey(intentId, record.idempotencyKey, beforeTransition, beforeTransition);
					}
					return blocked("ACKNOWLEDGEMENT_REQUIRED", result.record ?? record);
				}
				// Only an abandoned record is deleted here, and a submission never holds a key it saw
				// abandoned. One that started since `beforeTransition` and holds this key therefore saw it
				// restored after the delete, by another tab whose request timed out: it stays held, also
				// when the store reports that restored record instead of nothing.
				const clearedSince = result.record === undefined ? beforeTransition : undefined;
				await forgetCommand(
					intentId,
					record.idempotencyKey,
					result.record === undefined,
					clearedSince,
					beforeTransition,
				);
				return freeze({ status: "released", kind: record.kind, intentId });
			});
		},
		async unresolved(scopeInput, resourceInput) {
			const scope = normalizeScope(scopeInput);
			const resource = normalizeResource(resourceInput);
			const records = await registry.list(scope, resource);
			const at = now();
			// Almost always empty; the digest and the comparison are only for a runner that saw a fault.
			let local: readonly UnresolvedIntent[] = [];
			if (faulted.size > 0) {
				const digest = await resourceDigestFor(scope, resource);
				const listed = new Set(records.map((record) => record.intentId));
				local = [...faulted.values()]
					.map(({ record }) => record)
					.filter((record) => record.resourceDigest === digest && !listed.has(record.intentId))
					.map((record) =>
						freeze({
							intentId: record.intentId,
							kind: record.kind,
							status: "unknown" as const,
							createdAt: record.createdAt,
							sentAt: record.sentAt,
							attempts: record.attempts,
							inFlight: inflight.has(record.intentId),
							storageFault: true as const,
						}),
					);
			}
			return Object.freeze([
				...local,
				...records.map((record) => {
					const inFlight = inflight.has(record.intentId);
					const retryBlocked = inFlight
						? ("IN_FLIGHT" as const)
						: record.status === "abandoned"
							? ("ABANDONED_NEEDS_RESOLUTION" as const)
							: retryBlock(record, at, registry.retryWindow);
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
