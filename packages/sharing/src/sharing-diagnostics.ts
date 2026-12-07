import type { InspectionError, InspectionResult } from "./inspection-types.js";
import { createObserverDispatcher, saturatingAdd } from "./observer-dispatcher.js";
import {
	captureDiagnosticClock,
	captureDiagnosticsOptions,
	measureSince,
	observeSettlement,
	ownDataValue,
	readDiagnosticClock,
	zeroCounts,
} from "./operational-diagnostics.js";
import type {
	AccessDescriptionResult,
	AuditHistoryResult,
	ResourcePermissionsResult,
	SharingDecision,
	SharingMutationResult,
} from "./types.js";

/** The public `TenantSharing` operations. Fixed: never a resource type, action, role or query name. */
export type SharingOperationName =
	| "authorize"
	| "execute"
	| "listAccessible"
	| "listAccess"
	| "describeAccess"
	| "permissions"
	| "auditHistory"
	| "explain";

/**
 * How a public operation ended, as an operational category. `allowed` and `denied` exist only for
 * `authorize`. `refused` and `unavailable` are returned results, never exceptions. `unknown` is a
 * returned value this build does not recognise: it is neither an allow nor a deny. `rejected` means
 * the call threw or its promise rejected; the exception is never inspected or converted.
 */
export type SharingResultClass =
	| "allowed"
	| "denied"
	| "succeeded"
	| "refused"
	| "unavailable"
	| "page"
	| "unknown"
	| "rejected";

/** Every public result code this build knows, by operation. */
export type SharingResultCode =
	| SharingDecision["code"]
	| SharingMutationResult["code"]
	| AccessDescriptionResult["code"]
	| ResourcePermissionsResult["code"]
	| AuditHistoryResult["code"]
	| InspectionResult["code"];

/** One settled public operation call. */
export interface SharingOperationObservation {
	readonly type: "operation";
	/** Local ordinal of this observation in this factory; gaps mean dropped observations. */
	readonly sequence: number;
	readonly operation: SharingOperationName;
	readonly settlement: "returned" | "rejected";
	readonly result: SharingResultClass;
	/** A known code, `"unknown"` for an unrecognised returned value, `null` for a page or rejection. */
	readonly code: SharingResultCode | "unknown" | null;
	/** Diagnostic monotonic clock only; never the sharing clock. Not a performance bound. */
	readonly timing: "measured" | "unavailable";
	/** Finite and nonnegative when measured; `null` when unavailable. */
	readonly durationMs: number | null;
}

/**
 * An intermediate mutation retry event inside one `execute` call, never a final result. `scheduled`:
 * a revision conflict led to another attempt (its backoff pause is next). `backoff-failed`: that
 * pause threw or rejected; `execute` rejects with the same exception. `exhausted`: every configured
 * attempt conflicted; `execute` then returns `CONFLICT`.
 */
export interface SharingRetryObservation {
	readonly type: "retry";
	readonly sequence: number;
	readonly operation: "mutationRetry";
	readonly reason: "revision-conflict";
	readonly phase: "scheduled" | "backoff-failed" | "exhausted";
	/** The 1-based retry number; for `exhausted`, the configured number of retries. */
	readonly retry: number;
}

/**
 * How one bounded candidate scan inside a listing page ended. `exhausted`: the adapter reported no
 * further candidates and every offered one was examined. `filled`: the page limit was reached.
 * `scan-cap`: the per-page examination cap was reached. `partial`: the scan stopped without
 * either (for example an empty non-exhausted adapter page). `aborted`: the scan threw; its counts
 * are what was examined before the failure, and nothing was returned from it. Only `exhausted`
 * claims completeness, and only for this scan.
 */
export type SharingScanStatus = "exhausted" | "filled" | "scan-cap" | "partial" | "aborted";
export type SharingScanListing = "listAccessible" | "listAccess";

/** An intermediate scan event inside one listing call; a strict page may scan more than once. */
export interface SharingScanObservation {
	readonly type: "scan";
	readonly sequence: number;
	readonly operation: "candidateScan";
	readonly listing: SharingScanListing;
	readonly status: SharingScanStatus;
	/** Candidates examined, exactly. */
	readonly scanned: number;
	/** Candidates the evaluator kept. On `aborted`, kept before the failure and never returned. */
	readonly matched: number;
	/** Adapter candidate pages requested. */
	readonly pages: number;
}

/**
 * Redacted: fixed enums and bounded counts only. Never tenant, actor, resource, role, action or
 * query names, IDs, tokens, cursors, revisions, policy versions or digests, decisions, traces,
 * context, facts, returned records or exception text.
 */
export type SharingObservation =
	| SharingOperationObservation
	| SharingRetryObservation
	| SharingScanObservation;

/**
 * Diagnostics only; nothing awaits it or uses its result. Called as a plain function (`this` is
 * undefined) from a later timer turn, one call at a time. It must return or yield promptly: the
 * timeout only reports a slow call and cannot cancel it, and nothing in the same process can
 * preempt synchronous CPU work. Calls it makes into the same instance are recorded and queued,
 * never delivered recursively.
 */
export type SharingObserver = (observation: SharingObservation) => void | PromiseLike<void>;

/** Exactly these keys, as data properties; `null`, accessors and unknown keys are rejected. */
export interface SharingDiagnosticsOptions {
	/** Optional. Without it the instance only counts, for `diagnostics()`. */
	readonly observe?: SharingObserver;
	/** Observations held while the observer is busy. Integer 1–1024; default 64. Oldest drops first. */
	readonly queueLimit?: number;
	/** Wait before an observer call counts as timed out. Integer 1–60000; default 1000. Reporting only. */
	readonly observerTimeoutMs?: number;
}

export interface SharingScanTotals {
	readonly scans: Readonly<Record<SharingScanStatus, number>>;
	readonly scanned: number;
	readonly matched: number;
	readonly pages: number;
}

/**
 * Factory-local, read-only snapshot of this one instance in this process. Not global or production
 * health, not an authorization or admission input, and no proof of reachability, current
 * permission, completeness or absence of backlog. Counts saturate at `Number.MAX_SAFE_INTEGER`.
 */
export interface SharingDiagnostics {
	readonly scope: "factory-local";
	/** False when the instance was created without `diagnostics`; every count then stays 0. */
	readonly enabled: boolean;
	readonly operations: Readonly<
		Record<SharingOperationName, Readonly<Record<SharingResultClass, number>>>
	>;
	readonly mutationRetries: {
		readonly scheduled: number;
		readonly backoffFailed: number;
		readonly exhausted: number;
	};
	readonly candidateScans: Readonly<Record<SharingScanListing, SharingScanTotals>>;
	/** Operations whose duration could not be measured. */
	readonly timingUnavailable: number;
	/** Observer delivery; `disabled` without an observer. These are observer faults, not results. */
	readonly observation: {
		readonly status: "disabled" | "healthy" | "degraded" | "stalled";
		readonly queueLimit: number;
		readonly queued: number;
		readonly outstanding: 0 | 1;
		readonly completed: number;
		readonly failed: number;
		readonly timedOut: number;
		readonly dropped: number;
	};
}

/** A sharing instance with its factory-local diagnostics snapshot. */
export interface SharingDiagnosticsSource {
	/** Synchronous and side-effect free; never calls the observer. */
	diagnostics(): SharingDiagnostics;
}

const OPERATIONS: readonly SharingOperationName[] = [
	"authorize",
	"execute",
	"listAccessible",
	"listAccess",
	"describeAccess",
	"permissions",
	"auditHistory",
	"explain",
];
const CLASSES: readonly SharingResultClass[] = [
	"allowed",
	"denied",
	"succeeded",
	"refused",
	"unavailable",
	"page",
	"unknown",
	"rejected",
];
const SCAN_STATUSES: readonly SharingScanStatus[] = [
	"exhausted",
	"filled",
	"scan-cap",
	"partial",
	"aborted",
];
const LISTINGS: readonly SharingScanListing[] = ["listAccessible", "listAccess"];

type FailureCode<T> = Extract<T, { ok: false }> extends { code: infer C } ? C : never;
type SuccessCode<T> = Extract<T, { ok: true }> extends { code: infer C } ? C : never;

// Compile-time exhaustive: adding a public code without classifying it here fails the build.
const DENY_CODES = Object.freeze({
	NOT_FOUND_OR_DENIED: true,
	FORBIDDEN: true,
} satisfies Record<Extract<SharingDecision, { allowed: false }>["code"], true>);
const MUTATION_SUCCESS = Object.freeze({
	APPLIED: true,
	ALREADY_APPLIED: true,
} satisfies Record<SuccessCode<SharingMutationResult>, true>);
const MUTATION_FAILURE = Object.freeze({
	NOT_FOUND_OR_DENIED: "refused",
	FORBIDDEN: "refused",
	NOT_TENANT_MEMBER: "refused",
	ROLE_NOT_ALLOWED: "refused",
	SELF_PROMOTION: "refused",
	OWNER_TRANSFER_REQUIRED: "refused",
	GROUP_CANNOT_OWN: "refused",
	MEMBER_ALREADY_EXISTS: "refused",
	INVITATION_EXPIRED: "refused",
	INVITATION_RECIPIENT_INVALID: "refused",
	INVITATION_UNAVAILABLE: "refused",
	INVITATION_RECIPIENT_MISMATCH: "refused",
	MEMBERSHIP_EXPIRY_INVALID: "refused",
	CONFLICT: "refused",
	SHARING_REVISION_CHANGED: "refused",
	POLICY_GENERATION_CHANGED: "refused",
	TENANT_ROLES_CHANGED: "refused",
	POLICY_UNAVAILABLE: "unavailable",
	HIERARCHY_UNAVAILABLE: "unavailable",
	DELEGATION_UNAVAILABLE: "unavailable",
	INHERITED_SCOPE_UNSUPPORTED: "refused",
	GOVERNANCE_REQUIRED: "refused",
} as const satisfies Record<FailureCode<SharingMutationResult>, "refused" | "unavailable">);
const INSPECTION_FAILURE = Object.freeze({
	INVALID_REQUEST: "refused",
	INSPECTION_DISABLED: "refused",
	NOT_FOUND_OR_DENIED: "refused",
	TARGET_UNAVAILABLE: "refused",
	RATE_LIMITED: "unavailable",
	INSPECTION_UNAVAILABLE: "unavailable",
} as const satisfies Record<InspectionError, "refused" | "unavailable">);

interface ResultTable {
	readonly success: Readonly<Record<string, true>>;
	readonly failure: Readonly<Record<string, "refused" | "unavailable">>;
}
const READ_FAILURE = Object.freeze({ NOT_FOUND_OR_DENIED: "refused" } as const);
const TABLES: Readonly<Record<string, ResultTable>> = Object.freeze({
	execute: { success: MUTATION_SUCCESS, failure: MUTATION_FAILURE },
	describeAccess: {
		success: { DESCRIBED: true } satisfies Record<SuccessCode<AccessDescriptionResult>, true>,
		failure: READ_FAILURE satisfies Record<FailureCode<AccessDescriptionResult>, "refused">,
	},
	permissions: {
		success: { EVALUATED: true } satisfies Record<SuccessCode<ResourcePermissionsResult>, true>,
		failure: READ_FAILURE satisfies Record<FailureCode<ResourcePermissionsResult>, "refused">,
	},
	auditHistory: {
		success: { LISTED: true } satisfies Record<SuccessCode<AuditHistoryResult>, true>,
		failure: READ_FAILURE satisfies Record<FailureCode<AuditHistoryResult>, "refused">,
	},
	explain: {
		success: { EXPLAINED: true } satisfies Record<SuccessCode<InspectionResult>, true>,
		failure: INSPECTION_FAILURE,
	},
});

const UNKNOWN = Object.freeze({ result: "unknown", code: "unknown" } as const);

/**
 * Map a returned value to a fixed class and known code. Reads only own data descriptors (`allowed`,
 * `ok`, `code`, `resources`, `exhausted`); never a getter, never record contents. Anything not
 * recognised is `unknown`, never an allow or a deny.
 */
export function classifySharingResult(
	operation: SharingOperationName,
	value: unknown,
): { readonly result: SharingResultClass; readonly code: SharingResultCode | "unknown" | null } {
	if (operation === "listAccessible" || operation === "listAccess") {
		const resources = ownDataValue(value, "resources");
		const exhausted = ownDataValue(value, "exhausted");
		return Array.isArray(resources) && typeof exhausted === "boolean"
			? { result: "page", code: null }
			: UNKNOWN;
	}
	const code = ownDataValue(value, "code");
	if (typeof code !== "string") return UNKNOWN;
	if (operation === "authorize") {
		const allowed = ownDataValue(value, "allowed");
		if (allowed === true && code === "ALLOWED") return { result: "allowed", code };
		if (allowed === false && Object.hasOwn(DENY_CODES, code))
			return { result: "denied", code: code as SharingResultCode };
		return UNKNOWN;
	}
	const table = TABLES[operation];
	const ok = ownDataValue(value, "ok");
	if (!table) return UNKNOWN;
	if (ok === true && Object.hasOwn(table.success, code))
		return { result: "succeeded", code: code as SharingResultCode };
	if (ok === false && Object.hasOwn(table.failure, code))
		return {
			result: table.failure[code] as "refused" | "unavailable",
			code: code as SharingResultCode,
		};
	return UNKNOWN;
}

/** @internal The intermediate-event half, carried on runtimes; every method catches its own faults. */
export interface SharingDiagnosticsSink {
	retry(phase: SharingRetryObservation["phase"], retry: number): void;
	scan(
		listing: SharingScanListing,
		stats: { readonly status: SharingScanStatus; scanned: number; matched: number; pages: number },
	): void;
}

/** @internal One per factory, shared by every runtime, version and tenant of that factory. */
export interface SharingDiagnosticsRecorder extends SharingDiagnosticsSink {
	operation<T>(operation: SharingOperationName, call: () => T): T;
	snapshot(): SharingDiagnostics;
}

const count = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value))
		: 0;

/** @internal Validate and capture `diagnostics`; undefined when omitted. */
export function createSharingDiagnosticsRecorder(
	options: unknown,
): SharingDiagnosticsRecorder | undefined {
	const captured = captureDiagnosticsOptions<SharingObservation>(
		options,
		"Invalid sharing diagnostics options",
	);
	if (!captured) return undefined;
	const now = captureDiagnosticClock();
	const dispatcher = createObserverDispatcher<SharingObservation>(captured.dispatch, now);
	const operations = Object.fromEntries(
		OPERATIONS.map((operation) => [operation, zeroCounts(CLASSES)]),
	) as Record<SharingOperationName, Record<SharingResultClass, number>>;
	const retries = { scheduled: 0, backoffFailed: 0, exhausted: 0 };
	const scans = Object.fromEntries(
		LISTINGS.map((listing) => [
			listing,
			{ scans: zeroCounts(SCAN_STATUSES), scanned: 0, matched: 0, pages: 0 },
		]),
	) as Record<
		SharingScanListing,
		{ scans: Record<SharingScanStatus, number>; scanned: number; matched: number; pages: number }
	>;
	let timingUnavailable = 0;
	let sequence = 0;
	const next = () => {
		sequence = saturatingAdd(sequence, 1);
		return sequence;
	};
	const recorder: SharingDiagnosticsRecorder = {
		operation<T>(operation: SharingOperationName, call: () => T): T {
			const started = readDiagnosticClock(now);
			return observeSettlement(call, (settlement, value) => {
				const timing = measureSince(now, started);
				const { result, code } =
					settlement === "rejected"
						? { result: "rejected" as const, code: null }
						: classifySharingResult(operation, value);
				const totals = operations[operation];
				totals[result] = saturatingAdd(totals[result], 1);
				if (timing.timing === "unavailable")
					timingUnavailable = saturatingAdd(timingUnavailable, 1);
				dispatcher.enqueue(
					Object.freeze({
						type: "operation",
						sequence: next(),
						operation,
						settlement,
						result,
						code,
						...timing,
					}),
				);
			});
		},
		retry(phase, retry) {
			try {
				const key = phase === "backoff-failed" ? "backoffFailed" : phase;
				retries[key] = saturatingAdd(retries[key], 1);
				dispatcher.enqueue(
					Object.freeze({
						type: "retry",
						sequence: next(),
						operation: "mutationRetry",
						reason: "revision-conflict",
						phase,
						retry: count(retry),
					}),
				);
			} catch {
				/* Never reaches the mutation. */
			}
		},
		scan(listing, stats) {
			try {
				const totals = scans[listing];
				const scanned = count(stats.scanned);
				const matched = count(stats.matched);
				const pages = count(stats.pages);
				totals.scans[stats.status] = saturatingAdd(totals.scans[stats.status], 1);
				totals.scanned = saturatingAdd(totals.scanned, scanned);
				totals.matched = saturatingAdd(totals.matched, matched);
				totals.pages = saturatingAdd(totals.pages, pages);
				dispatcher.enqueue(
					Object.freeze({
						type: "scan",
						sequence: next(),
						operation: "candidateScan",
						listing,
						status: stats.status,
						scanned,
						matched,
						pages,
					}),
				);
			} catch {
				/* Never reaches the listing. */
			}
		},
		snapshot: () =>
			snapshotOf(true, operations, retries, scans, timingUnavailable, dispatcher.state()),
	};
	return Object.freeze(recorder);
}

function snapshotOf(
	enabled: boolean,
	operations: Record<SharingOperationName, Record<SharingResultClass, number>>,
	retries: { scheduled: number; backoffFailed: number; exhausted: number },
	scans: Record<
		SharingScanListing,
		{ scans: Record<SharingScanStatus, number>; scanned: number; matched: number; pages: number }
	>,
	timingUnavailable: number,
	observation: SharingDiagnostics["observation"],
): SharingDiagnostics {
	return Object.freeze({
		scope: "factory-local",
		enabled,
		operations: Object.freeze(
			Object.fromEntries(
				OPERATIONS.map((operation) => [operation, Object.freeze({ ...operations[operation] })]),
			) as SharingDiagnostics["operations"],
		),
		mutationRetries: Object.freeze({ ...retries }),
		candidateScans: Object.freeze(
			Object.fromEntries(
				LISTINGS.map((listing) => [
					listing,
					Object.freeze({
						...scans[listing],
						scans: Object.freeze({ ...scans[listing].scans }),
					}),
				]),
			) as SharingDiagnostics["candidateScans"],
		),
		timingUnavailable,
		observation,
	});
}

/** The snapshot of an instance created without `diagnostics`: disabled, every count 0. */
export function disabledSharingDiagnostics(): SharingDiagnostics {
	return snapshotOf(
		false,
		Object.fromEntries(OPERATIONS.map((operation) => [operation, zeroCounts(CLASSES)])) as Record<
			SharingOperationName,
			Record<SharingResultClass, number>
		>,
		{ scheduled: 0, backoffFailed: 0, exhausted: 0 },
		Object.fromEntries(
			LISTINGS.map((listing) => [
				listing,
				{ scans: zeroCounts(SCAN_STATUSES), scanned: 0, matched: 0, pages: 0 },
			]),
		) as Record<
			SharingScanListing,
			{ scans: Record<SharingScanStatus, number>; scanned: number; matched: number; pages: number }
		>,
		0,
		Object.freeze({
			status: "disabled",
			queueLimit: 0,
			queued: 0,
			outstanding: 0,
			completed: 0,
			failed: 0,
			timedOut: 0,
			dropped: 0,
		}),
	);
}
