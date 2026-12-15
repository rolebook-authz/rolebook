/**
 * Strict listing page sessions (ROLEBOOK-33): the backend-neutral half of
 * `SharingAdapter.runConsistentPage`, shared by the first-party adapters. A backend supplies one
 * snapshot session per page (`PageBackendSession`); this module owns everything that must not
 * differ between backends:
 *
 * - the finite, enforced deadline (a real timer closes the page, aborts the backend session and
 *   answers `session_expired` even if the callback stalls) and the concurrent-page slot, which
 *   stays charged until the backend's resources have really settled;
 * - the page object: sequential reads only, tenant- and projection-checked, unusable once the
 *   callback settled or the session closed;
 * - identity evidence: an in-snapshot local projection or synchronous capture, or an external
 *   bracket (one resolution before the snapshot opens and one after the page was read, same
 *   epoch, revision and complete principal). Principals are captured once without running their
 *   code and must be strictly fingerprintable; malformed evidence is unavailable, a valid
 *   ineligible principal is an ordinary empty page;
 * - the seal input: every identity expiry, judged at `evaluatedAt` or bracketed; the backend adds
 *   every live projected membership expiry of every examined resource and checks all of them
 *   against one advancing database (or adapter) clock.
 *
 * Provider kits also recheck the committed actor projection before returning a page. Never imported by user code; first-party
 * adapters reach it through `@rolebook/sharing/internal/transaction-runtime`.
 */
import { prepareAssignments, type ResourceRef } from "@rolebook/core";
import { assertFlatBoundSnapshot } from "./access.js";
import { ownDataRecord, validOpaqueId } from "./commands.js";
import type {
	AccessListingUnavailableReason,
	ConsistentPage,
	ConsistentPageInput,
	PagePolicyState,
} from "./consistent-page-types.js";
import { ConsistencyUnavailableError } from "./decision-metadata.js";
import { AccessListingUnavailableError } from "./errors.js";
import { captureRepresentable } from "./fingerprint.js";
import {
	type HierarchyReadRuntime,
	inheritedEvidence,
	pageInheritance,
	registerPageInheritance,
} from "./hierarchy-runtime.js";
import { isHierarchyUnavailableError } from "./hierarchy-structure.js";
import { synchronizedProjectionSources } from "./internal/projection-sources.js";
import {
	bindPageScope,
	clearPageScope,
	MembershipBridgeError,
	type MembershipScope,
	scopeFor,
} from "./membership-bridge.js";
import { strictId } from "./named-query-registry.js";
import type { PolicyStore } from "./policy-store.js";
import { captureRef, captureRequestingPrincipals, sameRef } from "./refs.js";
import type {
	SharingAccessSnapshot,
	SharingAdapter,
	TenantIdentityAdapter,
	TenantPrincipal,
} from "./types.js";
import { MAX_ACCESS_BATCH_SIZE, MAX_CANDIDATE_HINT_SIZE, MAX_GROUP_PRINCIPALS } from "./types.js";

/** Bound for the density check of `authorizationFacts`; the facts themselves are not limited here. */
const MAX_AUTHORIZATION_FACTS = 2 ** 32 - 1;

export const CONSISTENT_PAGE_LIMITS = Object.freeze({
	/**
	 * Whole-page lifetime in milliseconds, from before the first evidence read until the seal. It
	 * bounds duration only: a page that cannot finish inside it is unavailable, never truncated.
	 * The SQLite query lease caps a lease at the same 2,000 ms.
	 */
	deadlineMs: 2_000,
	/** Concurrent strict pages per tenant on an adapter; one more is `snapshot_unavailable`. */
	maxConcurrentPages: 32,
	/** Total concurrent strict pages across all tenants on one adapter; one more is `snapshot_unavailable`. */
	maxConcurrentPagesPerAdapter: 256,
	/** Identity expiry dependencies one resolution may carry. */
	maxExpiryDependencies: 1_024,
});

export function pageUnavailable(reason: AccessListingUnavailableReason): never {
	throw new AccessListingUnavailableError(reason);
}

/** The validated `ConsistentPageInput` a backend sees. */
export interface CapturedPageInput {
	readonly tenantId: string;
	readonly subject: ResourceRef;
	readonly identity: TenantIdentityAdapter;
	readonly policyStore?: PolicyStore;
}

/** How the backend proved the actor's identity inside its snapshot, before validation. */
export type SnapshotIdentity =
	/** A `QueryIdentityResolver` resolution read through the snapshot transaction. */
	| { readonly kind: "projection"; readonly resolution: unknown }
	/** A synchronous `capturePagePrincipal` answer taken in the snapshot's JavaScript turn. */
	| { readonly kind: "capture"; readonly snapshot: unknown };

export interface PageDeadline {
	/** Whole milliseconds left; 0 once the page expired. */
	remainingMs(): number;
	/** Aborted when the page's deadline fires. */
	readonly signal: AbortSignal;
}

/** Alternate sources for complete reads. Never passed as hints to a general listing adapter. */
export interface AuthorizedKeySelection {
	readonly directMembershipOnly: boolean;
	readonly resourceIds?: readonly string[];
}

export type KeyCandidateReader = (
	request: Parameters<SharingAdapter["listCandidates"]>[0],
	selection: AuthorizedKeySelection | undefined,
) => ReturnType<SharingAdapter["listCandidates"]>;

// Keep the narrower source private to the open page. An adapter that cannot prove the
// requested selection must never silently use the ordinary candidate scan.
const keySources = new WeakMap<ConsistentPage, KeyCandidateReader>();

export function keyCandidateReader(page: ConsistentPage): KeyCandidateReader | undefined {
	return keySources.get(page);
}

export interface PageBackendSession {
	readonly listKeyCandidates?: KeyCandidateReader;
	/** Bind driver-specific reads to this exact page. The disposer runs before sealing. */
	bindPage?(page: ConsistentPage): () => void;
	/** Replace external team hints with the directory lineage used by this snapshot's SQL. */
	qualifyBracketedPrincipal?(principal: TenantPrincipal): Promise<TenantPrincipal>;
	/**
	 * Open the snapshot. `evaluatedAt` must be a backend-clock instant captured no later than the
	 * snapshot point. Returns the actor's in-snapshot identity when the plan asked for it, and the
	 * in-snapshot policy state exactly when the input named a policy store.
	 */
	begin(): Promise<{
		readonly evaluatedAt: string;
		readonly identity?: SnapshotIdentity;
		readonly policyState?: PagePolicyState;
		/**
		 * The adapter's own eligibility fence refused the actor in this snapshot: a valid ineligible
		 * principal (an empty page), whatever the identity evidence says.
		 */
		readonly actorIneligible?: boolean;
		/**
		 * SQL backends: the adapter's own tenant eligibility authority, read in this snapshot as
		 * `{ eligible, expiryDependencies }` evidence judged at `evaluatedAt` (validated here). Only
		 * `eligible: true` keeps the actor eligible; every dependency is sealed like an identity
		 * expiry, so storage eligibility that changes before the seal refuses the page. Malformed
		 * evidence is `identity_evidence_missing`.
		 */
		readonly eligibility?: unknown;
		/**
		 * Membership-bound backends: the verified scope (deployment, restore epoch, tenant counter and
		 * the actor's generation) the kit's page resolver recorded in this snapshot for exactly this
		 * tenant and actor. Bound to the page object privately; never page data.
		 */
		readonly boundScope?: unknown;
	}>;
	listCandidates(
		input: Parameters<SharingAdapter["listCandidates"]>[0],
	): ReturnType<SharingAdapter["listCandidates"]>;
	/** Every requested ID, projected and live at `evaluatedAt`, or throw. Records the seal set. */
	hydrate(input: {
		readonly tenantId: string;
		readonly resourceIds: readonly string[];
		readonly principals: readonly ResourceRef[];
		readonly evaluatedAt: string;
		/** The evaluating runtime (versioned): an enrolled tenant hydrates from the hierarchy. */
		readonly hierarchy?: HierarchyReadRuntime;
	}): Promise<readonly SharingAccessSnapshot[]>;
	/**
	 * Read one advancing clock once and judge: `session_expired` unless it is inside
	 * `[evaluatedAt, evaluatedAt + maxLifetimeMs)`, else `expiry_crossed` when a `judged` instant
	 * lies in `(evaluatedAt, clock]`, a `bracketed` instant is `<= clock`, or a live projected
	 * membership expiry of an examined resource is `<= clock`.
	 */
	seal(input: {
		readonly judged: readonly string[];
		readonly bracketed: readonly string[];
		readonly maxLifetimeMs: number;
	}): Promise<"sealed" | "session_expired" | "expiry_crossed">;
	commit(): Promise<void>;
	/** Idempotent; never throws for an already-ended session. */
	abort(): void;
	/** Resolves once every backend resource (connection, worker lease) is released or discarded. */
	readonly settled: Promise<void>;
}

export interface PageBackend {
	/**
	 * Synchronous, no I/O: whether this backend can read a strict page for `input`. Throw
	 * `pageUnavailable("capability_missing" | "identity_evidence_missing" |
	 * "policy_evidence_missing")` otherwise. `identityInSnapshot` is true when the backend itself
	 * proves `input.identity` inside its snapshot; otherwise the identity must offer bracketed
	 * evidence.
	 */
	prepare(input: CapturedPageInput): { readonly identityInSnapshot: boolean };
	open(input: CapturedPageInput, deadline: PageDeadline): PageBackendSession;
	/**
	 * Raw routing before a BRACKETED (generic) identity is resolved: a first-party backend refuses
	 * an enrolled tenant here (`HIERARCHY_UNAVAILABLE`), so no *callable* generic resolver is invoked
	 * before routing. It resolves no identity and decides nothing for a flat tenant.
	 *
	 * Precedence exception (intentional, static): the runner first checks, without I/O and without
	 * calling it, that `identity.resolvePagePrincipal` is a function — the legacy generic-bracket
	 * capability precondition. When it is missing or not callable on a backend that does NOT prove
	 * identity in its snapshot (an unconfigured adapter), the page answers
	 * `ACCESS_LISTING_UNAVAILABLE(identity_evidence_missing)` before this route runs, even for an
	 * enrolled tenant. That is not hierarchy error precedence; it grants nothing and accepts no
	 * generic identity fact. A configured hierarchy backend (`identityInSnapshot: true`) never reads
	 * the method at all.
	 */
	routeBeforeBracket?(
		input: CapturedPageInput,
		deadline: PageDeadline,
	): Promise<void> | { readonly result: Promise<void>; readonly settled: Promise<void> };
	/** Map a backend error to a reason; `undefined` propagates it unchanged. */
	classify?(error: unknown): AccessListingUnavailableReason | undefined;
	/** Whether dependency instants may carry six fractional digits (PostgreSQL), compared in SQL. */
	readonly microsecondInstants: boolean;
}

const MILLISECOND_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MICROSECOND_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}(?:\d{3})?Z$/;

/** Whether `value` is an exact ISO 8601 UTC millisecond instant `Date#toISOString` produces. */
export function exactInstant(value: unknown): value is string {
	if (typeof value !== "string" || !MILLISECOND_INSTANT.test(value) || value.startsWith("0000-"))
		return false;
	const at = Date.parse(value);
	return Number.isSafeInteger(at) && new Date(at).toISOString() === value;
}

function dependencyInstant(value: unknown, microseconds: boolean): string {
	if (typeof value !== "string") return pageUnavailable("identity_evidence_missing");
	if (microseconds && MICROSECOND_INSTANT.test(value) && value.length === 27) {
		if (!exactInstant(`${value.slice(0, 23)}Z`)) pageUnavailable("identity_evidence_missing");
		return value;
	}
	if (!exactInstant(value)) pageUnavailable("identity_evidence_missing");
	return value;
}

/** A dense array of at most `max` own data elements, read without running accessors. */
function denseArray(value: unknown, max: number): readonly unknown[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (!Number.isSafeInteger(length) || length < 0 || length > max) return undefined;
	const items: unknown[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor)) return undefined;
		items.push(descriptor.value);
	}
	return items;
}

/** Snapshot all caller input before the first await. An empty selection stays empty. */
export function captureKeySelection(
	request: Readonly<Record<string, unknown>>,
): AuthorizedKeySelection | undefined {
	const direct = request.directMembershipOnly;
	if (Object.hasOwn(request, "directMembershipOnly") && typeof direct !== "boolean")
		throw new TypeError("directMembershipOnly must be a boolean");
	if (!Object.hasOwn(request, "resourceIds"))
		return direct === true ? Object.freeze({ directMembershipOnly: true }) : undefined;
	const ids = denseArray(request.resourceIds, MAX_ACCESS_BATCH_SIZE);
	if (!ids || !ids.every(strictId))
		throw new RangeError(`resourceIds must contain at most ${MAX_ACCESS_BATCH_SIZE} valid IDs`);
	return Object.freeze({
		directMembershipOnly: direct === true,
		resourceIds: Object.freeze([...new Set(ids)]),
	});
}

function dependencies(value: unknown, microseconds: boolean): readonly string[] {
	const items = denseArray(value, CONSISTENT_PAGE_LIMITS.maxExpiryDependencies);
	if (!items) return pageUnavailable("identity_evidence_missing");
	return Object.freeze(items.map((item) => dependencyInstant(item, microseconds)));
}

/**
 * Validate a principal that `captureRepresentable` already copied (plain data only, so reading it
 * runs no code). Structure is checked whatever the eligibility: it must name the requested subject
 * in this tenant, with a boolean eligibility, a structurally valid assignment collection, valid
 * group references and well-typed optional facts and attributes. Anything else is malformed
 * evidence, never an empty page. A well-formed ineligible principal (including an eligible group
 * named as actor, which listing treats as ineligible) is returned for an ordinary empty page.
 */
function validatePrincipal(
	value: unknown,
	input: Pick<CapturedPageInput, "tenantId" | "subject">,
): TenantPrincipal {
	const record = ownDataRecord(value);
	const resolvedSubject = captureRef(record?.subject);
	const tenantScope = captureRef(record?.tenantScope);
	const assignments = record?.assignments;
	const groups = record?.groups;
	const facts = record?.authorizationFacts;
	const attributes = record?.attributes;
	const group = record?.group;
	if (
		!record ||
		typeof record.eligible !== "boolean" ||
		!resolvedSubject ||
		!sameRef(resolvedSubject, input.subject) ||
		!tenantScope ||
		tenantScope.id !== input.tenantId ||
		!Array.isArray(assignments) ||
		// Core validates at most MAX_CANDIDATE_HINT_SIZE assignments at once; an oversized collection
		// (the listing's own TOO_MANY_ASSIGNMENTS answer for an eligible actor) is validated in
		// chunks, so its size never hides a malformed entry.
		!validAssignmentChunks(assignments) ||
		// Dense: `every` skips holes, and a hole the listing later drops would silently shrink the
		// principal into an empty page.
		(groups !== undefined &&
			!denseArray(groups, MAX_GROUP_PRINCIPALS)?.every((entry) => {
				const ref = captureRef(entry);
				return !!ref && !sameRef(ref, input.subject);
			})) ||
		(facts !== undefined && !denseArray(facts, MAX_AUTHORIZATION_FACTS)) ||
		(attributes !== undefined &&
			(attributes === null || typeof attributes !== "object" || Array.isArray(attributes))) ||
		(group !== undefined && typeof group !== "boolean")
	)
		return pageUnavailable("identity_evidence_missing");
	return value as TenantPrincipal;
}

/** Every assignment structurally valid to Core, in chunks of Core's own bound; dense. */
function validAssignmentChunks(assignments: readonly unknown[]): boolean {
	const length = Object.getOwnPropertyDescriptor(assignments, "length")?.value;
	if (!Number.isSafeInteger(length)) return false;
	if (length === 0) return prepareAssignments(assignments) !== undefined;
	for (let start = 0; start < length; start += MAX_CANDIDATE_HINT_SIZE) {
		const chunk = denseArray(
			Array.prototype.slice.call(assignments, start, start + MAX_CANDIDATE_HINT_SIZE),
			MAX_CANDIDATE_HINT_SIZE,
		);
		if (!chunk || prepareAssignments(chunk) === undefined) return false;
	}
	return true;
}

const REVISION_DOMAINS = new Set(["identityProjection", "groupMembership"]);

/**
 * Validate an in-snapshot identity: a complete local projection or a synchronous capture. The
 * whole envelope is captured first, so no proxy trap or getter of it, its revisions or its
 * dependencies runs while it is inspected.
 */
export function captureSnapshotIdentity(
	identity: SnapshotIdentity | undefined,
	input: Pick<CapturedPageInput, "tenantId" | "subject">,
	microseconds: boolean,
): { readonly principal: TenantPrincipal; readonly judged: readonly string[] } {
	if (!identity) return pageUnavailable("identity_evidence_missing");
	const captured = captureRepresentable(
		identity.kind === "projection" ? identity.resolution : identity.snapshot,
	);
	if (!captured) return pageUnavailable("unrepresentable_identity");
	const raw = ownDataRecord(captured.value);
	if (!raw) return pageUnavailable("identity_evidence_missing");
	const principal = validatePrincipal(raw.principal, input);
	const judged = dependencies(raw.expiryDependencies, microseconds);
	if (identity.kind === "projection") {
		const revisions = denseArray(raw.revisions, CONSISTENT_PAGE_LIMITS.maxExpiryDependencies);
		if (
			raw.authority !== "complete-local-projection" ||
			!revisions ||
			!revisions.every((revision) => {
				const entry = ownDataRecord(revision);
				return (
					!!entry &&
					typeof entry.domain === "string" &&
					REVISION_DOMAINS.has(entry.domain) &&
					typeof entry.scope === "string" &&
					typeof entry.revision === "string"
				);
			}) ||
			// A present principal carries its row revision; only an absent row (a valid ineligible
			// principal) resolves without one.
			(principal.eligible &&
				!revisions.some((revision) => ownDataRecord(revision)?.domain === "identityProjection"))
		)
			return pageUnavailable("identity_evidence_missing");
	}
	return Object.freeze({ principal, judged });
}

/**
 * Validate the storage eligibility evidence a backend read in its snapshot: captured whole first
 * (no proxy trap or getter runs), then `eligible` (exactly a boolean) and every expiry
 * dependency, at the backend's instant precision.
 */
function captureEligibility(
	value: unknown,
	microseconds: boolean,
): { readonly eligible: boolean; readonly dependencies: readonly string[] } {
	const captured = captureRepresentable(value);
	const record = captured && ownDataRecord(captured.value);
	// The evidence is a new, complete statement, not a legacy fence answer: a missing or non-boolean
	// `eligible` establishes nothing and is malformed, never a valid ineligible actor.
	if (!record || typeof record.eligible !== "boolean")
		return pageUnavailable("identity_evidence_missing");
	return Object.freeze({
		eligible: record.eligible,
		dependencies: dependencies(record.expiryDependencies, microseconds),
	});
}

interface BracketEvidence {
	readonly principal: TenantPrincipal;
	readonly dependencies: readonly string[];
	readonly fingerprint: string;
}

/**
 * Capture bracketed evidence whole: the strict fingerprint of the original value (which tells
 * `null`- from `Object`-prototype records apart, unlike a structured clone) and a faithful copy.
 */
function captureBracketEvidence(
	value: unknown,
	input: Pick<CapturedPageInput, "tenantId" | "subject">,
	microseconds: boolean,
): BracketEvidence {
	const captured = captureRepresentable(value);
	if (!captured) return pageUnavailable("unrepresentable_identity");
	const record = ownDataRecord(captured.value);
	if (!record || !validOpaqueId(record.epoch) || !validOpaqueId(record.revision))
		return pageUnavailable("identity_evidence_missing");
	return Object.freeze({
		principal: validatePrincipal(record.principal, input),
		dependencies: dependencies(record.expiryDependencies, microseconds),
		fingerprint: captured.fingerprint,
	});
}

function capturePageInput(value: unknown): CapturedPageInput {
	const record = ownDataRecord(value);
	const subject = captureRef(record?.subject);
	const identity = record?.identity;
	const policyStore = record?.policyStore;
	if (
		!record ||
		!validOpaqueId(record.tenantId) ||
		!subject ||
		identity === null ||
		typeof identity !== "object" ||
		(policyStore !== undefined && (policyStore === null || typeof policyStore !== "object"))
	)
		throw new TypeError("Invalid consistent page input");
	return Object.freeze({
		tenantId: record.tenantId as string,
		subject,
		identity: identity as TenantIdentityAdapter,
		...(policyStore === undefined ? {} : { policyStore: policyStore as PolicyStore }),
	});
}

/**
 * Hierarchy reasons that mean the page SNAPSHOT itself could not be acquired or classified
 * (control tables missing, family not yet bound, isolation unsupported, serialization). They keep
 * the backend's listing classification. `profile_mismatch` is NOT one of them (C0-1): an enrolled
 * raw tenant alias or a `repair_required`/mismatched codec header is a permanent closed tenant
 * refusal and propagates as the exact `HierarchyUnavailableError`, as `authorize()` answers it.
 */
const STORAGE_LEVEL_HIERARCHY_REASONS: ReadonlySet<string> = new Set([
	"barrier_missing",
	"profile_unbound",
	"unsupported_isolation",
	"serialization_conflict",
]);

function reasonFor(
	backend: PageBackend,
	error: unknown,
	expired: boolean,
): AccessListingUnavailableReason | undefined {
	if (error instanceof MembershipBridgeError) return undefined;
	if (error instanceof AccessListingUnavailableError) return error.reason;
	// A closed TENANT hierarchy refusal (enrolled, identity_unavailable, quarantined,
	// budget_exhausted, profile_mismatch, ...) is the whole page's answer with its exact reason, as
	// `authorize()` gives it: never a retryable snapshot failure. Only the storage-level faults above
	// (barrier/binding unusable, isolation, serialization) keep the backend's classification.
	if (isHierarchyUnavailableError(error) && !STORAGE_LEVEL_HIERARCHY_REASONS.has(error.reason))
		return undefined;
	// The executor cannot supply a coherent page at the required isolation.
	if (isHierarchyUnavailableError(error) && error.reason === "unsupported_isolation")
		return "capability_missing";
	if (expired) return "session_expired";
	if (error instanceof ConsistencyUnavailableError) return "snapshot_unavailable";
	return backend.classify?.(error);
}

/**
 * Build `SharingAdapter.runConsistentPage` for one adapter instance over `backend`. Each runner
 * has its own concurrent-page slots.
 */
export function createConsistentPageRunner(
	backend: PageBackend,
): NonNullable<SharingAdapter["runConsistentPage"]> {
	let active = 0;
	const activeByTenant = new Map<string, number>();
	return async function runConsistentPage<T>(
		input: ConsistentPageInput,
		operation: (page: ConsistentPage) => Promise<T>,
	): Promise<T> {
		const captured = capturePageInput(input);
		// The listing's inheritance binding travels with the captured input the backend sees.
		const binding = pageInheritance(input);
		if (binding !== undefined) registerPageInheritance(captured, binding);
		if (typeof operation !== "function") throw new TypeError("Expected a page operation");
		const plan = backend.prepare(captured);
		let bracket: (() => Promise<unknown>) | undefined;
		if (!plan.identityInSnapshot) {
			// Read once: the bracket's two resolutions must call the same method. Static capability
			// precondition (no call, no I/O): it precedes routing, so a missing method yields the legacy
			// identity_evidence_missing refusal even for an enrolled tenant on an unconfigured adapter.
			const method: unknown = captured.identity.resolvePagePrincipal;
			if (typeof method !== "function") pageUnavailable("identity_evidence_missing");
			const request = Object.freeze({ tenantId: captured.tenantId, subject: captured.subject });
			// A provider that fails, opening or closing the bracket, establishes no identity evidence.
			// Its error is replaced, never wrapped: its message may carry identity details.
			bracket = () =>
				Promise.resolve()
					.then(() =>
						(method as NonNullable<TenantIdentityAdapter["resolvePagePrincipal"]>).call(
							captured.identity,
							request,
						),
					)
					.catch((error: unknown) => {
						if (error instanceof AccessListingUnavailableError) throw error;
						return pageUnavailable("identity_evidence_missing");
					});
		}
		const tenantActive = activeByTenant.get(captured.tenantId) ?? 0;
		if (
			tenantActive >= CONSISTENT_PAGE_LIMITS.maxConcurrentPages ||
			active >= CONSISTENT_PAGE_LIMITS.maxConcurrentPagesPerAdapter
		)
			pageUnavailable("snapshot_unavailable");
		active += 1;
		activeByTenant.set(captured.tenantId, tenantActive + 1);
		const releaseSlot = () => {
			active -= 1;
			const remaining = (activeByTenant.get(captured.tenantId) as number) - 1;
			if (remaining === 0) activeByTenant.delete(captured.tenantId);
			else activeByTenant.set(captured.tenantId, remaining);
		};
		const deadlineAt = performance.now() + CONSISTENT_PAGE_LIMITS.deadlineMs;
		const controller = new AbortController();
		const deadline: PageDeadline = Object.freeze({
			remainingMs: () => Math.max(0, Math.floor(deadlineAt - performance.now())),
			signal: controller.signal,
		});
		const expired = () => controller.signal.aborted || performance.now() >= deadlineAt;
		/**
		 * The page's lifetime is over: closed by the timer, or past its monotonic deadline even if the
		 * timer has not been dispatched yet (a synchronous or microtask-only callback can outrun it).
		 * Checked at every boundary a success passes, so no page is accepted late.
		 */
		const overdue = () => closed || expired();
		let session: PageBackendSession | undefined;
		let routeSettled: Promise<unknown> | undefined;
		let closed = false;
		const abortSession = () => {
			try {
				session?.abort();
			} catch {
				// An abort that throws still leaves the slot charged until the session settles.
			}
		};
		const classified = (error: unknown): unknown => {
			const reason = reasonFor(backend, error, expired());
			return reason === undefined ? error : new AccessListingUnavailableError(reason);
		};
		/** Backend calls outside the page object: classify, and refuse once the page closed. */
		const backendStep = async <R>(step: () => Promise<R>): Promise<R> => {
			if (overdue()) pageUnavailable("session_expired");
			let result: R;
			try {
				result = await step();
			} catch (error) {
				throw classified(error);
			}
			if (overdue()) pageUnavailable("session_expired");
			return result;
		};

		let workEnded!: () => void;
		const ended = new Promise<void>((resolve) => {
			workEnded = resolve;
		});
		const work = (async (): Promise<T> => {
			if (bracket && backend.routeBeforeBracket) {
				await backendStep(() => {
					const probe = backend.routeBeforeBracket?.(captured, deadline);
					if (!probe) return Promise.resolve();
					if (typeof probe === "object" && "settled" in probe && "result" in probe) {
						routeSettled = probe.settled;
						return probe.result;
					}
					routeSettled = probe;
					return probe;
				});
			}
			let first: BracketEvidence | undefined;
			if (bracket) {
				const resolved = await bracket();
				if (overdue()) pageUnavailable("session_expired");
				first = captureBracketEvidence(resolved, captured, backend.microsecondInstants);
			}
			session = backend.open(captured, deadline);
			const opened = await backendStep(() => (session as PageBackendSession).begin());
			const evaluatedAt = opened.evaluatedAt;
			if (!exactInstant(evaluatedAt)) pageUnavailable("snapshot_unavailable");
			let principal: TenantPrincipal;
			let judged: readonly string[] = Object.freeze([]);
			let bracketed: readonly string[] = Object.freeze([]);
			if (first) {
				principal = first.principal;
				bracketed = first.dependencies;
			} else {
				const identity = captureSnapshotIdentity(
					opened.identity,
					captured,
					backend.microsecondInstants,
				);
				principal = identity.principal;
				judged = identity.judged;
			}
			// Present (own key) whenever the backend read an eligibility authority, whatever it said.
			if (Object.hasOwn(opened, "eligibility")) {
				const eligibility = captureEligibility(opened.eligibility, backend.microsecondInstants);
				// Judged at evaluatedAt like the identity's own: one passing before the seal refuses.
				judged = Object.freeze([...judged, ...eligibility.dependencies]);
				if (!eligibility.eligible) principal = Object.freeze({ ...principal, eligible: false });
			}
			if (opened.actorIneligible === true)
				principal = Object.freeze({ ...principal, eligible: false });
			// Compare the original bracket at both ends. Only the decision principal incorporates
			// the local directory, so team denies, grants and seal dependencies use the same groups.
			const qualify = session.qualifyBracketedPrincipal;
			if (first && principal.eligible && qualify) {
				const qualified = await backendStep(() => qualify.call(session, principal));
				if (qualified !== principal)
					principal = validatePrincipal(captureRepresentable(qualified)?.value, captured);
			}
			if (captured.policyStore !== undefined && !opened.policyState)
				pageUnavailable("policy_evidence_missing");
			const inheritedExpiries = new Set<string>();
			// Only an eligible actor's scope is bound; an ineligible actor's page reads nothing.
			const boundScope = principal.eligible ? opened.boundScope : undefined;
			if (boundScope !== undefined && !scopeFor(boundScope, captured.tenantId, captured.subject))
				pageUnavailable("identity_evidence_missing");
			const page = sessionPage(
				captured,
				session,
				evaluatedAt,
				principal,
				captured.policyStore === undefined ? undefined : opened.policyState,
				expired,
				classified,
				inheritedExpiries,
			);
			if (boundScope !== undefined) bindPageScope(page.page, boundScope as MembershipScope);
			let value: T;
			try {
				value = await operation(page.page);
			} finally {
				page.close();
			}
			if (overdue()) pageUnavailable("session_expired");
			// The bound scope must still be live evidence before the page is sealed.
			if (boundScope !== undefined && !scopeFor(boundScope, captured.tenantId, captured.subject))
				pageUnavailable("changed");
			if (bracket && first) {
				const resolved = await bracket();
				if (overdue()) pageUnavailable("session_expired");
				const last = captureBracketEvidence(resolved, captured, backend.microsecondInstants);
				if (last.fingerprint !== first.fingerprint) pageUnavailable("changed");
			}
			const verdict = await backendStep(() =>
				(session as PageBackendSession).seal({
					// Every inherited chain row's future expiry is judged too: one passing before the
					// seal refuses the whole page (complete-or-unavailable).
					judged: Object.freeze([...judged, ...inheritedExpiries]),
					bracketed,
					maxLifetimeMs: CONSISTENT_PAGE_LIMITS.deadlineMs,
				}),
			);
			if (verdict !== "sealed") pageUnavailable(verdict);
			await backendStep(() => (session as PageBackendSession).commit());
			// A provider kit can commit a revocation while this snapshot is open. Read its
			// committed projection after releasing the lease (also works with a one-slot pool).
			if (principal.eligible && synchronizedProjectionSources.has(captured.identity)) {
				const freshRead = captured.identity.resolvePrincipal({
					tenantId: captured.tenantId,
					subject: captured.subject,
				});
				routeSettled = freshRead;
				let current: TenantPrincipal;
				try {
					current = await freshRead;
				} catch (error) {
					if (error instanceof AccessListingUnavailableError) throw error;
					pageUnavailable("identity_evidence_missing");
				}
				const fact = principal.authorizationFacts?.[0];
				const latest = current.authorizationFacts?.[0];
				if (
					!current.eligible ||
					!fact ||
					!latest ||
					latest.values.fingerprint !== fact.values.fingerprint
				)
					pageUnavailable("changed");
			}
			// A commit that finished after the deadline still outlived the page's lifetime.
			if (overdue()) pageUnavailable("session_expired");
			return value;
		})();
		void work.then(workEnded, workEnded);
		// The slot stays charged until the work ended (or the deadline closed it) and every backend
		// resource settled: an abandoned connection, routing probe, or worker lease keeps occupying it.
		void ended.then(() => Promise.allSettled([routeSettled, session?.settled])).then(releaseSlot);

		let timer: ReturnType<typeof setTimeout> | undefined;
		const expiry = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				closed = true;
				controller.abort();
				abortSession();
				workEnded();
				reject(new AccessListingUnavailableError("session_expired"));
			}, CONSISTENT_PAGE_LIMITS.deadlineMs);
		});
		expiry.catch(() => undefined);
		try {
			return await Promise.race([work, expiry]);
		} catch (error) {
			closed = true;
			abortSession();
			throw error;
		} finally {
			closed = true;
			clearTimeout(timer);
		}
	};
}

/** The callback-scoped page object: sequential, tenant- and projection-checked, closable. */
function sessionPage(
	input: CapturedPageInput,
	session: PageBackendSession,
	evaluatedAt: string,
	principal: TenantPrincipal,
	policyState: PagePolicyState | undefined,
	/** Whether the page's deadline fired. */
	expired: () => boolean,
	classified: (error: unknown) => unknown,
	inheritedExpiries: Set<string>,
): { readonly page: ConsistentPage; close(): void } {
	let closed = false;
	let busy = false;
	const step = async <R>(read: () => Promise<R>): Promise<R> => {
		// A page used after its callback settled is a retained session: refused as closed.
		if (closed) pageUnavailable("snapshot_unavailable");
		if (expired()) pageUnavailable("session_expired");
		if (busy) throw new TypeError("Consistent page reads must be sequential");
		busy = true;
		try {
			const result = await read();
			if (closed) pageUnavailable("snapshot_unavailable");
			if (expired()) pageUnavailable("session_expired");
			return result;
		} catch (error) {
			throw classified(error);
		} finally {
			busy = false;
		}
	};
	const page: ConsistentPage = Object.freeze({
		evaluatedAt,
		principal,
		...(policyState === undefined ? {} : { policyState }),
		listCandidates: (request: Parameters<ConsistentPage["listCandidates"]>[0]) =>
			step(() => {
				if (ownDataRecord(request)?.tenantId !== input.tenantId)
					pageUnavailable("snapshot_unavailable");
				return session.listCandidates(request);
			}),
		readAccessBatch: (request: Parameters<ConsistentPage["readAccessBatch"]>[0]) =>
			step(async () => {
				const record = ownDataRecord(request);
				const ids = denseArray(record?.resourceIds, MAX_ACCESS_BATCH_SIZE);
				const principals = captureRequestingPrincipals(
					record?.requestingPrincipals as readonly ResourceRef[] | undefined,
				);
				// A strict page reads projected batches only, as the listing scan always does.
				if (
					record?.tenantId !== input.tenantId ||
					!ids ||
					!ids.every((id) => validOpaqueId(id)) ||
					!principals
				)
					pageUnavailable("snapshot_unavailable");
				// `requiredEligibleSubjects` is a condition the page must honour, never drop. The
				// session proved eligibility for its own actor only (at open, in its snapshot): any
				// other required subject cannot be proved here and is refused; a required actor the
				// snapshot found ineligible reads nothing, exactly as an ordinary read answers.
				const required = denseArray(record?.requiredEligibleSubjects, MAX_ACCESS_BATCH_SIZE);
				if (!required) pageUnavailable("snapshot_unavailable");
				for (const entry of required) {
					const ref = captureRef(entry);
					if (!ref) pageUnavailable("snapshot_unavailable");
					if (!sameRef(ref, input.subject)) pageUnavailable("identity_evidence_missing");
				}
				if (required.length > 0 && principal.eligible !== true) return Object.freeze([]);
				const resourceIds = Object.freeze([...new Set(ids as string[])]);
				if (resourceIds.length === 0) return Object.freeze([]);
				const hierarchy = record?.hierarchy as HierarchyReadRuntime | undefined;
				const snapshots = await session.hydrate({
					tenantId: input.tenantId,
					resourceIds,
					principals,
					evaluatedAt,
					...(hierarchy === undefined ? {} : { hierarchy }),
				});
				for (const snapshot of snapshots) {
					assertFlatBoundSnapshot(snapshot);
					const evidence = inheritedEvidence(snapshot);
					if (!evidence) continue;
					// One read point: the inherited read must be the page's own snapshot instant and
					// runtime; anything else is a different read point, refused for the whole page.
					if (evidence.readPoint.evaluatedAt !== evaluatedAt || evidence.runtime !== hierarchy)
						pageUnavailable("snapshot_unavailable");
					const until = evidence.metadata.hierarchy.validUntil;
					if (until !== null) inheritedExpiries.add(until);
				}
				return snapshots;
			}),
	});
	const readKeys = session.listKeyCandidates;
	if (readKeys) {
		keySources.set(page, (request, selection) =>
			step(() => {
				const actor = request.principals[0];
				if (request.tenantId !== input.tenantId || !actor || !sameRef(actor, input.subject))
					pageUnavailable("snapshot_unavailable");
				return readKeys.call(session, request, selection);
			}),
		);
	}
	const unbind = session.bindPage?.(page);
	return {
		page,
		close() {
			closed = true;
			keySources.delete(page);
			clearPageScope(page);
			unbind?.();
		},
	};
}
