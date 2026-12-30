import { type AuthorizationDecision, prepareAssignments } from "@rolebook/core";
import {
	actionPermission,
	assertFlatBoundSnapshot,
	bindPrincipal,
	canonicalOutcome,
	captureResolvedPrincipal,
	requestingPrincipals,
	resourceConfiguration,
	type SharingAccess,
} from "./access.js";
import { ownDataRecord, validOpaqueId } from "./commands.js";
import type { ConsistentPage } from "./consistent-page-types.js";
import {
	type AuthorizedKeySelection,
	exactInstant,
	type KeyCandidateReader,
	keyCandidateReader,
	pageUnavailable,
} from "./consistent-page.js";
import type { AccessCursorScope, ListingCursorScope } from "./cursors.js";
import {
	AccessibleListingError,
	AccessListingUnavailableError,
	AuthorizedKeyLimitError,
	InvalidCandidatePageError,
	PolicyUnavailableError,
} from "./errors.js";
import { fingerprint } from "./fingerprint.js";
import {
	type HierarchyReadRuntime,
	hierarchyReadRuntime,
	bindingOf,
	registerPageInheritance,
} from "./hierarchy-runtime.js";
import {
	cursorBinding,
	isBoundAccess,
	MembershipBridgeError,
	type MembershipCursorBinding,
	type MembershipScope,
	readPageScope,
	releaseVeto,
	scopeFor,
} from "./membership-bridge.js";
import { classifyEveryAction } from "./permissions.js";
import {
	anyActionCandidatePlan,
	type ListingCandidatePlan,
	listingCandidatePlan,
} from "./prefilter.js";
import { sameRef } from "./refs.js";
import type {
	SharingDiagnosticsSink,
	SharingScanListing,
	SharingScanStatus,
} from "./sharing-diagnostics.js";
import type { VersionedTransactionRuntime } from "./transaction-runtime-registry.js";
import type {
	AccessibleCandidate,
	AccessibleCandidatePage,
	AccessiblePage,
	AccessPage,
	ResourceKey,
	ResourcePermissions,
	SharingAccessSnapshot,
	SharingAdapter,
	SharingResourceConfiguration,
	TenantContext,
	TenantPrincipal,
} from "./types.js";
import { MAX_ACCESS_BATCH_SIZE, MAX_CANDIDATE_HINT_SIZE, MAX_CANDIDATE_SCAN } from "./types.js";

const MAX_LIST_LIMIT = 100;

/**
 * Hydrate one candidate batch inside the page's snapshot. Strict: every requested resource must
 * come back exactly once, in this tenant and type. Inside one snapshot a listed candidate cannot
 * vanish, so a missing, duplicated or foreign row is corrupt evidence (`snapshot_unavailable`),
 * never a silently shorter page.
 */
async function readCandidateStates(
	context: TenantContext,
	principal: TenantPrincipal,
	type: string,
	configuration: SharingResourceConfiguration,
	candidates: readonly AccessibleCandidate[],
	hierarchy?: HierarchyReadRuntime,
): Promise<ReadonlyMap<string, SharingAccessSnapshot>> {
	const candidateIds = Object.freeze([
		...new Set(candidates.map((candidate) => candidate.resourceId).filter(validOpaqueId)),
	]);
	const requested = new Set(candidateIds);
	const states = new Map<string, SharingAccessSnapshot>();
	if (candidateIds.length === 0) return states;
	const snapshots = await configuration.adapter.readAccessBatch({
		tenantId: context.tenantId,
		resourceIds: candidateIds,
		requiredEligibleSubjects: [principal.subject],
		requestingPrincipals: requestingPrincipals(principal),
		...(hierarchy === undefined ? {} : { hierarchy }),
	});
	for (const state of snapshots) {
		assertFlatBoundSnapshot(state);
		if (
			!requested.has(state.resourceId) ||
			states.has(state.resourceId) ||
			state.tenantId !== context.tenantId ||
			state.resource.ref.type !== type ||
			state.resource.ref.id !== state.resourceId
		)
			pageUnavailable("snapshot_unavailable");
		states.set(state.resourceId, state);
	}
	if (states.size !== candidateIds.length) pageUnavailable("snapshot_unavailable");
	return states;
}

interface ListingRequest<TType extends string> {
	readonly type: TType;
	readonly limit: number;
	/** The adapter position opened from the caller's sealed cursor; `undefined` for a first page. */
	readonly position: string | undefined;
	/**
	 * Membership-bound runtimes only: the caller's structurally checked cursor, opened inside the
	 * page once its verified scope is known. Absent for organization runtimes, which opened it above.
	 */
	readonly cursor?: string | undefined;
	/** The bound tail this page seals and opens under; absent for organization runtimes. */
	readonly binding?: MembershipCursorBinding | undefined;
	/** What the caller's cursor was, and the next cursor will be, sealed to. */
	readonly scope: ListingCursorScope;
	readonly configuration: SharingResourceConfiguration;
	readonly permission: string;
}

/**
 * What one bounded candidate scan needs, whichever listing runs it: `listAccessible()` decides one
 * permission per candidate, `listAccess()` every configured action. Both share the scan, its bounds,
 * its cursor discipline, and its hydration; only the candidate plan and the decision differ.
 */
interface ScanRequest<TType extends string, TEntry> {
	readonly keys?: {
		readonly read: KeyCandidateReader;
		readonly selection: AuthorizedKeySelection | undefined;
	};
	readonly type: TType;
	readonly limit: number;
	readonly position: string | undefined;
	readonly configuration: SharingResourceConfiguration;
	/**
	 * The evaluating runtime (versioned): an enrolled tenant's candidates hydrate from the
	 * registered hierarchy at one read point. Without an explicit key selection the scan covers
	 * every tenant resource of the type, since inherited access is not membership-driven.
	 */
	readonly hierarchy?: HierarchyReadRuntime | undefined;
	/** The superset filter for this principal; it never decides access. */
	readonly plan: (principal: TenantPrincipal) => ListingCandidatePlan;
	/** The canonical decision for one hydrated candidate; `undefined` skips it. */
	readonly decide: (
		state: SharingAccessSnapshot,
		principal: TenantPrincipal,
		resource: ResourceKey<TType>,
	) => TEntry | undefined;
}

/** The mutable progress of one listing call across candidate pages. */
interface CandidateScan<TEntry> {
	readonly resources: TEntry[];
	readonly seen: Set<string>;
	cursor: string | undefined;
	exhausted: boolean;
	scanned: number;
}

/** What a scan found, with the raw adapter position the caller seals for its own cursor. */
interface ScanResult<TEntry> {
	readonly resources: readonly TEntry[];
	readonly scanned: number;
	/** Raw adapter position; never returned to a caller unsealed. */
	readonly position: string | undefined;
	readonly exhausted: boolean;
}

/** Copy a bounded, dense array without invoking adapter-owned getters or iterators. */
function captureCandidates(
	value: unknown,
	limit: number,
): readonly AccessibleCandidate[] | undefined {
	try {
		if (!Array.isArray(value)) return undefined;
		const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (!Number.isInteger(length) || length < 0 || length > limit) return undefined;
		const candidates: AccessibleCandidate[] = [];
		for (let index = 0; index < length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return undefined;
			const candidate = ownDataRecord(descriptor.value);
			const cursor = candidate?.cursor;
			const resourceId = candidate?.resourceId;
			if (!validOpaqueId(cursor)) return undefined;
			// Invalid resource IDs are skippable positions, provided their cursor is usable.
			candidates.push(
				Object.freeze({ resourceId: validOpaqueId(resourceId) ? resourceId : "", cursor }),
			);
		}
		return Object.freeze(candidates);
	} catch {
		return undefined;
	}
}

/** Capture adapter output once so validation and asynchronous hydration use the same page. */
function captureCandidatePage(
	value: unknown,
	limit: number,
	seenCursors: Set<string>,
): AccessibleCandidatePage {
	const page = ownDataRecord(value);
	const candidates = captureCandidates(page?.candidates, limit);
	const exhausted = page?.exhausted;
	const nextCursor = page?.nextCursor;
	if (!candidates || typeof exhausted !== "boolean") {
		throw new InvalidCandidatePageError("adapter returned an invalid candidate page");
	}
	for (const candidate of candidates) {
		if (seenCursors.has(candidate.cursor)) {
			throw new InvalidCandidatePageError(
				"adapter candidate cursors must be usable and advance listing progress",
			);
		}
		seenCursors.add(candidate.cursor);
	}
	if (nextCursor !== undefined && !validOpaqueId(nextCursor)) {
		throw new InvalidCandidatePageError("adapter returned an unusable continuation cursor");
	}
	if (
		(nextCursor !== undefined &&
			seenCursors.has(nextCursor) &&
			nextCursor !== candidates.at(-1)?.cursor) ||
		(!exhausted && nextCursor === undefined)
	) {
		throw new InvalidCandidatePageError(
			"a non-exhausted adapter candidate page must provide an advancing cursor",
		);
	}
	if (nextCursor !== undefined) seenCursors.add(nextCursor);
	return Object.freeze({
		candidates,
		exhausted,
		...(nextCursor === undefined ? {} : { nextCursor }),
	});
}

export function listingAction(access: SharingAccess, type: string, action: string) {
	const configuration = resourceConfiguration(access.resources, type);
	if (!configuration) {
		throw new AccessibleListingError(
			"UNKNOWN_RESOURCE_TYPE",
			"type must be a resource type configured for sharing",
		);
	}
	const permission = actionPermission(configuration, action);
	if (!permission) {
		throw new AccessibleListingError(
			"UNKNOWN_ACTION",
			"action must be configured for the requested resource type",
		);
	}
	return { configuration, permission };
}

function captureListingRequest<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	value: unknown,
): ListingRequest<TType> {
	const captured = ownDataRecord(value);
	const input = {
		type: captured?.type as TType,
		action: captured?.action as string,
		limit: captured?.limit as number,
		cursor: captured?.cursor as string | undefined,
	};
	// A request the module cannot answer throws. An eligible principal can still receive an empty
	// non-exhausted page after the bounded candidate scan; continue with its cursor. Every
	// request-shape check runs on the captured input before any identity or storage callback, in
	// order: limit, resource type, action, cursor. The assignment bound needs the resolved
	// principal, and an ineligible principal receives an empty exhausted page.
	if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_LIST_LIMIT) {
		throw new AccessibleListingError(
			"INVALID_LIMIT",
			`limit must be between 1 and ${MAX_LIST_LIMIT}`,
		);
	}
	const { configuration, permission } = listingAction(access, input.type, input.action);
	const scope: ListingCursorScope = Object.freeze({
		tenantId: context.tenantId,
		subject: context.actor,
		type: input.type,
		action: input.action,
		permission,
	});
	// A client cursor is a sealed adapter position bound to this tenant, actor, type, and action.
	// It is opened here, before any callback; one that does not open throws InvalidCursorError,
	// so nothing derived from a malformed, tampered, or foreign cursor reaches the adapter. A bound
	// runtime checks its structure here and authenticates it inside the page, under the verified
	// generations, before any candidate read.
	if (isBoundAccess(access)) {
		if (input.cursor !== undefined) access.cursors.precheck(input.cursor);
		return {
			type: input.type,
			limit: input.limit,
			position: undefined,
			cursor: input.cursor,
			scope,
			configuration,
			permission,
		};
	}
	const position =
		input.cursor === undefined ? undefined : access.cursors.unseal(input.cursor, scope);
	return { type: input.type, limit: input.limit, position, scope, configuration, permission };
}

/**
 * Inside a bound page: the cursor binding from the page's verified scope, and the caller's cursor
 * opened under it. Organization requests pass through with the position they opened earlier.
 */
function boundRequest<TRequest extends ListingRequest<string> | AccessRequest<string>>(
	access: SharingAccess,
	request: TRequest,
	kind: "accessible" | "access",
	page: ConsistentPage | undefined,
	sealer: { unseal(cursor: unknown, scope: never, binding?: MembershipCursorBinding): string },
): TRequest {
	if (!page || !isBoundAccess(access)) return request;
	const binding = cursorBinding(kind, readPageScope(page) as MembershipScope);
	const position =
		request.cursor === undefined
			? undefined
			: sealer.unseal(request.cursor, request.scope as never, binding);
	return { ...request, position, binding };
}

/**
 * Rolebook-confirm one candidate page in adapter order. The cursor advances by scanned position,
 * so a denied candidate is never offered again; an invalid or repeated candidate makes the page
 * unavailable. Every candidate was hydrated by `readCandidateStates`. Returns how many candidates the page consumed before the
 * limit or scan bound stopped it.
 */
function confirmCandidatePage<TType extends string, TEntry>(
	request: ScanRequest<TType, TEntry>,
	listingPrincipal: TenantPrincipal,
	scan: CandidateScan<TEntry>,
	page: AccessibleCandidatePage,
	states: ReadonlyMap<string, SharingAccessSnapshot>,
): number {
	let consumed = 0;
	for (const candidate of page.candidates) {
		scan.cursor = candidate.cursor;
		scan.scanned += 1;
		consumed += 1;
		scan.seen.add(candidate.resourceId);
		const resource = { type: request.type, id: candidate.resourceId } as const;
		const state = states.get(candidate.resourceId);
		if (!state) pageUnavailable("snapshot_unavailable");
		const entry = request.decide(state, listingPrincipal, resource);
		if (entry !== undefined) scan.resources.push(entry);
		if (scan.resources.length >= request.limit || scan.scanned >= MAX_CANDIDATE_SCAN) break;
	}
	return consumed;
}

/**
 * The shared bounded scan, observed once per call when the runtime carries a diagnostics sink:
 * exact examined count, kept count and adapter pages, and how it ended. A scan that throws is
 * reported `aborted` with its partial counts and the identical error is rethrown; only a scan that
 * really ran out of candidates is reported `exhausted`. Nothing about the request or records leaves.
 */
async function scanCandidatePages<TType extends string, TEntry>(
	context: TenantContext,
	request: ScanRequest<TType, TEntry>,
	principal: TenantPrincipal,
	observed?: { readonly sink: SharingDiagnosticsSink; readonly listing: SharingScanListing },
): Promise<ScanResult<TEntry>> {
	const scan: CandidateScan<TEntry> = {
		resources: [],
		seen: new Set<string>(),
		cursor: request.position,
		exhausted: false,
		scanned: 0,
	};
	const progress = { pages: 0 };
	if (!observed) return runCandidateScan(context, request, principal, scan, progress);
	const report = (status: SharingScanStatus) =>
		observed.sink.scan(observed.listing, {
			status,
			scanned: scan.scanned,
			matched: scan.resources.length,
			pages: progress.pages,
		});
	let result: ScanResult<TEntry>;
	try {
		result = await runCandidateScan(context, request, principal, scan, progress);
	} catch (error) {
		report("aborted");
		throw error;
	}
	report(
		scan.exhausted
			? "exhausted"
			: scan.resources.length >= request.limit
				? "filled"
				: scan.scanned >= MAX_CANDIDATE_SCAN
					? "scan-cap"
					: "partial",
	);
	return result;
}

async function runCandidateScan<TType extends string, TEntry>(
	context: TenantContext,
	request: ScanRequest<TType, TEntry>,
	principal: TenantPrincipal,
	scan: CandidateScan<TEntry>,
	progress: { pages: number },
): Promise<ScanResult<TEntry>> {
	const keys = request.keys;
	const plan: ListingCandidatePlan = keys?.selection
		? { dense: false, includeAllTenantResources: false, resourceIds: [], memberRoles: undefined }
		: request.plan(principal);
	const selected = keys?.selection?.resourceIds && new Set(keys.selection.resourceIds);
	const seenCursors = new Set(scan.cursor === undefined ? [] : [scan.cursor]);
	// Every candidate rebinds, because each carries its own resource-scoped assignment and
	// sharing revision, but the principal's own assignments are identical across all of them.
	// Snapshotting them once lets each bind reuse the validated copy instead of deep-copying the
	// whole collection up to MAX_CANDIDATE_SCAN times. Preparation cannot change a decision: a
	// collection that will not bind is left raw so bind still returns its own closed decision.
	const preparedAssignments = prepareAssignments(principal.assignments);
	const listingPrincipal: TenantPrincipal = preparedAssignments
		? Object.freeze({ ...principal, assignments: preparedAssignments })
		: principal;

	// The over-fetch batch for a plan that expects denials. It starts at four times the limit (at
	// least 20) and doubles after every batch that left the page unfilled, up to the access-batch
	// bound: a mostly-denied scan reaches the same MAX_CANDIDATE_SCAN in about 13 rounds instead of
	// 100 at limit 1, so its cost (and the whole page's, inside one snapshot and one deadline) is
	// bounded by the scan, not by the page size. Every bound is unchanged (at most MAX_CANDIDATE_SCAN
	// examined, MAX_ACCESS_BATCH_SIZE per read), and a page that succeeds returns the same resources
	// and cursor as with a fixed batch. A larger final batch may hydrate (and seal) candidates past
	// the last returned one, so a corrupt or expiring row there can refuse a page a smaller batch
	// would not have reached: availability may differ, conservatively; results never do.
	let overFetch = Math.min(MAX_ACCESS_BATCH_SIZE, Math.max(request.limit * 4, 20));
	while (
		scan.resources.length < request.limit &&
		!scan.exhausted &&
		scan.scanned < MAX_CANDIDATE_SCAN
	) {
		// A dense plan expects every candidate to be allowed, so it hydrates only what the page
		// still needs; otherwise over-fetch to absorb denials.
		const candidateLimit = plan.dense
			? Math.min(
					MAX_ACCESS_BATCH_SIZE,
					request.limit - scan.resources.length,
					MAX_CANDIDATE_SCAN - scan.scanned,
				)
			: Math.min(overFetch, MAX_CANDIDATE_SCAN - scan.scanned);
		overFetch = Math.min(MAX_ACCESS_BATCH_SIZE, overFetch * 2);
		progress.pages += 1;
		const candidateRequest = {
			tenantId: context.tenantId,
			principals: requestingPrincipals(principal),
			includeAllTenantResources: plan.includeAllTenantResources,
			resourceIds: plan.resourceIds,
			// Even a restricted key source needs the evaluating runtime for hierarchy admission.
			...(request.hierarchy === undefined ? {} : { hierarchy: request.hierarchy }),
			...(plan.memberRoles === undefined ? {} : { memberRoles: plan.memberRoles }),
			...(scan.cursor !== undefined ? { cursor: scan.cursor } : {}),
			limit: candidateLimit,
		};
		const adapterPage = keys
			? await keys.read(candidateRequest, keys.selection)
			: await request.configuration.adapter.listCandidates(candidateRequest);
		const page = captureCandidatePage(adapterPage, candidateLimit, seenCursors);
		// Inside one snapshot an unaddressable or repeated candidate is corrupt evidence: skipping it
		// could claim a completeness the snapshot does not have. Refused before anything is hydrated.
		const offered = new Set<string>();
		for (const candidate of page.candidates) {
			const id = candidate.resourceId;
			if (
				!validOpaqueId(id) ||
				offered.has(id) ||
				scan.seen.has(id) ||
				(selected && !selected.has(id))
			)
				pageUnavailable("snapshot_unavailable");
			offered.add(id);
		}
		if (page.candidates.length === 0) {
			scan.exhausted = page.exhausted;
			scan.cursor = page.nextCursor ?? scan.cursor;
			break;
		}
		const states = await readCandidateStates(
			context,
			principal,
			request.type,
			request.configuration,
			page.candidates,
			request.hierarchy,
		);
		const consumed = confirmCandidatePage(request, listingPrincipal, scan, page, states);
		scan.exhausted = page.exhausted && consumed === page.candidates.length;
		if (
			consumed === page.candidates.length &&
			!page.exhausted &&
			page.nextCursor &&
			scan.resources.length < request.limit
		)
			scan.cursor = page.nextCursor;
	}

	return {
		resources: Object.freeze(scan.resources),
		scanned: scan.scanned,
		position: scan.cursor,
		exhausted: scan.exhausted,
	};
}

function scanAllowed<TType extends string, TEntry>(
	access: SharingAccess,
	context: TenantContext,
	request: Omit<ListingRequest<TType>, "scope">,
	principal: TenantPrincipal,
	project: (resource: ResourceKey<TType>, state: SharingAccessSnapshot) => TEntry,
	keys?: ScanRequest<TType, TEntry>["keys"],
): Promise<ScanResult<TEntry>> {
	return scanCandidatePages(
		context,
		{
			...(keys && { keys }),
			type: request.type,
			limit: request.limit,
			position: request.position,
			configuration: request.configuration,
			hierarchy: hierarchyReadRuntime(access),
			plan: (resolved) =>
				listingCandidatePlan(
					access.policy,
					request.configuration,
					resolved,
					request.type,
					request.permission,
				),
			decide: (state, listingPrincipal, resource) => {
				// The driver selects live rows at evaluatedAt. The actor's own row must still
				// be present in the strict projection, even if a different assignment grants.
				if (
					keys?.selection?.directMembershipOnly &&
					!state.memberships.some((membership) =>
						sameRef(membership.subject, listingPrincipal.subject),
					)
				)
					pageUnavailable("snapshot_unavailable");
				// `evaluate`, split as the named-query check splits it: no binding is the canonical
				// denial; a decision that is not canonical is a fault, never an omitted entry.
				const binding = bindPrincipal(access, request.configuration, state, listingPrincipal);
				if (!binding) return undefined;
				const decision = binding.bound.check({
					permission: request.permission,
					resource: state.resource,
				});
				const outcome = canonicalOutcome(decision);
				if (outcome === undefined) pageFault(decision);
				return outcome ? project(resource, state) : undefined;
			},
		},
		principal,
		// With caller-selected IDs, a scan count could distinguish one missing ID from a denial.
		access.diagnostics && !keys?.selection?.resourceIds
			? { sink: access.diagnostics, listing: "listAccessible" }
			: undefined,
	);
}

async function scanAccessiblePages<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	request: ListingRequest<TType>,
	principal: TenantPrincipal,
): Promise<AccessiblePage<TType>> {
	const scan = await scanAllowed(access, context, request, principal, (resource, state) =>
		Object.freeze({ resource, snapshot: state.resource }),
	);
	// The raw position is often the ID of the last candidate scanned, which may be one the actor
	// was denied, so the caller only ever receives it sealed.
	return Object.freeze({
		resources: scan.resources,
		...(scan.exhausted || scan.position === undefined
			? {}
			: { nextCursor: access.cursors.seal(scan.position, request.scope, request.binding) }),
		exhausted: scan.exhausted,
		...(access.policyVersion === undefined ? {} : { policyVersion: access.policyVersion }),
	});
}

/** One complete scan and the driver's application query share the same open, unsealed page. */
export async function withAuthorizedKeys<T>(
	access: SharingAccess,
	context: TenantContext,
	type: string,
	action: string,
	adapter: SharingAdapter,
	versioned: VersionedListing | undefined,
	operation: (page: ConsistentPage, ids: readonly string[], context: TenantContext) => Promise<T>,
	selection?: AuthorizedKeySelection,
): Promise<T> {
	const configured = listingAction(access, type, action);
	if (configured.configuration.adapter !== adapter)
		throw new TypeError("Authorized key read requires the configured resource adapter");
	return strictPage(
		access,
		context,
		type,
		versioned,
		async (runtime, configuration, principal, page) => {
			if (!page) pageUnavailable("snapshot_unavailable");
			if (!principal) return operation(page, Object.freeze([]), context);
			const read = keyCandidateReader(page);
			if (selection && !read) pageUnavailable("capability_missing");
			// A full final batch is conclusive only with the driver's same-snapshot lookahead.
			const scan = await scanAllowed(
				runtime,
				context,
				{
					type,
					configuration,
					permission: configured.permission,
					limit: MAX_CANDIDATE_SCAN,
					position: undefined,
				},
				principal,
				(resource) => resource.id,
				read && { read, selection },
			);
			if (!scan.exhausted) {
				if (scan.scanned !== MAX_CANDIDATE_SCAN) pageUnavailable("snapshot_unavailable");
				throw new AuthorizedKeyLimitError();
			}
			if (!selection?.resourceIds) return operation(page, scan.resources, context);
			const allowed = new Set(scan.resources);
			return operation(
				page,
				Object.freeze(selection.resourceIds.filter((id) => allowed.has(id))),
				context,
			);
		},
		// Once application code may have run, repeating the callback would be unsafe.
		1,
	);
}

/**
 * The resources of one type on which the actor holds `action`, decided by the canonical
 * evaluator over one strict page (see `strictPage`). Request-shape checks run first, in order:
 * limit, resource type, action, cursor, all before any identity or storage callback.
 */
export async function listAccessible<TType extends string>(
	/** Plain sharing: its runtime. Versioned sharing: its base runtime (catalog, cursors, identity). */
	access: SharingAccess,
	context: TenantContext,
	value: {
		readonly type: TType;
		readonly action: string;
		readonly limit: number;
		readonly cursor?: string;
	},
	versioned?: VersionedListing,
): Promise<AccessiblePage<TType>> {
	return listAccessibleCaptured(
		access,
		context,
		captureListingRequest<TType>(access, context, value),
		versioned,
	);
}

/**
 * Membership-bound entry: every request-shape check and the cursor's structural check run now,
 * synchronously, before the invocation starts; the returned call reads the captured request only.
 */
export function prepareListAccessible<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	value: unknown,
): () => Promise<AccessiblePage<TType>> {
	const request = Object.freeze(captureListingRequest<TType>(access, context, value));
	return () => listAccessibleCaptured(access, context, request, undefined);
}

function listAccessibleCaptured<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	request: ListingRequest<TType>,
	versioned: VersionedListing | undefined,
): Promise<AccessiblePage<TType>> {
	return strictPage(
		access,
		context,
		request.type,
		versioned,
		(runtime, configuration, principal, page) =>
			principal
				? scanAccessiblePages(
						runtime,
						context,
						{
							...boundRequest(access, request, "accessible", page, access.cursors),
							configuration,
						},
						principal,
					)
				: Object.freeze({
						resources: Object.freeze([]),
						exhausted: true,
						...(runtime.policyVersion === undefined
							? {}
							: { policyVersion: runtime.policyVersion }),
					}),
	);
}

interface AccessRequest<TType extends string> {
	readonly type: TType;
	readonly limit: number;
	readonly position: string | undefined;
	/** As `ListingRequest.cursor`: bound runtimes open it inside the page. */
	readonly cursor?: string | undefined;
	readonly binding?: MembershipCursorBinding | undefined;
	readonly scope: AccessCursorScope;
	readonly configuration: SharingResourceConfiguration;
}

/**
 * Capture a `listAccess()` request with `listAccessible()`'s rules, in the same order: limit, then
 * resource type, then cursor, all before any identity or storage callback. There is no action.
 */
function captureAccessRequest<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	value: unknown,
): AccessRequest<TType> {
	const captured = ownDataRecord(value);
	const type = captured?.type as TType;
	const limit = captured?.limit as number;
	const cursor = captured?.cursor as string | undefined;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
		throw new AccessibleListingError(
			"INVALID_LIMIT",
			`limit must be between 1 and ${MAX_LIST_LIMIT}`,
		);
	}
	const configuration = resourceConfiguration(access.resources, type);
	if (!configuration) {
		throw new AccessibleListingError(
			"UNKNOWN_RESOURCE_TYPE",
			"type must be a resource type configured for sharing",
		);
	}
	const scope: AccessCursorScope = Object.freeze({
		tenantId: context.tenantId,
		subject: context.actor,
		type,
	});
	// Sealed under its own label and bound to this tenant, actor, and type: a cursor that does not
	// open, including any listAccessible() or audit cursor, throws InvalidCursorError here. A bound
	// runtime checks only its structure here and opens it inside the page.
	if (isBoundAccess(access)) {
		if (cursor !== undefined) access.accessCursors.precheck(cursor);
		return { type, limit, position: undefined, cursor, scope, configuration };
	}
	const position = cursor === undefined ? undefined : access.accessCursors.unseal(cursor, scope);
	return { type, limit, position, scope, configuration };
}

/**
 * The resources of one type on which the actor has any configured action allowed, each with the
 * decisions `permissions()` gives for it. Candidates come from the union of the per-action
 * candidate plans, a superset filter only; every returned entry is the canonical
 * `decideEveryAction()` evaluation `permissions()` performs. Same bounds, strict page, paging and
 * errors as `listAccessible()`.
 */
export async function listAccess<TType extends string>(
	/** Plain sharing: its runtime. Versioned sharing: its base runtime (catalog, cursors, identity). */
	access: SharingAccess,
	context: TenantContext,
	value: {
		readonly type: TType;
		readonly limit: number;
		readonly cursor?: string;
	},
	versioned?: VersionedListing,
): Promise<AccessPage<string, TType>> {
	const request = captureAccessRequest<TType>(access, context, value);
	return (await accessEvidenceCaptured(access, context, request, versioned)).page;
}

export interface AccessEvidence<TType extends string = string> {
	readonly eligible: boolean;
	readonly page: AccessPage<string, TType>;
	/** Bound runtimes: the page's verified scope of the listed subject, when eligible. */
	readonly scope?: MembershipScope;
	/** Only for explaining the page. These are the effective roles from the same strict read. */
	readonly attribution?: {
		readonly directRoles: ReadonlyMap<string, string>;
		readonly roles: SharingAccess["policy"]["roles"];
		readonly ownershipRole: string;
		readonly memberRoles: SharingResourceConfiguration["memberRoles"];
	};
}

/**
 * One `listAccess()` page and, from the same strict snapshot, whether the listed subject
 * (`context.actor`) resolved as a current member of the tenant. An ineligible subject's page is
 * empty and exhausted.
 */
export async function listAccessEvidence<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	value: {
		readonly type: TType;
		readonly limit: number;
		readonly cursor?: string;
	},
	versioned?: VersionedListing,
): Promise<AccessEvidence<TType>> {
	return accessEvidenceCaptured(
		access,
		context,
		captureAccessRequest<TType>(access, context, value),
		versioned,
		true,
	);
}

/**
 * Membership-bound `listAccess()` entry: request-shape and cursor structural checks run now,
 * synchronously, before the invocation starts.
 */
export function prepareListAccess<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	value: unknown,
): () => Promise<AccessPage<string, TType>> {
	const request = Object.freeze(captureAccessRequest<TType>(access, context, value));
	return async () => (await accessEvidenceCaptured(access, context, request, undefined)).page;
}

function accessEvidenceCaptured<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	request: AccessRequest<TType>,
	versioned: VersionedListing | undefined,
	attribute = false,
): Promise<AccessEvidence<TType>> {
	return strictPage(
		access,
		context,
		request.type,
		versioned,
		async (runtime, configuration, principal, page) => {
			if (!principal)
				return {
					eligible: false,
					page: Object.freeze({ resources: Object.freeze([]), exhausted: true }),
				};
			const bound = boundRequest(access, request, "access", page, access.accessCursors);
			const scope = page && readPageScope(page);
			const directRoles = attribute ? new Map<string, string>() : undefined;
			return {
				eligible: true,
				page: await readAccessPage(
					runtime,
					context,
					{ ...bound, configuration },
					principal,
					directRoles,
				),
				...(directRoles && {
					attribution: {
						directRoles,
						roles: runtime.policy.roles,
						ownershipRole: configuration.ownershipRole,
						memberRoles: configuration.memberRoles,
					},
				}),
				...(scope === undefined ? {} : { scope }),
			};
		},
	);
}

/**
 * Bound runtimes only: an identity-only strict page for `context.actor`, reading no candidate, so
 * `listSubjectAccess` can authenticate a continuation under the subject's verified generation
 * before it scans anything of the subject.
 */
export function listAccessScope(
	access: SharingAccess,
	context: TenantContext,
	type: string,
): Promise<{ readonly eligible: boolean; readonly scope?: MembershipScope }> {
	if (!resourceConfiguration(access.resources, type))
		throw new AccessibleListingError(
			"UNKNOWN_RESOURCE_TYPE",
			"type must be a resource type configured for sharing",
		);
	return strictPage(
		access,
		context,
		type,
		undefined,
		(_runtime, _configuration, principal, page) => {
			const scope = principal && page ? readPageScope(page) : undefined;
			return scope === undefined ? { eligible: false } : { eligible: true, scope };
		},
	);
}

/**
 * A candidate whose decision is not canonical (`canonicalOutcome` undefined): malformed authority,
 * never a denial a page may omit, so the page is unavailable, as a named query is. A fault of the
 * actor's resolved principal (`INVALID_SUBJECT`, `INVALID_ASSIGNMENT`, `UNKNOWN_ROLE`: a subject
 * attribute Core refuses, an assignment naming a role the policy lacks) is missing identity
 * evidence; any other fault (`RESOURCE_MISMATCH`: a stored resource whose ancestry does not match
 * the policy's hierarchy; `INVALID_REQUEST`; an unknown or self-contradictory decision) is corrupt
 * examined data or an evaluator fault.
 */
function pageFault(decision: AuthorizationDecision | undefined): never {
	const code: unknown = decision?.code;
	pageUnavailable(
		code === "INVALID_SUBJECT" || code === "INVALID_ASSIGNMENT" || code === "UNKNOWN_ROLE"
			? "identity_evidence_missing"
			: "snapshot_unavailable",
	);
}

/** How many strict page attempts one listing call makes before it answers unavailable. */
const MAX_ACCESS_PAGE_ATTEMPTS = 3;

/** Reasons a retry within the same call cannot change: answered at once, never retried. */
const TERMINAL_REASONS: ReadonlySet<AccessListingUnavailableError["reason"]> = new Set([
	"capability_missing",
	"identity_evidence_missing",
	"policy_evidence_missing",
]);

/**
 * What a versioned instance supplies so a strict page decides under the policy stored in the
 * page's own snapshot, never under its cached runtime.
 */
export interface VersionedListing {
	readonly bridge: VersionedTransactionRuntime;
	/**
	 * Read before a page opens: the lowest policy state a page for `tenantId` may be decided under,
	 * from the instance's own active generation and digest, its tenant custom-role revision, and
	 * everything earlier strict pages observed. A snapshot below it means the store went backwards
	 * (a restore) and is refused, exactly as the refresh refuses it. Throws `PolicyUnavailableError`
	 * when the instance, or this tenant, already refuses to serve (a sticky failure), as every other
	 * operation of the instance does.
	 */
	admit(tenantId: string): PolicyFloor;
	/** After a page succeeded: the state it was decided under raises the floors. */
	observe(tenantId: string, state: ObservedPolicy): void;
}

/** A policy floor: generation, the digest active at it, and the tenant's role revision. */
export interface PolicyFloor {
	readonly generation: bigint;
	readonly digest: string | null;
	readonly tenantRevision: bigint;
}

export interface ObservedPolicy {
	readonly generation: bigint;
	readonly digest: string;
	readonly tenantRevision: bigint;
}

/**
 * Run one listing page under strict page evidence: the adapter's `runConsistentPage` session
 * supplies the candidate and hydration reads, the actor's principal, the versioned policy state
 * and `evaluatedAt`, all from one coherent point, and seals every live expiry before the page is
 * returned. Every binding decides at `evaluatedAt`. Without the capability the call is
 * `capability_missing`; there is no weaker fallback. An attempt whose evidence changed or expired
 * is retried, at most `MAX_ACCESS_PAGE_ATTEMPTS` times in all.
 *
 * `unrepresentable_identity` is the answer only when every attempt was unrepresentable; otherwise
 * the last attempt's reason, with `changed` standing in for an unrepresentable last attempt.
 */
async function strictPage<T>(
	access: SharingAccess,
	context: TenantContext,
	type: string,
	versioned: VersionedListing | undefined,
	operation: (
		runtime: SharingAccess,
		configuration: SharingResourceConfiguration,
		principal: TenantPrincipal | undefined,
		page?: ConsistentPage,
	) => T | Promise<T>,
	maxAttempts = MAX_ACCESS_PAGE_ATTEMPTS,
): Promise<T> {
	const configured = resourceConfiguration(access.resources, type) as SharingResourceConfiguration;
	// A context that cannot name a tenant or actor resolves no principal: an empty page, as before,
	// without opening a session.
	if (
		!validOpaqueId(context.tenantId) ||
		!validOpaqueId(context.actor.type) ||
		!validOpaqueId(context.actor.id)
	)
		return operation(access, configured, undefined);
	const adapter = configured.adapter;
	const run: unknown = adapter.runConsistentPage;
	if (typeof run !== "function") pageUnavailable("capability_missing");
	const floor = versioned?.admit(context.tenantId);
	const input = Object.freeze({
		tenantId: context.tenantId,
		subject: Object.freeze({ type: context.actor.type, id: context.actor.id }),
		identity: access.callbacks.identity,
		...(versioned === undefined ? {} : { policyStore: versioned.bridge.policyStore }),
	});
	// The evaluating definition's inheritance binding (its static catalog: the per-page runtime is
	// compiled later from the page's own policy state), compared at an enrolled page's admission.
	registerPageInheritance(input, bindingOf(access.resources));
	let last: AccessListingUnavailableError["reason"] = "changed";
	let everyUnrepresentable = true;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		let observed: ObservedPolicy | undefined;
		let scope: MembershipScope | undefined;
		let value: T;
		try {
			const runPage = run as NonNullable<SharingAdapter["runConsistentPage"]>;
			value = await runPage.call<SharingAdapter, Parameters<typeof runPage<T>>, Promise<T>>(
				adapter,
				input,
				(page: ConsistentPage) =>
					decidePage(
						access,
						context,
						type,
						adapter,
						versioned,
						floor,
						page,
						operation,
						(seen) => {
							observed = seen;
						},
						(bound) => {
							scope = bound;
						},
					),
			);
		} catch (error) {
			// A pin that changed within one bound invocation is terminal, never retried.
			if (error instanceof MembershipBridgeError && error.code === "PIN_MISMATCH")
				throw new AccessListingUnavailableError("changed");
			if (!(error instanceof AccessListingUnavailableError)) throw error;
			if (TERMINAL_REASONS.has(error.reason)) throw new AccessListingUnavailableError(error.reason);
			last = error.reason;
			everyUnrepresentable &&= error.reason === "unrepresentable_identity";
			continue;
		}
		// Outside the page and its lease, and outside the retry: the veto-only release check of a
		// bound page. It sees no page data; a veto or failure discards the whole page and ends the
		// invocation, never a second page.
		if (scope !== undefined) await releaseVeto(scope);
		// Only a sealed, returned page raises the floors.
		if (versioned && observed) versioned.observe(context.tenantId, observed);
		return value;
	}
	throw new AccessListingUnavailableError(
		everyUnrepresentable
			? "unrepresentable_identity"
			: last === "unrepresentable_identity"
				? "changed"
				: last,
	);
}

/**
 * Whether a snapshot's policy state is at or above the floor: never an older generation, never
 * another digest at the floor's own generation, and never an older tenant role revision.
 */
function atOrAbove(seen: ObservedPolicy, floor: PolicyFloor): boolean {
	if (seen.generation < floor.generation) return false;
	if (seen.generation === floor.generation && floor.digest !== null && seen.digest !== floor.digest)
		return false;
	return seen.tenantRevision >= floor.tenantRevision;
}

/** Inside one session: select the runtime, capture the principal, and run the canonical scan. */
async function decidePage<T>(
	access: SharingAccess,
	context: TenantContext,
	type: string,
	adapter: SharingAdapter,
	versioned: VersionedListing | undefined,
	floor: PolicyFloor | undefined,
	page: ConsistentPage,
	operation: (
		runtime: SharingAccess,
		configuration: SharingResourceConfiguration,
		principal: TenantPrincipal | undefined,
		page?: ConsistentPage,
	) => T | Promise<T>,
	observe: (state: ObservedPolicy) => void,
	bind: (scope: MembershipScope | undefined) => void,
): Promise<T> {
	const evaluatedAt = page.evaluatedAt;
	if (!exactInstant(evaluatedAt)) pageUnavailable("snapshot_unavailable");
	let runtime = access;
	if (versioned) {
		const state = page.policyState;
		if (!state) pageUnavailable("policy_evidence_missing");
		// The bridge validates the stored state exactly as the instance's refresh does; whatever it
		// refuses is missing policy evidence for this page. A generation below the instance's own
		// means the store went backwards (a restore): refused as the refresh refuses it.
		try {
			runtime = versioned.bridge.buildFromStoredState({
				tenantId: context.tenantId,
				pointer: state.pointer,
				version: state.version,
				tenantRoles: state.tenantRoles,
				evaluatedAt,
			}).runtime.access;
		} catch (error) {
			if (error instanceof PolicyUnavailableError || error instanceof TypeError)
				pageUnavailable("policy_evidence_missing");
			throw error;
		}
		// The bridge accepted the state, so its counters parse.
		const seen: ObservedPolicy = {
			generation: BigInt(state.pointer.generation),
			digest: state.pointer.digest as string,
			tenantRevision: BigInt(state.tenantRoles.revision),
		};
		if (floor && !atOrAbove(seen, floor)) pageUnavailable("policy_evidence_missing");
		observe(seen);
	}
	const configuration = resourceConfiguration(runtime.resources, type);
	if (!configuration || configuration.adapter !== adapter)
		pageUnavailable("policy_evidence_missing");
	if (fingerprint(page.principal) === undefined) pageUnavailable("unrepresentable_identity");
	const principal = captureResolvedPrincipal(context, context.actor, page.principal);
	if (principal && principal.assignments.length > MAX_CANDIDATE_HINT_SIZE) {
		throw new AccessibleListingError(
			"TOO_MANY_ASSIGNMENTS",
			`principal assignments exceed the ${MAX_CANDIDATE_HINT_SIZE}-entry candidate-hint bound`,
		);
	}
	// The session validated the principal's structure; an eligible principal the listing still
	// cannot use (other than a group named as actor, an ordinary empty page) is malformed evidence.
	if (!principal && page.principal.eligible === true && page.principal.group !== true)
		pageUnavailable("identity_evidence_missing");
	// Whatever its eligibility: a valid ineligible principal is an empty page, a corrupt one is not.
	validatePrincipalAgainstPolicy(runtime, page.principal);
	// A bound runtime needs the page's verified scope for exactly this tenant and actor before any
	// candidate read; an ineligible actor's empty page needs none.
	if (isBoundAccess(access)) {
		const scope = readPageScope(page);
		if (principal && !scopeFor(scope, context.tenantId, context.actor))
			pageUnavailable("identity_evidence_missing");
		bind(principal ? scope : undefined);
	}
	const instant = Date.parse(evaluatedAt);
	const scoped: SharingResourceConfiguration = Object.freeze({
		...configuration,
		adapter: pageAdapter({
			listCandidates: (input) => page.listCandidates(input),
			readAccessBatch: (input) => page.readAccessBatch(input),
		}),
	});
	// Every binding of the page decides membership expiry at the snapshot's `evaluatedAt`, the
	// instant the adapter's SQL filters used too.
	const pinned: SharingAccess = Object.freeze({
		...runtime,
		resources: Object.freeze({ ...runtime.resources, [type]: scoped }),
		clock: Object.freeze({ now: () => new Date(instant) }),
	});
	return operation(pinned, scoped, principal, page);
}

/**
 * Before any candidate is read: whether Core accepts the page's principal, eligible or not, under
 * the policy decided in this snapshot. A corrupt identity is `identity_evidence_missing` whether or not
 * the page examines a resource, so an empty tenant or a scan whose bindings never reach Core cannot
 * hide it behind an empty page.
 *
 * - Subject, group principals and assignment structure: Core's own binding validation. The bind
 *   answers a request with no permission, so it can only ever deny; its code says whether the
 *   binding itself was refused (`INVALID_SUBJECT`, `INVALID_ASSIGNMENT`) or only the empty request
 *   (`INVALID_REQUEST`). No decision of it is used for authorization.
 * - Assignment roles: Core settles `UNKNOWN_ROLE` and the role/scope match only for a resolved
 *   request, so the same rule is checked here against the same policy: every assignment's role is
 *   one the policy declares, scoped to the assignment's resource type. Every binding of the page
 *   carries all of the principal's assignments, so any examined resource would fault the same way.
 */
function validatePrincipalAgainstPolicy(runtime: SharingAccess, principal: TenantPrincipal): void {
	// An eligible oversized collection already answered TOO_MANY_ASSIGNMENTS. An ineligible one
	// is still validated whole, in chunks of Core's own assignment bound (the subject and groups
	// with every chunk), so its size never hides a malformed subject or assignment.
	const groups = principal.groups ?? [];
	const all = principal.assignments;
	for (let start = 0; start === 0 || start < all.length; start += MAX_CANDIDATE_HINT_SIZE) {
		const probe = runtime.authorizer
			.bind({
				subject: principal.subject,
				...(groups.length === 0 ? {} : { principals: groups }),
				assignments: all.slice(start, start + MAX_CANDIDATE_HINT_SIZE),
			})
			.check({ permission: "" as never, resource: undefined as never });
		if (probe.allowed || probe.code !== "INVALID_REQUEST")
			pageUnavailable("identity_evidence_missing");
	}
	const policy = runtime.policy;
	for (const assignment of principal.assignments) {
		const role = Object.hasOwn(policy.roles, assignment.role)
			? policy.roles[assignment.role]
			: undefined;
		const type = assignment.scope.resource.type;
		if (!role || role.scope !== type || !Object.hasOwn(policy.resources, type))
			pageUnavailable("identity_evidence_missing");
	}
}

/**
 * The adapter a strict page's scan reads through: exactly the page's own candidate and hydration
 * reads, the only adapter members the listing scan uses. Nothing else of the adapter is reachable
 * inside the page, so no read can escape its snapshot.
 */
function pageAdapter(
	reads: Pick<SharingAdapter, "listCandidates" | "readAccessBatch">,
): SharingAdapter {
	return Object.freeze({ ...reads }) as unknown as SharingAdapter;
}

/** One `listAccess()` page: the canonical every-action evaluation over the strict scan. */
async function readAccessPage<TType extends string>(
	access: SharingAccess,
	context: TenantContext,
	request: AccessRequest<TType>,
	principal: TenantPrincipal,
	directRoles?: Map<string, string>,
): Promise<AccessPage<string, TType>> {
	const configuration = request.configuration;
	const scan = await scanCandidatePages(
		context,
		{
			type: request.type,
			limit: request.limit,
			position: request.position,
			configuration,
			hierarchy: hierarchyReadRuntime(access),
			plan: (resolved) =>
				anyActionCandidatePlan(access.policy, configuration, resolved, request.type),
			decide: (state, listingPrincipal, resource) => {
				const outcome = classifyEveryAction(
					access,
					configuration,
					state,
					listingPrincipal,
					Object.freeze({ type: resource.type, id: resource.id }),
				);
				if (outcome === "denied") return undefined;
				if ("fault" in outcome) pageFault(outcome.fault);
				if (directRoles) {
					const member = state.memberships.find((row) =>
						sameRef(row.subject, listingPrincipal.subject),
					);
					if (member) directRoles.set(resource.id, member.role);
				}
				return outcome as ResourcePermissions<string, TType>;
			},
		},
		principal,
		access.diagnostics ? { sink: access.diagnostics, listing: "listAccess" } : undefined,
	);
	return Object.freeze({
		resources: scan.resources,
		...(scan.exhausted || scan.position === undefined
			? {}
			: { nextCursor: access.accessCursors.seal(scan.position, request.scope, request.binding) }),
		exhausted: scan.exhausted,
	});
}
