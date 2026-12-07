import { ownDataRecord, validOpaqueId } from "./commands.js";
import { RetentionError } from "./errors.js";
import type { SharingInvitation } from "./types.js";

/**
 * Which tenants one pruning call may touch. The caller names one tenant or opts in to every
 * tenant explicitly; there is no implicit "all", in keeping with every other operation taking an
 * explicit tenant.
 */
export type RetentionScope =
	| { readonly tenantId: string; readonly allTenants?: never }
	| { readonly allTenants: true; readonly tenantId?: never };

/** The two kinds of settled record `pruneSettledRecords` deletes. */
export type SettledRecordKind = "idempotency" | "invitations";

interface PruneSettledRecordsBase {
	readonly scope: RetentionScope;
	/** Rows deleted at most per record kind in this call: an integer from 1 to `MAX_PRUNE_BATCH`. */
	readonly limit: number;
}

interface IdempotencyRetention {
	/**
	 * Delete mutation idempotency records recorded more than this many milliseconds ago. At least
	 * `MIN_IDEMPOTENCY_RETENTION_MS`; `DEFAULT_IDEMPOTENCY_RETENTION_MS` (30 days) is what a call
	 * without `kinds` uses. A retry that arrives after its record is pruned is no longer recognized
	 * and runs as a new command, so this must exceed every client's retry window.
	 */
	readonly idempotencyRetentionMs: number;
}

interface InvitationRetention {
	/**
	 * Delete invitations that were consumed, revoked, or expired more than this many milliseconds
	 * ago. At least `MIN_INVITATION_RETENTION_MS` (`DEFAULT_INVITATION_RETENTION_MS`, 30 days, is
	 * what a call without `kinds` uses), so an acceptance's own retry still finds its invitation and
	 * clocks a little apart cannot disagree about a pending one. A pending invitation that has not
	 * expired is never deleted, whatever this is. On `createSharing()`, a retried acceptance replays
	 * as `ALREADY_APPLIED` only while both its invitation and its idempotency record are kept, and
	 * answers `INVITATION_UNAVAILABLE` once either is pruned; `createVersionedSharing()` replays from
	 * the idempotency record alone.
	 */
	readonly invitationRetentionMs: number;
}

/** Both kinds at their 30-day defaults: no `kinds` and no retention. */
export type PruneWithDefaultsInput = PruneSettledRecordsBase & {
	readonly kinds?: never;
	readonly idempotencyRetentionMs?: never;
	readonly invitationRetentionMs?: never;
};

/** Idempotency records only, at the given retention. */
export type PruneIdempotencyInput = PruneSettledRecordsBase &
	IdempotencyRetention & {
		readonly kinds: readonly ["idempotency"];
		readonly invitationRetentionMs?: never;
	};

/** Settled invitations only, at the given retention. */
export type PruneInvitationsInput = PruneSettledRecordsBase &
	InvitationRetention & {
		readonly kinds: readonly ["invitations"];
		readonly idempotencyRetentionMs?: never;
	};

/** Both kinds, each at its given retention. */
export type PruneBothInput = PruneSettledRecordsBase &
	IdempotencyRetention &
	InvitationRetention & {
		readonly kinds:
			| readonly ["idempotency", "invitations"]
			| readonly ["invitations", "idempotency"];
	};

/**
 * One bounded pruning pass over settled sharing records. Either pass neither `kinds` nor a
 * retention, and both kinds are pruned at their defaults (`DEFAULT_IDEMPOTENCY_RETENTION_MS` and
 * `DEFAULT_INVITATION_RETENTION_MS`, both 30 days), or name `kinds` and give a retention for each
 * named kind and no other. The type enforces this at compile time (with
 * `exactOptionalPropertyTypes`, an explicit `undefined` is refused too), and
 * `capturePruneSettledRecordsInput` enforces it at run time whatever the compiler settings.
 *
 * Pruning is maintenance, not a sharing operation. It runs no authorization, writes no audit event,
 * and does not bump any sharing revision, because it never changes who has access. Call it only
 * from trusted server code (a scheduled job or an operator script), never from a user request.
 */
export type PruneSettledRecordsInput =
	| PruneWithDefaultsInput
	| PruneIdempotencyInput
	| PruneInvitationsInput
	| PruneBothInput;

/**
 * The maintenance method the first-party memory, PostgreSQL, and SQLite adapters offer. It is not
 * part of `SharingAdapter`: the sharing module never calls it, and an adapter need not implement it.
 */
export interface SettledRecordPruner {
	/**
	 * Delete one bounded batch of settled records: idempotency records older than the idempotency
	 * retention and invitations consumed, revoked, or expired before the invitation retention. Run
	 * it from trusted maintenance code only, and loop until `exhausted`. See
	 * `PruneSettledRecordsInput` for what pruning changes for late retries.
	 */
	pruneSettledRecords(input: PruneSettledRecordsInput): Promise<PruneSettledRecordsResult>;
}

export interface PruneSettledRecordsResult {
	readonly deleted: { readonly idempotency: number; readonly invitations: number };
	/**
	 * True when every requested kind deleted fewer than `limit` rows, so nothing eligible remained
	 * when the call ran. Loop until it is true; a final call may delete nothing.
	 */
	readonly exhausted: boolean;
	/** The instants each requested kind was pruned before, read from the adapter's clock. */
	readonly cutoffs: { readonly idempotency?: Date; readonly invitations?: Date };
}

/** Largest `limit` one `pruneSettledRecords` call accepts. */
export const MAX_PRUNE_BATCH = 1_000;
/** Shortest idempotency retention accepted: one day. */
export const MIN_IDEMPOTENCY_RETENTION_MS = 86_400_000;
/** Shortest invitation retention accepted: one day. */
export const MIN_INVITATION_RETENTION_MS = 86_400_000;
/** Idempotency retention of a call that names neither `kinds` nor a retention: 30 days. */
export const DEFAULT_IDEMPOTENCY_RETENTION_MS = 30 * 86_400_000;
/** Invitation retention of a call that names neither `kinds` nor a retention: 30 days. */
export const DEFAULT_INVITATION_RETENTION_MS = 30 * 86_400_000;
/** Longest retention accepted: 100 years of 365 days, so every cutoff is a representable date. */
export const MAX_RETENTION_MS = 3_153_600_000_000;

/** A validated `PruneSettledRecordsInput`, captured once so getters cannot change it later. */
export interface PruneSettledRecordsRequest {
	/** `undefined` prunes every tenant. */
	readonly tenantId: string | undefined;
	/** `undefined` when idempotency records are not pruned in this call. */
	readonly idempotencyRetentionMs: number | undefined;
	/** `undefined` when invitations are not pruned in this call. */
	readonly invitationRetentionMs: number | undefined;
	readonly limit: number;
}

function retention(value: unknown, name: string): number | undefined {
	if (value === undefined) return undefined;
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < 0 ||
		value > MAX_RETENTION_MS
	) {
		throw new RetentionError(
			"INVALID_RETENTION",
			`${name} must be an integer number of milliseconds of at most ${MAX_RETENTION_MS}`,
		);
	}
	return value;
}

const OPTIONAL_KEYS: ReadonlySet<string> = new Set([
	"kinds",
	"idempotencyRetentionMs",
	"invitationRetentionMs",
]);

const INPUT_KEYS: ReadonlySet<string> = new Set([
	"scope",
	"kinds",
	"idempotencyRetentionMs",
	"invitationRetentionMs",
	"limit",
]);

/**
 * Read `kinds` once from a plain array's own data elements, never through its iterator or a
 * getter, so the list checked is the list used.
 */
function ownArrayElements(value: unknown): readonly unknown[] | undefined {
	try {
		if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (typeof length !== "number" || Reflect.ownKeys(descriptors).length !== length + 1) {
			return undefined;
		}
		const elements: unknown[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = descriptors[index];
			if (!descriptor || !("value" in descriptor)) return undefined;
			elements.push(descriptor.value);
		}
		return elements;
	} catch {
		return undefined;
	}
}

function requestedKinds(value: unknown): ReadonlySet<SettledRecordKind> {
	if (value === undefined) return new Set<SettledRecordKind>(["idempotency", "invitations"]);
	const kinds = new Set<SettledRecordKind>();
	const elements = ownArrayElements(value);
	if (!elements || elements.length < 1 || elements.length > 2) {
		throw new RetentionError(
			"INVALID_INPUT",
			'kinds must list "idempotency", "invitations", or both',
		);
	}
	for (const kind of elements) {
		if ((kind !== "idempotency" && kind !== "invitations") || kinds.has(kind)) {
			throw new RetentionError(
				"INVALID_INPUT",
				'kinds must list "idempotency", "invitations", or both, each once',
			);
		}
		kinds.add(kind);
	}
	return kinds;
}

/**
 * Validate and capture a pruning request before any storage call. Throws `RetentionError` for
 * anything it cannot answer exactly, so an invalid request never deletes a row.
 */
export function capturePruneSettledRecordsInput(input: unknown): PruneSettledRecordsRequest {
	const record = ownDataRecord(input);
	if (!record) {
		throw new RetentionError("INVALID_INPUT", "pruneSettledRecords input must be a plain object");
	}
	// Refuse an unknown key: with defaults, a misspelled retention would otherwise prune at the
	// default instead of failing.
	for (const key of Object.keys(record)) {
		// An optional key set to undefined is refused too: `idempotencyRetentionMs: config.missing`
		// would otherwise read as omitted and prune at the default.
		if (OPTIONAL_KEYS.has(key) && record[key] === undefined) {
			throw new RetentionError(
				"INVALID_INPUT",
				`pruneSettledRecords input key ${key} is undefined; omit it instead`,
			);
		}
		if (!INPUT_KEYS.has(key)) {
			throw new RetentionError(
				"INVALID_INPUT",
				`pruneSettledRecords input has an unknown key: ${key}`,
			);
		}
	}
	const scope = ownDataRecord(record.scope);
	const hasTenant = scope !== undefined && Object.hasOwn(scope, "tenantId");
	const hasAll = scope !== undefined && Object.hasOwn(scope, "allTenants");
	if (!scope || hasTenant === hasAll || Object.keys(scope).length !== 1) {
		throw new RetentionError(
			"INVALID_SCOPE",
			"scope must be exactly { tenantId } or { allTenants: true }",
		);
	}
	if (hasAll && scope.allTenants !== true) {
		throw new RetentionError("INVALID_SCOPE", "scope.allTenants must be true");
	}
	if (hasTenant && !validOpaqueId(scope.tenantId)) {
		throw new RetentionError("INVALID_SCOPE", "scope.tenantId must be a valid opaque ID");
	}
	const limit = record.limit;
	if (
		typeof limit !== "number" ||
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > MAX_PRUNE_BATCH
	) {
		throw new RetentionError(
			"INVALID_LIMIT",
			`limit must be an integer from 1 to ${MAX_PRUNE_BATCH}`,
		);
	}
	const supplied = {
		idempotency: retention(record.idempotencyRetentionMs, "idempotencyRetentionMs"),
		invitations: retention(record.invitationRetentionMs, "invitationRetentionMs"),
	};
	// A call that sets a retention must say which kinds it prunes, so one that means to change only
	// the idempotency window cannot also delete invitations at their default.
	if (
		record.kinds === undefined &&
		(supplied.idempotency !== undefined || supplied.invitations !== undefined)
	) {
		throw new RetentionError(
			"INVALID_INPUT",
			"name the kinds to prune whenever a retention is given",
		);
	}
	const kinds = requestedKinds(record.kinds);
	for (const kind of ["idempotency", "invitations"] as const) {
		if (supplied[kind] !== undefined && !kinds.has(kind)) {
			throw new RetentionError(
				"INVALID_RETENTION",
				`a retention for ${kind} was supplied, but kinds does not include it`,
			);
		}
	}
	// Named kinds each need their retention; only a call without kinds uses the defaults.
	for (const kind of record.kinds === undefined ? [] : kinds) {
		if (supplied[kind] === undefined) {
			throw new RetentionError(
				"INVALID_INPUT",
				`give a retention for every kind you name: ${kind} has none`,
			);
		}
	}
	const idempotencyRetentionMs = kinds.has("idempotency")
		? (supplied.idempotency ?? DEFAULT_IDEMPOTENCY_RETENTION_MS)
		: undefined;
	const invitationRetentionMs = kinds.has("invitations")
		? (supplied.invitations ?? DEFAULT_INVITATION_RETENTION_MS)
		: undefined;
	if (
		idempotencyRetentionMs !== undefined &&
		idempotencyRetentionMs < MIN_IDEMPOTENCY_RETENTION_MS
	) {
		throw new RetentionError(
			"RETENTION_TOO_SHORT",
			`idempotencyRetentionMs must be at least ${MIN_IDEMPOTENCY_RETENTION_MS}`,
		);
	}
	if (invitationRetentionMs !== undefined && invitationRetentionMs < MIN_INVITATION_RETENTION_MS) {
		throw new RetentionError(
			"RETENTION_TOO_SHORT",
			`invitationRetentionMs must be at least ${MIN_INVITATION_RETENTION_MS}`,
		);
	}
	return Object.freeze({
		tenantId: hasTenant ? (scope.tenantId as string) : undefined,
		idempotencyRetentionMs,
		invitationRetentionMs,
		limit,
	});
}

/** The cutoff instants for a captured request, measured back from `now` (epoch milliseconds). */
export function pruneCutoffs(
	request: PruneSettledRecordsRequest,
	now: number,
): { readonly idempotency?: Date; readonly invitations?: Date } {
	if (!Number.isFinite(now)) throw new RangeError("Sharing clock returned a non-finite time");
	return Object.freeze({
		...(request.idempotencyRetentionMs === undefined
			? {}
			: { idempotency: new Date(now - request.idempotencyRetentionMs) }),
		...(request.invitationRetentionMs === undefined
			? {}
			: { invitations: new Date(now - request.invitationRetentionMs) }),
	});
}

/** Assemble a result: exhausted when every pruned kind deleted fewer rows than the limit. */
export function pruneResult(
	request: PruneSettledRecordsRequest,
	cutoffs: PruneSettledRecordsResult["cutoffs"],
	deleted: { readonly idempotency: number; readonly invitations: number },
): PruneSettledRecordsResult {
	const exhausted =
		(cutoffs.idempotency === undefined || deleted.idempotency < request.limit) &&
		(cutoffs.invitations === undefined || deleted.invitations < request.limit);
	return Object.freeze({
		deleted: Object.freeze({ idempotency: deleted.idempotency, invitations: deleted.invitations }),
		exhausted,
		cutoffs,
	});
}

/**
 * Whether an invitation may be pruned at `cutoff`: it was consumed, revoked, or expired strictly
 * before `cutoff`. Every adapter applies this same rule in its own query language.
 */
export function invitationSettledBefore(invitation: SharingInvitation, cutoff: Date): boolean {
	const at = cutoff.getTime();
	return (
		(invitation.consumedAt !== undefined && invitation.consumedAt.getTime() < at) ||
		(invitation.revokedAt !== undefined && invitation.revokedAt.getTime() < at) ||
		invitation.expiresAt.getTime() < at
	);
}
