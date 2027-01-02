import { hasWebCrypto, randomKey } from "./canonical.js";
import { SharingKitUnavailableError } from "./errors.js";
import { createBrowserIntentStore, type IntentStore } from "./intent-store.js";
import {
	intentIdentity,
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

/**
 * - `pending`: admitted and sent (or about to be). After a reload, or seen from another tab, the
 *   kit cannot tell whether it is still in flight, so it blocks exactly like `unknown`.
 * - `unknown`: sent, and the answer could not establish whether the server applied it.
 * - `abandoned`: the user stopped waiting. Still blocks the same command: abandoning is not
 *   evidence that nothing happened.
 *
 * Settled intents (applied, or proven not applied) are deleted. No unresolved status is ever
 * re-sent automatically.
 */
export type IntentStatus = "pending" | "unknown" | "abandoned";

/**
 * The whole persisted record. Opaque digests, the kind, the key, the status, times and the retry
 * window; never a payload, a subject, a role, an email address, or a token.
 */
export interface IntentRecord {
	readonly intentId: string;
	readonly resourceDigest: string;
	/** Present for conditional commands only. Separate from the server's idempotency identity. */
	readonly revisionDigest?: string;
	readonly kind: SharingKitCommandKind;
	readonly idempotencyKey: string;
	readonly status: IntentStatus;
	/** Wall-clock milliseconds when the intent was admitted (its first send). */
	readonly createdAt: number;
	/** Wall-clock milliseconds of the first send. The retry window is measured from it. */
	readonly sentAt: number;
	readonly updatedAt: number;
	/** The declared server idempotency retention at admission, or `null` when none was declared. */
	readonly retentionMs: number | null;
	readonly attempts: number;
}

/**
 * The application's declaration of how long the server keeps idempotency records
 * (`pruneSettledRecords()` retention, 30 days by default), minus whatever margin it wants. A retry
 * after this window could run as a new command, so it is blocked; only an authoritative resolver
 * can settle such an intent. Without a declaration no retry is ever sent.
 */
export interface RetryWindow {
	readonly serverRetentionMs: number;
}

export type RetryBlockReason =
	| "RETRY_WINDOW_UNDECLARED"
	| "RETRY_WINDOW_EXPIRED"
	| "CLOCK_ROLLBACK";

/** At most 128 visible ASCII characters: the server's `MAX_OPAQUE_ID_LENGTH`. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,128}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const KINDS: ReadonlySet<string> = new Set([
	"grantRole",
	"changeRole",
	"revokeMember",
	"transferOwnership",
	"issueInvitation",
	"revokeInvitation",
]);
const STATUSES: ReadonlySet<string> = new Set(["pending", "unknown", "abandoned"]);
const STORED_FIELDS = [
	"attempts",
	"createdAt",
	"key",
	"kind",
	"resource",
	"retentionMs",
	"sentAt",
	"status",
	"updatedAt",
	"v",
];
const STORED_KEYS = STORED_FIELDS.join(",");
const CONDITIONAL_KEYS = [...STORED_FIELDS, "revisionDigest"].sort().join(",");

function time(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Parse a stored record strictly. Anything else is untrusted: `undefined`. */
export function parseIntentRecord(intentId: string, text: string): IntentRecord | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const r = value as Record<string, unknown>;
	// Existing v1 records remain byte-for-byte unchanged. Older readers must reject a
	// conditional record rather than retrying it without its precondition.
	const keys = Object.keys(r).sort().join(",");
	if (r.v === 2) {
		if (
			keys !== CONDITIONAL_KEYS ||
			typeof r.revisionDigest !== "string" ||
			!DIGEST_PATTERN.test(r.revisionDigest)
		)
			return undefined;
	} else if (r.v !== 1 || keys !== STORED_KEYS) return undefined;
	if (
		typeof r.resource !== "string" ||
		!DIGEST_PATTERN.test(r.resource) ||
		typeof r.kind !== "string" ||
		!KINDS.has(r.kind) ||
		typeof r.key !== "string" ||
		!IDEMPOTENCY_KEY_PATTERN.test(r.key) ||
		typeof r.status !== "string" ||
		!STATUSES.has(r.status) ||
		!time(r.createdAt) ||
		!time(r.sentAt) ||
		!time(r.updatedAt) ||
		!(r.retentionMs === null || (time(r.retentionMs) && r.retentionMs > 0)) ||
		!time(r.attempts) ||
		r.attempts < 1
	) {
		return undefined;
	}
	return Object.freeze({
		intentId,
		resourceDigest: r.resource,
		...(r.v === 2 ? { revisionDigest: r.revisionDigest as string } : {}),
		kind: r.kind as SharingKitCommandKind,
		idempotencyKey: r.key,
		status: r.status as IntentStatus,
		createdAt: r.createdAt,
		sentAt: r.sentAt,
		updatedAt: r.updatedAt,
		retentionMs: r.retentionMs as number | null,
		attempts: r.attempts,
	});
}

export function serializeIntentRecord(record: IntentRecord): string {
	return JSON.stringify({
		v: record.revisionDigest === undefined ? 1 : 2,
		revisionDigest: record.revisionDigest,
		resource: record.resourceDigest,
		kind: record.kind,
		key: record.idempotencyKey,
		status: record.status,
		createdAt: record.createdAt,
		sentAt: record.sentAt,
		updatedAt: record.updatedAt,
		retentionMs: record.retentionMs,
		attempts: record.attempts,
	});
}

/**
 * Whether an explicit retry of `record` may be sent at `now`. The window is the smaller of the one
 * recorded at admission and the one configured now, measured from the first send. A clock earlier
 * than any time the record holds is a rollback, and nothing is sent.
 */
export function retryBlock(
	record: IntentRecord,
	now: number,
	window: RetryWindow | undefined,
): RetryBlockReason | undefined {
	if (window === undefined || record.retentionMs === null) return "RETRY_WINDOW_UNDECLARED";
	if (
		!Number.isFinite(now) ||
		now < record.sentAt ||
		now < record.updatedAt ||
		now < record.createdAt
	) {
		return "CLOCK_ROLLBACK";
	}
	const limit = Math.min(window.serverRetentionMs, record.retentionMs);
	return now - record.sentAt >= limit ? "RETRY_WINDOW_EXPIRED" : undefined;
}

/**
 * Whether `stored` allows a retry that `sent`, an attempt with the same key, would no longer allow.
 *
 * @internal
 */
export function looserHorizon(stored: IntentRecord, sent: IntentRecord): boolean {
	return (
		stored.createdAt > sent.createdAt ||
		stored.sentAt > sent.sentAt ||
		stored.attempts < sent.attempts ||
		(sent.retentionMs === null
			? stored.retentionMs !== null
			: stored.retentionMs !== null && stored.retentionMs > sent.retentionMs)
	);
}

/**
 * The record a `preserve()` found to be required but could not confirm as stored, by the error it threw or
 * by the `"other_key"` fence it returned. Each of them is made for that one call.
 */
const requiredHorizons = new WeakMap<object, IntentRecord>();

/**
 * What the store had to hold according to the `preserve()` that threw or returned `carrier`: its record,
 * with the stricter retry horizon of the record it found stored with the same key. `undefined` for anything
 * else. A peer may have overwritten that record since, so the caller must keep its horizon.
 *
 * @internal
 */
export function requiredHorizonFrom(carrier: unknown): IntentRecord | undefined {
	return typeof carrier === "object" && carrier !== null
		? requiredHorizons.get(carrier)
		: undefined;
}

/** What a `preserve()` of the record asks inside its store callback. See `withPreserveGuard`. */
type PreserveGuard = (current: string | null, next?: string) => boolean;
const preserveGuards = new WeakMap<IntentRecord, PreserveGuard>();

/**
 * A copy of `record` for `IntentRegistry.preserve()`, which asks `shouldDefer` in every run of its store
 * callback, before that run decides anything. When the last run is told `true`, the store is left as it is,
 * and `preserve()` resolves to `"same_key"` with `record`, which then verifies nothing: only the caller knows
 * that it deferred. A second call with `next` reports a same-key merge inside the callback, including
 * an unchanged unknown record. Its return value is ignored. The guard must not throw. A custom
 * registry may ignore it.
 *
 * @internal
 */
export function withPreserveGuard(record: IntentRecord, shouldDefer: PreserveGuard): IntentRecord {
	const guarded = Object.freeze({ ...record });
	preserveGuards.set(guarded, shouldDefer);
	return guarded;
}

export type BeginResult =
	| {
			/** This call created the record; the caller must send with `record.idempotencyKey`. */
			readonly admitted: true;
			readonly projected: ProjectedCommand;
			readonly record: IntentRecord;
	  }
	| {
			/** An unresolved record already exists for the same intent. Nothing may be sent. */
			readonly admitted: false;
			readonly projected: ProjectedCommand;
			readonly record: IntentRecord;
	  };

export interface IntentRegistry {
	readonly retryWindow: RetryWindow | undefined;
	/**
	 * Snapshot `command` synchronously, then admit it atomically: exactly one of any number of
	 * concurrent `begin()` calls for the same tenant, actor and projected command, in this registry
	 * or any other sharing the store, creates the record and gets `admitted: true`. Every other call
	 * sees that record (`admitted: false`), even when it would have written identical bytes (the same
	 * key and clock): admission is the committed create-from-absence, verified against what is stored. Rejects with `SharingKitUnavailableError` before
	 * anything could be sent when crypto or an atomic store is missing, and with
	 * `SharingCommandError` for a command the kit will not send.
	 */
	begin(
		input:
			| { readonly scope: SharingScope; readonly command: unknown }
			| { readonly scope: SharingScope; readonly projected: ProjectedCommand },
	): Promise<BeginResult>;
	get(intentId: string): Promise<IntentRecord | undefined>;
	/**
	 * Atomically change the record when it still carries `idempotencyKey`. `change` returns the new
	 * record, `null` to delete it, or `undefined` to leave it. Resolves to what is stored afterwards
	 * (`undefined` when nothing is), and whether `change` was applied by the store's last (committed)
	 * run of it. `change` may run more than once when the store retries; it must be pure.
	 */
	transition(
		intentId: string,
		idempotencyKey: string,
		change: (record: IntentRecord) => IntentRecord | null | undefined,
	): Promise<{ readonly changed: boolean; readonly record: IntentRecord | undefined }>;
	/** Unresolved records for one scope and resource, oldest first. Reading never sends anything. */
	list(scope: SharingScope, resource: SharingResource): Promise<readonly IntentRecord[]>;
	/**
	 * Make sure an unresolved fence exists for `record`'s intent, in one atomic step:
	 * - the same key is stored: keep it, turning `pending` into `unknown` (`abandoned` stays as it is) —
	 *   `"same_key"`. A `pending` or `unknown` one takes the earlier times of first send, the shorter
	 *   retention and the higher `attempts` of the two, so its retry window never gets longer, and an
	 *   `updatedAt` no earlier than that of either, so a clock that was set back since keeps blocking a
	 *   retry. An `unknown` one that already has all of these is not written again, and one that was
	 *   updated earlier than `record` is;
	 * - nothing is stored: create `record` as `unknown` (create-if-absent) — `"restored"`;
	 * - another key is stored: never overwrite it; it is the fence for this intent — `"other_key"`.
	 * Resolves only once the stored state is verified to be one of these; rejects (with
	 * `SharingKitUnavailableError`) when the store cannot do or confirm it, also when it answers with an
	 * `unknown` record of the same key that allows a retry for longer than either of the two did, or that
	 * has an earlier `updatedAt` than either.
	 */
	preserve(record: IntentRecord, at: number): Promise<PreservedFence>;
}

/** A verified durable unresolved fence for an intent. See `IntentRegistry.preserve`. */
export interface PreservedFence {
	readonly fence: "same_key" | "restored" | "other_key";
	/** The record now stored for the intent. */
	readonly record: IntentRecord;
}

const ADMISSION_HOOK = Symbol("admissionHook");

/**
 * Told about every run of the store callback in which `begin()` may create the record, before that
 * run's answer is returned to the store: `creating` is true when nothing is stored, so this run
 * creates the record, with `idempotencyKey` as its key. Otherwise `existing` is the text that is stored. A
 * store may run the callback again, and only its last run counts, so each call replaces what the one before
 * said. Not called when `begin()` fails before
 * it asks the store. It must not throw.
 *
 * `candidate` is the record that this run creates. The hook may return a copy of it with an earlier `sentAt` or
 * a shorter `retentionMs`, which is then stored and answered instead, so that whoever reads the store knows the
 * stricter retry window from the first moment. Anything it returns for a run that creates nothing is ignored.
 *
 * @internal
 */
export type AdmissionHook = (
	intentId: string,
	creating: boolean,
	idempotencyKey?: string,
	existing?: string,
	candidate?: IntentRecord,
) => IntentRecord | undefined;

/**
 * `input` for `IntentRegistry.begin()`, with `hook`. A registry other than the kit's own may ignore it.
 *
 * @internal
 */
export function withAdmissionHook<T extends object>(input: T, hook: AdmissionHook): T {
	return Object.assign({}, input, { [ADMISSION_HOOK]: hook });
}

/** The registries `createIntentRegistry` made. A copy of one is not among them. */
const hookedRegistries = new WeakSet<IntentRegistry>();

/**
 * Whether `begin()` of `registry` is known to call the `AdmissionHook`: only the kit's own registries are.
 *
 * @internal
 */
export function hasAdmissionHook(registry: IntentRegistry): boolean {
	return hookedRegistries.has(registry);
}

export interface IntentRegistryOptions {
	/**
	 * Default: `localStorage` serialized by `navigator.locks`, resolved at first use. There is no
	 * in-memory fallback: without an atomic durable store nothing is sent.
	 */
	readonly store?: IntentStore;
	/** Default `crypto.randomUUID()`. Must return 1 to 128 visible ASCII characters. */
	readonly newKey?: () => string;
	readonly now?: () => number;
	readonly retryWindow?: RetryWindow;
}

function corrupt(): never {
	throw new SharingKitUnavailableError(
		"STORAGE_UNAVAILABLE",
		"Intent storage holds a record the kit cannot trust",
	);
}

export function createIntentRegistry(options: IntentRegistryOptions = {}): IntentRegistry {
	const newKey = options.newKey ?? randomKey;
	const now = options.now ?? (() => Date.now());
	const retryWindow = options.retryWindow;
	if (retryWindow !== undefined) {
		const ms = retryWindow.serverRetentionMs;
		if (!Number.isSafeInteger(ms) || ms <= 0) {
			throw new RangeError("retryWindow.serverRetentionMs must be a positive integer");
		}
	}
	let resolved: IntentStore | undefined = options.store;
	const store = (): IntentStore => {
		resolved ??= createBrowserIntentStore();
		return resolved;
	};

	async function read(intentId: string): Promise<IntentRecord | undefined> {
		let text: string | null;
		try {
			text = await store().read(intentId);
		} catch (error) {
			if (error instanceof SharingKitUnavailableError) throw error;
			throw new SharingKitUnavailableError(
				"STORAGE_UNAVAILABLE",
				"Intent storage could not be read",
			);
		}
		if (text === null) return undefined;
		return parseIntentRecord(intentId, text) ?? corrupt();
	}

	async function update(
		intentId: string,
		change: (current: string | null) => string | null | undefined,
	): Promise<string | null> {
		try {
			return await store().update(intentId, change);
		} catch (error) {
			if (error instanceof SharingKitUnavailableError) throw error;
			throw new SharingKitUnavailableError("STORAGE_UNAVAILABLE", "Intent storage update failed");
		}
	}

	const registry: IntentRegistry = {
		retryWindow,
		async begin(input) {
			// Snapshot first, synchronously: nothing the caller does after this line reaches the
			// digest or the command that is sent.
			const projected = "projected" in input ? input.projected : projectCommand(input.command);
			const scope = normalizeScope(input.scope);
			const admissionHook = (input as { readonly [ADMISSION_HOOK]?: AdmissionHook })[
				ADMISSION_HOOK
			];
			if (!hasWebCrypto()) {
				throw new SharingKitUnavailableError("CRYPTO_UNAVAILABLE", "Web Crypto is not available");
			}
			const revision = projected.expectedSharingRevision;
			const { intentId, resourceDigest } = await intentIdentity(scope, projected);
			const revisionDigest =
				revision === undefined ? undefined : await revisionDigestFor(intentId, revision);
			let key: unknown;
			try {
				key = newKey();
			} catch {
				key = undefined;
			}
			if (typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
				throw new SharingKitUnavailableError(
					"IDEMPOTENCY_KEY_INVALID",
					"newKey() must return 1 to 128 visible ASCII characters",
				);
			}
			let at: unknown;
			try {
				at = now();
			} catch {
				at = undefined;
			}
			if (!time(at)) {
				throw new SharingKitUnavailableError("STORAGE_UNAVAILABLE", "The clock is not usable");
			}
			const candidate: IntentRecord = Object.freeze({
				intentId,
				resourceDigest,
				...(revisionDigest === undefined ? {} : { revisionDigest }),
				kind: projected.kind,
				idempotencyKey: key,
				status: "pending",
				createdAt: at,
				sentAt: at,
				updatedAt: at,
				retentionMs: retryWindow?.serverRetentionMs ?? null,
				attempts: 1,
			});
			const serialized = serializeIntentRecord(candidate);
			let untrusted = false;
			// Whether the last run of `change` created the record from absence. A store may run
			// `change` more than once (an optimistic store retrying after a conflict); only its last
			// run is the one whose answer the store committed, so each run starts over.
			let created = false;
			// What that run wrote: the candidate, or what the hook made of it.
			let written = serialized;
			const stored = await update(intentId, (current) => {
				created = false;
				untrusted = false;
				written = serialized;
				const tightened = admissionHook?.(
					intentId,
					current === null,
					key,
					current ?? undefined,
					candidate,
				);
				if (current === null) {
					created = true;
					if (tightened !== undefined) written = serializeIntentRecord(tightened);
					return written;
				}
				if (parseIntentRecord(intentId, current) === undefined) untrusted = true;
				return undefined;
			});
			if (untrusted || stored === null) corrupt();
			const record = parseIntentRecord(intentId, stored) ?? corrupt();
			// Admitted only when this call's committed run created the record AND the store now holds
			// exactly those bytes. Identical bytes alone are not enough: another registry with the
			// same key generator and clock writes the same bytes, and it, not this call, created them.
			// A store that lost the write, or kept something else, admits nobody here either.
			const admitted = created && stored === written;
			return Object.freeze({ admitted, projected, record }) as BeginResult;
		},
		get: read,
		async preserve(record, at) {
			const original = serializeIntentRecord(
				Object.freeze({
					...record,
					status: "unknown" as const,
					updatedAt: Math.max(at, record.updatedAt),
				}),
			);
			let untrusted = false;
			// Which branch the (last) atomic run took. An untouched original `pending` row turned
			// `unknown` can serialize to exactly the same bytes as a row created from absence, so the
			// stored bytes alone cannot tell `restored` from `same_key`.
			let createdFromAbsence = false;
			// `record`, with the stricter retry horizon of what the (last) run found stored with its key.
			let required: IntentRecord = record;
			// The later `updatedAt` of the two, as of the (last) run: that of what is stored must not be earlier. Without
			// `at`, because a record that needs no other change is not written again for that.
			let minUpdatedAt = record.updatedAt;
			const preserveGuard = preserveGuards.get(record);
			// Whether the (last) run left the store as it is because the guard said so.
			let deferred = false;
			try {
				const stored = await update(record.intentId, (current) => {
					deferred = false;
					createdFromAbsence = current === null;
					untrusted = false;
					required = record;
					minUpdatedAt = record.updatedAt;
					if (preserveGuard?.(current)) {
						deferred = true;
						return undefined;
					}
					if (current === null) return original;
					const existing = parseIntentRecord(record.intentId, current);
					if (existing === undefined) {
						untrusted = true;
						return undefined;
					}
					if (existing.idempotencyKey !== record.idempotencyKey) return undefined;
					minUpdatedAt = Math.max(existing.updatedAt, record.updatedAt);
					if (existing.status === "abandoned") {
						// It stays as it is. A record that a peer puts in its place must not be updated earlier either.
						if (minUpdatedAt > record.updatedAt)
							required = Object.freeze({ ...record, updatedAt: minUpdatedAt });
						return undefined;
					}
					// Both were sent, or may be, with one key: the retry window is that of the earlier first send,
					// whichever of the two is preserved first.
					const createdAt = Math.min(existing.createdAt, record.createdAt);
					const sentAt = Math.min(existing.sentAt, record.sentAt);
					const attempts = Math.max(existing.attempts, record.attempts);
					const retentionMs =
						existing.retentionMs === null || record.retentionMs === null
							? null
							: Math.min(existing.retentionMs, record.retentionMs);
					required = Object.freeze({
						...existing,
						status: "unknown" as const,
						createdAt,
						sentAt,
						updatedAt: Math.max(at, existing.updatedAt, record.updatedAt),
						retentionMs,
						attempts,
					});
					if (
						existing.status === "unknown" &&
						createdAt === existing.createdAt &&
						sentAt === existing.sentAt &&
						retentionMs === existing.retentionMs &&
						attempts === existing.attempts &&
						// A clock that was set back since must stay a rollback for this record too.
						existing.updatedAt >= record.updatedAt
					) {
						preserveGuard?.(current, current);
						return undefined;
					}
					const next = serializeIntentRecord(required);
					preserveGuard?.(current, next);
					return next;
				});
				if (deferred) return Object.freeze({ fence: "same_key" as const, record });
				if (untrusted) corrupt();
				// Verify what is stored now, rather than trusting which branch ran.
				if (stored === null) {
					throw new SharingKitUnavailableError(
						"STORAGE_UNAVAILABLE",
						"Intent storage did not keep the unresolved record",
					);
				}
				const now = parseIntentRecord(record.intentId, stored) ?? corrupt();
				if (now.idempotencyKey !== record.idempotencyKey) {
					const result = Object.freeze({ fence: "other_key" as const, record: now });
					// Another record took the place of the one with the stricter horizon since.
					if (required !== record) requiredHorizons.set(result, required);
					return result;
				}
				if (now.status === "pending") {
					throw new SharingKitUnavailableError(
						"STORAGE_UNAVAILABLE",
						"Intent storage did not record the unknown outcome",
					);
				}
				// A store that reads the record back may answer with what a peer wrote since.
				const looser = looserHorizon(now, required);
				if (now.status === "unknown" && (looser || now.updatedAt < minUpdatedAt)) {
					throw new SharingKitUnavailableError(
						"STORAGE_UNAVAILABLE",
						looser
							? "Intent storage did not keep the retry window"
							: "Intent storage did not keep the update time",
					);
				}
				return Object.freeze({
					fence:
						createdFromAbsence && stored === original
							? ("restored" as const)
							: ("same_key" as const),
					record: now,
				});
			} catch (error) {
				if (required === record) throw error;
				// However it failed once the callback had run: the stricter horizon found there may now be stored
				// nowhere, so the error carries it. A store may reject every call with one error object, so each
				// call gets an error of its own.
				const carried =
					error instanceof SharingKitUnavailableError
						? new SharingKitUnavailableError(error.code, error.message)
						: new SharingKitUnavailableError("STORAGE_UNAVAILABLE", "Intent storage update failed");
				requiredHorizons.set(carried, required);
				throw carried;
			}
		},
		async transition(intentId, idempotencyKey, change) {
			let changed = false;
			let untrusted = false;
			const stored = await update(intentId, (current) => {
				// Only the last run of `change` is what the store committed.
				changed = false;
				untrusted = false;
				if (current === null) return undefined;
				const record = parseIntentRecord(intentId, current);
				if (record === undefined) {
					untrusted = true;
					return undefined;
				}
				if (record.idempotencyKey !== idempotencyKey) return undefined;
				const next = change(record);
				if (next === undefined) return undefined;
				changed = true;
				return next === null ? null : serializeIntentRecord(next);
			});
			if (untrusted) corrupt();
			const record =
				stored === null ? undefined : (parseIntentRecord(intentId, stored) ?? corrupt());
			return Object.freeze({ changed, record });
		},
		async list(scopeInput, resourceInput) {
			const scope = normalizeScope(scopeInput);
			const resource = normalizeResource(resourceInput);
			if (!hasWebCrypto()) {
				throw new SharingKitUnavailableError("CRYPTO_UNAVAILABLE", "Web Crypto is not available");
			}
			const digest = await resourceDigestFor(scope, resource);
			let entries: readonly (readonly [string, string])[];
			try {
				entries = await store().entries();
			} catch (error) {
				if (error instanceof SharingKitUnavailableError) throw error;
				throw new SharingKitUnavailableError(
					"STORAGE_UNAVAILABLE",
					"Intent storage could not be read",
				);
			}
			const found: IntentRecord[] = [];
			for (const [id, text] of entries) {
				if (!DIGEST_PATTERN.test(id)) continue;
				const record = parseIntentRecord(id, text);
				if (record !== undefined && record.resourceDigest === digest) found.push(record);
			}
			found.sort((a, b) => a.createdAt - b.createdAt || (a.intentId < b.intentId ? -1 : 1));
			return Object.freeze(found);
		},
	};
	hookedRegistries.add(registry);
	return Object.freeze(registry);
}
