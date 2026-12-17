import type {
	AuthorizationDecision,
	Authorizer,
	BoundAuthorizer,
	ConcretePermission,
	ResourceRef,
	RoleAssignment,
	RolebookPolicy,
} from "@rolebook/core";
import { ownDataRecord, parseRecipientSubject, validOpaqueId } from "./commands.js";
import type { AccessCursorSealer, AuditCursorSealer, ListingCursorSealer } from "./cursors.js";
import { membershipEnd } from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import { observedFactExpiries } from "./fact-expiry-seal.js";
import {
	applyGraphSnapshotPrincipal,
	graphSnapshotDecision,
	isUnqualifiedGraphSnapshot,
	markMembershipReadTarget,
	markUnqualifiedGraphSnapshot,
	runWithGraphReadScope,
} from "./group-graph-facts.js";
import {
	type CompiledRuntimeIdentity,
	type HierarchyReadRuntime,
	hierarchyReadEntry,
	hierarchyReadRuntime,
	inheritedEvidence,
} from "./hierarchy-runtime.js";
import { projectInheritedResource } from "./hierarchy-snapshot.js";
import { HierarchyUnavailableError } from "./hierarchy-structure.js";
import {
	boundInvocationActive,
	MembershipBridgeError,
	refuseBoundRoute,
} from "./membership-bridge.js";
import { captureRef, dedupeRefs, sameRef } from "./refs.js";
import type { SharingDiagnosticsSink } from "./sharing-diagnostics.js";
import type {
	InvitationTokenProtector,
	ResourceKey,
	SharingAccessSnapshot,
	SharingClock,
	SharingDecision,
	SharingResourceConfiguration,
	SharingResourceConfigurations,
	TenantContext,
	TenantIdentityAdapter,
	TenantPrincipal,
} from "./types.js";
import { MAX_GROUP_PRINCIPALS } from "./types.js";

/**
 * What every tenant operation shares once `createSharing` has validated its options. `callbacks`
 * holds the identity adapter and token protector captured at construction, the same pair the
 * mutation preparation uses, so a later change to the caller's options cannot split the two.
 */
export interface SharingAccess {
	readonly decisionAudit?: import("./decision-audit.js").DecisionAudit;
	readonly callbacks: {
		readonly identity: TenantIdentityAdapter;
		readonly invitationTokens: InvitationTokenProtector;
	};
	readonly policy: RolebookPolicy;
	readonly resources: SharingResourceConfigurations;
	readonly authorizer: Authorizer<string, ConcretePermission<string>>;
	/** Seals listing positions for callers and opens their cursors; see `cursors.ts`. */
	readonly cursors: ListingCursorSealer;
	/** Seals `auditHistory()` positions under their own label, from the same configured secrets. */
	readonly auditCursors: AuditCursorSealer;
	/** Seals `listAccess()` positions under a third label, from the same configured secrets. */
	readonly accessCursors: AccessCursorSealer;
	/** The clock the mutation execution uses; it also decides when a membership has expired. */
	readonly clock: SharingClock;
	/** D13 version string. Absent for plain `createSharing`. */
	readonly policyVersion?: string;
	/** Fence captured with this runtime. Absent for plain `createSharing`. */
	readonly expectedPolicy?: {
		readonly generation: string;
		readonly tenantRolesRevision: string;
	};
	/** resourceType → custom labels that exist in the tenant but are unavailable (D11). */
	readonly unavailableRoles?: ReadonlyMap<string, ReadonlySet<string>>;
	/** The subset of `unavailableRoles` the tenant retired (proven tombstones; inventory only). */
	readonly retiredRoles?: ReadonlyMap<string, ReadonlySet<string>>;
	/** The factory's diagnostics sink (candidate scans); never read by any decision. */
	readonly diagnostics?: SharingDiagnosticsSink;
	/** Versioned runtimes: the identity this runtime was compiled from (see `hierarchy-runtime.ts`). */
	readonly compiledRuntime?: CompiledRuntimeIdentity;
}

/** The configured resource type named by a request, looked up as an own property only. */
export function resourceConfiguration(
	resources: SharingResourceConfigurations,
	type: unknown,
): SharingResourceConfiguration | undefined {
	return typeof type === "string" && Object.hasOwn(resources, type) ? resources[type] : undefined;
}

/** The Rolebook permission a configured action label maps to, looked up as an own property only. */
export function actionPermission(
	configuration: SharingResourceConfiguration | undefined,
	action: unknown,
): string | undefined {
	return configuration && typeof action === "string" && Object.hasOwn(configuration.actions, action)
		? configuration.actions[action]
		: undefined;
}

/**
 * Whether a stored membership still grants at `now`. `undefined` means its expiry, or the clock
 * reading it is compared with, is not a usable instant, which fails the whole binding closed: a
 * membership skipped on a bad expiry could be the one carrying a deny.
 */
function membershipLive(
	membership: SharingAccessSnapshot["memberships"][number],
	now: () => number,
): boolean | undefined {
	const expiresAt = membership.expiresAt;
	if (expiresAt === undefined) return membership.expiryRemainderMicros ? undefined : true;
	const at = membershipEnd(membership);
	const current = now();
	if (!Number.isFinite(at) || !Number.isFinite(current)) return undefined;
	return at > current;
}

function buildAssignments(
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	memberships: boolean,
	clock: SharingClock,
	membershipEnds?: Map<RoleAssignment, number>,
): readonly RoleAssignment[] | undefined {
	const scope = Object.freeze({
		resource: Object.freeze({ type: state.resource.ref.type, id: state.resource.ref.id }),
		appliesTo: "self" as const,
	});
	const inherited = inheritedEvidence(state);
	// One expiry observation per fact judges this binding: the seal lookup
	// when the principal carries one (a fact with no observation in it is a
	// missing required observation and fails the binding closed), else one
	// live read per distinct fact object. Presence, validity, and liveness
	// all judge that same observation — never a second read of the
	// original object's `expiresAt`.
	const factEnds = observedFactExpiries(principal);
	if (factEnds === undefined) return undefined;
	if (principal.assignmentExpiries || factEnds.some((end) => end !== undefined)) {
		const instant = inherited ? Date.parse(inherited.readPoint.evaluatedAt) : clock.now().getTime();
		if (
			!Number.isFinite(instant) ||
			principal.assignmentExpiries?.some(
				(end) => end !== null && (!validEpochMs(end) || end <= instant),
			) ||
			factEnds.some((end) => end !== undefined && (!validEpochMs(end) || end <= instant))
		)
			return undefined;
	}

	if (inherited) {
		// Served from the registered hierarchy at one read point: project ONLY from that evidence
		// (ownership self-only, ancestor memberships at their stored scope, every returned row
		// validated before relevance filtering). `memberships: false` keeps only identity + owner.
		const local = inherited.principal;
		const project = (snapshot: typeof inherited.snapshot) => {
			const projected = projectInheritedResource({
				...(membershipEnds && { membershipEnds }),
				readPoint: inherited.readPoint,
				snapshot,
				configurations: inherited.runtime.configurations,
				principals: requestingPrincipals(local),
				subject: local.subject,
				identityAssignments: local.assignments,
			});
			// A retired custom role on the actor's own applicable row is the flat path's closed denial.
			if (projected.status !== "ok" && projected.reason === "retired_role") return undefined;
			if (projected.status !== "ok")
				throw new HierarchyUnavailableError(
					projected.reason === "assignment_cap" ? "budget_exhausted" : "corrupt",
				);
			return projected.assignments;
		};
		// Every raw returned row (shape, expiry, role label) is validated by projecting the full
		// snapshot first, even when this binding then leaves memberships out.
		const full = project(inherited.snapshot);
		if (memberships) return full;
		// Owner recovery (contract OR-2) omits only the rows stored ON the target. Rows inherited
		// from ancestors stay, denies included: a deny placed on a folder still binds the owner of
		// a document below it.
		const target = inherited.snapshot.chain[0]?.ref;
		if (!target) throw new HierarchyUnavailableError("corrupt");
		return project({
			...inherited.snapshot,
			memberships: Object.freeze(
				inherited.snapshot.memberships.filter((membership) => !sameRef(membership.scope, target)),
			),
		});
	}
	const assignments: RoleAssignment[] = [...principal.assignments];
	// Ownership is only ever the subject's own: a group principal never owns a resource.
	if (sameRef(state.ownership.subject, principal.subject)) {
		assignments.push(
			Object.freeze({ subject: state.ownership.subject, role: configuration.ownershipRole, scope }),
		);
	}
	if (!memberships) return Object.freeze(assignments);
	const principals = requestingPrincipals(principal);
	// Read the clock at most once per binding, and only when a membership carries an expiry.
	let current: number | undefined;
	const now = () => {
		current ??= clock.now().getTime();
		return current;
	};
	for (const membership of state.memberships) {
		if (!principals.some((candidate) => sameRef(membership.subject, candidate))) continue;
		// Adapters already omit expired memberships; skipping them here too is defence in depth.
		const live = membershipLive(membership, now);
		if (live === undefined) return undefined;
		if (!live) continue;
		const policyRole = Object.hasOwn(configuration.memberRoles, membership.role)
			? configuration.memberRoles[membership.role]
			: undefined;
		if (!policyRole) return undefined;
		const assignment = Object.freeze({ subject: membership.subject, role: policyRole, scope });
		membershipEnds?.set(assignment, membershipEnd(membership));
		assignments.push(assignment);
	}
	return Object.freeze(assignments);
}

/**
 * Whether a flat (not enrolled) read of `type` is refused (`not_enrolled`): the type opts into
 * inherited access, or reaches a recursive type under the evaluating policy.
 */
export function flatDecisionRefused(
	access: Pick<SharingAccess, "policy" | "resources">,
	type: string,
): boolean {
	const configuration = Object.hasOwn(access.resources, type) ? access.resources[type] : undefined;
	return configuration?.inheritance === "ancestors" || reachesRecursiveType(access.policy, type);
}

function reachesRecursiveType(policy: RolebookPolicy, type: string): boolean {
	for (
		let current: string | undefined = type, steps = 0;
		current !== undefined && steps <= 16;
		current = policy.resources[current]?.parent, steps += 1
	)
		if (policy.resources[current]?.recursive === true) return true;
	return false;
}

/** The subject first, then its group principals: the set every access read is projected to. */
export function requestingPrincipals(principal: TenantPrincipal): readonly ResourceRef[] {
	const groups = principal.groups ?? [];
	return groups.length === 0 ? [principal.subject] : [principal.subject, ...groups];
}

/**
 * Capture a principal's group list once: a dense array of at most `MAX_GROUP_PRINCIPALS`
 * well-formed references, none equal to the subject. Duplicates are dropped. Anything else makes
 * the whole principal unusable rather than silently dropping a group, because a dropped group
 * could carry a deny.
 */
function captureGroups(
	value: unknown,
	subject: ResourceRef,
): readonly ResourceRef[] | undefined | null {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) return null;
	const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
	if (!Number.isInteger(length) || length > MAX_GROUP_PRINCIPALS) return null;
	const groups: ResourceRef[] = [];
	for (let index = 0; index < length; index += 1) {
		const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
		if (!descriptor || !("value" in descriptor)) return null;
		const group = captureRef(descriptor.value);
		if (!group || sameRef(group, subject)) return null;
		groups.push(group);
	}
	return dedupeRefs(groups);
}

/**
 * Resolve a current, eligible principal for the explicit tenant. As an `actor` it must be an
 * individual: a group principal never acts. As a `target` it may be a group, which the caller then
 * treats as a grant or invitation subject only.
 */
export async function principalFor(
	access: SharingAccess,
	context: TenantContext,
	subject = context.actor,
	role: "actor" | "target" = "actor",
): Promise<TenantPrincipal | undefined> {
	if (
		!validOpaqueId(context.tenantId) ||
		!validOpaqueId(subject.id) ||
		!validOpaqueId(subject.type)
	)
		return undefined;
	const resolved = await access.callbacks.identity.resolvePrincipal({
		tenantId: context.tenantId,
		subject,
	});
	return captureResolvedPrincipal(context, subject, resolved, role);
}

/**
 * The entry of a read-only resource decision (authorize, permissions). A first-party adapter
 * (registered entry) is entered FIRST with the raw actor: its one authoritative transaction routes
 * the tenant and, for an enrolled tenant, validates admission/policy/runtime/receipt BEFORE it
 * resolves the complete local identity and reads the resource. The generic identity callback runs
 * only after the adapter proved the tenant flat, and that flat read carries no hierarchy runtime
 * (a concurrent enrollment is refused, never served inherited after a generic gate). Third-party
 * adapters keep the generic route. `undefined`: the ordinary closed denial.
 */
export async function enterDecisionRead(
	access: SharingAccess,
	context: TenantContext,
	resource: ResourceKey,
	configuration: SharingResourceConfiguration,
	/**
	 * `describeAccess` only: read every membership (flat: unprojected; inherited: every subject on
	 * the chain, bounded), so the description lists them. The decision is unchanged.
	 */
	{ members }: { readonly members?: "all" } = {},
): Promise<
	{ readonly principal: TenantPrincipal; readonly state: SharingAccessSnapshot } | undefined
> {
	const hierarchy = hierarchyReadRuntime(access);
	const entry = hierarchyReadEntry(configuration.adapter);
	if (entry === undefined) {
		const resolved = await principalFor(access, context);
		if (!resolved) return undefined;
		const state = await readState(context, resource, configuration, resolved, undefined, {
			hierarchy,
			...(members === "all" ? { projection: false } : {}),
		});
		if (!state) return undefined;
		return { principal: qualifySnapshotPrincipal(resolved, state), state };
	}
	const actor = captureRef(context.actor);
	if (
		!actor ||
		!validOpaqueId(context.tenantId) ||
		!validOpaqueId(actor.id) ||
		!validOpaqueId(actor.type) ||
		!validOpaqueId(resource.id)
	)
		return undefined;
	const entered = await entry.read({
		tenantId: context.tenantId,
		actor: Object.freeze({ type: actor.type, id: actor.id }),
		resourceId: resource.id,
		hierarchy,
		...(members === "all" ? { members } : {}),
	});
	if (entered.kind === "inherited") {
		// A membership-bound invocation never takes the inherited identity route.
		refuseBoundRoute("inherited");
		const state = entered.state;
		if (!state || !matchesResource(context, resource, state)) return undefined;
		// Served inherited: the ONLY principal is the local one the read attached at its read point.
		const evidence = inheritedEvidence(state);
		if (!evidence || !sameRef(evidence.principal.subject, actor))
			throw new HierarchyUnavailableError("identity_unavailable");
		return { principal: evidence.principal, state };
	}
	if (entered.kind !== "flat") throw new HierarchyUnavailableError("corrupt");
	// A recursive-reaching type is never decided flat (see `bindPrincipal`); refuse by type and
	// tenant before the resource is read, so the refusal says nothing about whether it exists.
	if (flatDecisionRefused(access, resource.type))
		throw new HierarchyUnavailableError("not_enrolled");
	// Proved flat: the generic route, unchanged, and a read without the hierarchy runtime.
	const resolved = await principalFor(access, context);
	if (!resolved) return undefined;
	const state = await readState(
		context,
		resource,
		configuration,
		resolved,
		undefined,
		members === "all" ? { projection: false } : {},
	);
	if (!state) return undefined;
	// The adapter's snapshot expansion is the group set Core matches. Identity may have resolved
	// earlier; team groups from that resolution do not outrank this read.
	const principal = qualifySnapshotPrincipal(resolved, state);
	return { principal, state };
}

/** A bound flat profile refuses graph snapshots before any listing or point decision. */
export function assertFlatBoundSnapshot(state: SharingAccessSnapshot): void {
	if (
		boundInvocationActive() &&
		(graphSnapshotDecision(state) !== undefined || isUnqualifiedGraphSnapshot(state))
	)
		throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "groupGraph");
}

/**
 * Apply this snapshot's graph decision to `principal`. A snapshot from a `groupGraph` adapter
 * that did not qualify an actor (for example, a forwarding wrapper that dropped Sharing's `"all"`
 * read mark) fails closed rather than falling back to stale identity team hints.
 */
export function qualifySnapshotPrincipal(
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
): TenantPrincipal {
	assertFlatBoundSnapshot(state);
	const decision = graphSnapshotDecision(state);
	if (!decision) {
		if (isUnqualifiedGraphSnapshot(state)) throw new HierarchyUnavailableError("lineage_invalid");
		return principal;
	}
	return applyGraphSnapshotPrincipal(principal, decision);
}

function matchesResource(
	context: TenantContext,
	resource: ResourceKey,
	state: SharingAccessSnapshot,
): boolean {
	return (
		state.tenantId === context.tenantId &&
		state.resourceId === resource.id &&
		state.resource.ref.type === resource.type &&
		state.resource.ref.id === resource.id
	);
}

/** Validate an already transaction-resolved principal using the ordinary identity contract. */
export function captureResolvedPrincipal(
	context: TenantContext,
	subject: ResourceRef,
	resolved: TenantPrincipal,
	role: "actor" | "target" = "actor",
): TenantPrincipal | undefined {
	if (
		!validOpaqueId(context.tenantId) ||
		!validOpaqueId(subject.id) ||
		!validOpaqueId(subject.type)
	)
		return undefined;
	let principal: TenantPrincipal;
	try {
		// Read every field once; later checks and the authorization binding use these copies.
		const {
			eligible,
			subject: resolvedSubject,
			tenantScope,
			assignments,
			assignmentExpiries,
			authorizationFacts,
			attributes,
			group,
			groups,
		} = resolved;
		if (
			eligible !== true ||
			!sameRef(resolvedSubject, subject) ||
			!validOpaqueId(tenantScope.type) ||
			tenantScope.id !== context.tenantId
		)
			return undefined;
		const isGroup = group === true;
		if (group !== undefined && typeof group !== "boolean") return undefined;
		if (isGroup && role === "actor") return undefined;
		const capturedGroups = captureGroups(groups, resolvedSubject);
		if (capturedGroups === null || (isGroup && capturedGroups && capturedGroups.length > 0))
			return undefined;
		if (
			authorizationFacts !== undefined &&
			(!Array.isArray(authorizationFacts) ||
				authorizationFacts.some((fact) => {
					// Presence and validity judge this one observation of the end.
					const end: unknown = fact.expiresAt;
					return end !== undefined && !validEpochMs(end);
				}))
		)
			return undefined;
		let ends: readonly (number | null)[] | undefined;
		if (assignmentExpiries !== undefined) {
			if (
				!Array.isArray(assignmentExpiries) ||
				assignmentExpiries.length !== assignments.length ||
				assignmentExpiries.length > 256
			)
				return undefined;
			ends = Object.freeze([...assignmentExpiries]);
			if (ends.some((at) => at !== null && !validEpochMs(at))) return undefined;
		}
		principal = Object.freeze({
			eligible,
			subject: resolvedSubject,
			tenantScope,
			assignments,
			...(ends && { assignmentExpiries: ends }),
			...(authorizationFacts === undefined ? {} : { authorizationFacts }),
			...(attributes === undefined ? {} : { attributes }),
			...(isGroup ? { group: true } : {}),
			...(capturedGroups === undefined || capturedGroups.length === 0
				? {}
				: { groups: capturedGroups }),
		});
	} catch {
		return undefined;
	}
	return principal;
}

/**
 * Read the resource's sharing state projected to the principal's own memberships. A command that
 * changes or removes a member's role also needs that member's current role, so `member` joins the
 * projection; if that would exceed what an adapter accepts, the read is left unprojected instead
 * (marked `"all"`, so a graph adapter still qualifies the actor).
 * `projection: false` reads every membership, for a consumer such as `describeAccess()` that
 * answers with the complete list; the snapshot is validated the same way either way.
 */
export async function readState(
	context: TenantContext,
	resource: ResourceKey,
	configuration: SharingResourceConfiguration,
	principal: TenantPrincipal,
	member?: ResourceRef,
	{
		projection: projected = true,
		hierarchy,
		readAccess,
	}: {
		readonly projection?: boolean;
		/** A writer can bind the same adapter read to its open database transaction. */
		readonly readAccess?: SharingResourceConfiguration["adapter"]["readAccess"];
		/**
		 * Read-only decision paths only: the evaluating runtime, so a first-party adapter may serve an
		 * enrolled tenant from the registered hierarchy. Writers never pass it (enrolled writers stay
		 * closed until their own C integration).
		 */
		readonly hierarchy?: HierarchyReadRuntime | undefined;
	} = {},
): Promise<SharingAccessSnapshot | undefined> {
	if (!validOpaqueId(resource.id)) return undefined;
	const principals = requestingPrincipals(principal);
	const projection = member === undefined ? principals : dedupeRefs([...principals, member]);
	const projecting = projected && projection.length <= 1 + MAX_GROUP_PRINCIPALS;
	const input = {
		tenantId: context.tenantId,
		resourceId: resource.id,
		requiredEligibleSubjects: [principal.subject],
		...(hierarchy === undefined ? {} : { hierarchy }),
		...(projecting ? { requestingPrincipals: projection } : {}),
	};
	// A graph adapter replaces requested team principals with the directory's lineage. The member
	// whose role this command changes or removes must still be read, as a row on the target only.
	// Any unprojected Sharing read (a projection too large to send, or `projection: false` for
	// `describeAccess`/`explain`) is marked `"all"` so a graph adapter still qualifies the actor
	// at this read point (ROLEBOOK-111). The adapter attests what it read on the snapshot's graph
	// decision, and Sharing fails closed if a graph adapter returns an unqualified snapshot.
	if (projecting && member !== undefined) markMembershipReadTarget(input, member);
	else if (!projecting) markMembershipReadTarget(input, "all");
	const { value: state, sawGraph } = await runWithGraphReadScope(() =>
		readAccess ? readAccess(input) : configuration.adapter.readAccess(input),
	);
	if (
		!state ||
		state.tenantId !== context.tenantId ||
		state.resourceId !== resource.id ||
		state.resource.ref.type !== resource.type ||
		state.resource.ref.id !== resource.id
	) {
		return undefined;
	}
	if (sawGraph && !graphSnapshotDecision(state)) markUnqualifiedGraphSnapshot(state);
	return state;
}

/** A principal's Rolebook binding on one resource state, with the assignments it was bound with. */
export interface PrincipalBinding {
	readonly rebind: (
		assignments: readonly RoleAssignment[],
	) => BoundAuthorizer<ConcretePermission<string>>;
	readonly bound: BoundAuthorizer<ConcretePermission<string>>;
	readonly assignments: readonly RoleAssignment[];
}

/**
 * Bind the principal on this resource state. `memberships: false` leaves every stored membership
 * out, keeping only ownership and the identity adapter's own assignments: the owner's recovery
 * decisions use it so a deny a less-trusted actor attached to a group cannot lock the owner out.
 */
export function bindPrincipal(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	{
		memberships = true,
		membershipEnds,
		requestContext,
	}: {
		readonly memberships?: boolean;
		readonly membershipEnds?: Map<RoleAssignment, number>;
		/**
		 * Trusted application context merged under the reserved `tenantId` and `sharingRevision`
		 * keys, which always come from the loaded state. Only the named-query path passes one; every
		 * other caller binds exactly the reserved pair, as before.
		 */
		readonly requestContext?: Readonly<Record<string, unknown>>;
	} = {},
): PrincipalBinding | undefined {
	// An inherited snapshot is evaluated ONLY with the complete local principal resolved at its read
	// point, never with the generic pre-read callback answer (same actor required).
	const inherited = inheritedEvidence(state);
	if (inherited && !sameRef(inherited.principal.subject, principal.subject))
		throw new HierarchyUnavailableError("identity_unavailable");
	if (!inherited && flatDecisionRefused(access, state.resource.ref.type))
		// core.recursive-ancestry/1 CS-7 with `sharing.inheritance/1`: a type at or below a recursive
		// type exists only with `inheritance: "ancestors"`, and its chain is complete only when an
		// enrolled tenant's managed hierarchy supplies it. On a flat read the ancestors (or their
		// absence) are the application's: an omitted same-type ancestor, or a nested resource
		// presented as a root, would hide that ancestor's deny. Refuse rather than decide; the
		// supplied list is not read at all.
		throw new HierarchyUnavailableError("not_enrolled");
	const effective = inherited?.principal ?? principal;
	const assignments = buildAssignments(
		configuration,
		state,
		effective,
		memberships,
		access.clock,
		membershipEnds,
	);
	if (!assignments) return undefined;
	const groups = effective.groups ?? [];
	const rebind = (assignments: readonly RoleAssignment[]) =>
		access.authorizer.bind({
			subject: effective.subject,
			...(groups.length === 0 ? {} : { principals: groups }),
			assignments,
			context: Object.freeze({
				...requestContext,
				tenantId: state.tenantId,
				sharingRevision: state.sharingRevision,
			}),
		});
	return Object.freeze({ bound: rebind(assignments), rebind, assignments });
}

export function evaluate(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
	permission: string,
	options: {
		readonly memberships?: boolean;
		readonly field?: string;
		readonly requestContext?: Readonly<Record<string, unknown>>;
	} = {},
): AuthorizationDecision | undefined {
	return bindPrincipal(access, configuration, state, principal, options)?.bound.check({
		permission,
		resource: state.resource,
		...(options.field === undefined ? {} : { field: options.field }),
	});
}

/**
 * Whether a denial must hide that the resource exists. It does when the resource is neither owned
 * by nor shared with the principal or one of its groups, and the principal holds none of the
 * permissions this resource type configures, neither an action nor a management permission. Such a
 * caller is told `NOT_FOUND_OR_DENIED`, the same answer as for a missing resource, so probing IDs
 * reveals nothing. That includes a caller whose own assignments are faulty (`UNKNOWN_ROLE`,
 * `INVALID_ASSIGNMENT`): the fault is not specific to this resource, so it surfaces wherever the
 * caller owns or is a member of a resource, and hiding it costs nothing elsewhere. A caller the resource is shared with, even
 * under a role that denies everything, or one holding any of those permissions, already knows the
 * resource exists and keeps the more useful `FORBIDDEN`.
 */
export function deniedWithoutAccess(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
): boolean {
	const principals = [principal.subject, ...(principal.groups ?? [])];
	if (
		sameRef(state.ownership.subject, principal.subject) ||
		state.memberships.some((membership) =>
			principals.some((candidate) => sameRef(candidate, membership.subject)),
		)
	)
		return false;
	return lacksResourcePermission(access, configuration, state, principal);
}

/** Whether the principal lacks every configured action and management permission on the resource. */
export function lacksResourcePermission(
	access: SharingAccess,
	configuration: SharingResourceConfiguration,
	state: SharingAccessSnapshot,
	principal: TenantPrincipal,
): boolean {
	const binding = bindPrincipal(access, configuration, state, principal);
	if (!binding) return true;
	const permissions = new Set([
		...Object.values(configuration.actions),
		...Object.values(configuration.management),
	]);
	for (const permission of permissions) {
		if (binding.bound.check({ permission, resource: state.resource }).allowed) return false;
	}
	return true;
}

export async function authorize(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey; readonly action: string },
	evidence?: { evaluatedAt?: number },
): Promise<SharingDecision> {
	const captured = ownDataRecord(input);
	const resource = parseRecipientSubject(captured?.resource);
	const action = captured?.action;
	if (!resource || typeof action !== "string") {
		return Object.freeze({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	}
	const configuration = resourceConfiguration(access.resources, resource.type);
	const permission = actionPermission(configuration, action);
	if (!configuration || !permission) {
		return Object.freeze({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	}
	const entered = await enterDecisionRead(access, context, resource, configuration);
	if (!entered) return Object.freeze({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	if (evidence) {
		const inherited = inheritedEvidence(entered.state);
		if (inherited) evidence.evaluatedAt = Date.parse(inherited.readPoint.evaluatedAt);
	}
	return evaluateLoadedAccess(
		access,
		context,
		{ resource, action },
		entered.principal,
		entered.state,
	);
}

/** Canonical authorization over facts loaded by an internal transaction authority loader. */
export function evaluateLoadedAccess(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey; readonly action: string },
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
): SharingDecision {
	return evaluateLoadedFieldAccess(access, context, input, principal, state);
}

/** Internal canonical check over transaction-loaded facts for one concrete field or the resource. */
export function evaluateLoadedFieldAccess(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey; readonly action: string },
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	field?: string,
): SharingDecision {
	const captured = ownDataRecord(input);
	const resource = parseRecipientSubject(captured?.resource);
	const action = captured?.action;
	const capturedPrincipal = captureResolvedPrincipal(context, context.actor, principal);
	const configuration = resourceConfiguration(access.resources, resource?.type);
	const permission = actionPermission(configuration, action);
	if (
		!resource ||
		!configuration ||
		!permission ||
		!capturedPrincipal ||
		state.tenantId !== context.tenantId ||
		state.resourceId !== resource.id ||
		!sameRef(state.resource.ref, resource)
	) {
		return Object.freeze({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	}
	const decision = evaluate(
		access,
		configuration,
		state,
		capturedPrincipal,
		permission,
		field === undefined ? {} : { field },
	);
	if (!decision?.allowed) {
		if (deniedWithoutAccess(access, configuration, state, capturedPrincipal)) {
			return Object.freeze({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		}
		return Object.freeze({
			allowed: false,
			code: "FORBIDDEN",
			...(decision ? { decision } : {}),
		});
	}
	return Object.freeze({ allowed: true, code: "ALLOWED", decision });
}

/**
 * The named-query check: the same canonical resource-wide binding and decision as
 * `evaluateLoadedAccess`, over transaction-loaded facts, with the trusted request context merged
 * under the reserved keys. It answers only whether the action is allowed; a query never reports why
 * a candidate was denied, so the denial-code refinement of `evaluateLoadedFieldAccess` is skipped.
 *
 * `true` only for `ALLOWED` with `allowed: true`. `false` (the candidate is skipped) for
 * `EXPLICIT_DENY` or `NOT_GRANTED` with `allowed: false`, and when no binding can be built from
 * the loaded state: a live membership of a requesting principal whose role the runtime does not
 * map, for example a custom role retired after it was granted. That is the canonical denial for
 * this resource, exactly as `authorize()` denies it and `listAccessible()` skips it. (A binding
 * also cannot be built from an unusable membership expiry, but named-query hydration has already
 * filtered memberships by expiry in SQL and removed `expiresAt`, so that cannot occur here.)
 * Everything else is `undefined`, a fault the engine turns into `QUERY_UNAVAILABLE`: input that
 * does not describe the loaded state, any other Core code (`INVALID_REQUEST`, which a Core internal
 * fault also returns, `INVALID_SUBJECT`, `INVALID_ASSIGNMENT`, `UNKNOWN_ROLE`,
 * `RESOURCE_MISMATCH`), a code outside Core's union, and a decision whose `allowed` and `code`
 * disagree. Those are faults of the actor's resolved principal or of the evaluator, never an
 * empty page.
 */
export function allowedLoadedQueryAccess(
	access: SharingAccess,
	context: TenantContext,
	input: { readonly resource: ResourceKey; readonly action: string },
	principal: TenantPrincipal,
	state: SharingAccessSnapshot,
	requestContext: Readonly<Record<string, unknown>>,
): boolean | undefined {
	const resource = parseRecipientSubject(input.resource);
	const configuration = resourceConfiguration(access.resources, resource?.type);
	const permission = actionPermission(configuration, input.action);
	if (
		!resource ||
		!configuration ||
		!permission ||
		state.tenantId !== context.tenantId ||
		state.resourceId !== resource.id ||
		!sameRef(state.resource.ref, resource)
	)
		return undefined;
	// `evaluate`, split in two so that "no binding" and "no decision" stay distinct.
	const binding = bindPrincipal(access, configuration, state, principal, { requestContext });
	// No binding from this resource's loaded state: the canonical denial, not a fault.
	if (!binding) return false;
	const decision: AuthorizationDecision | undefined = binding.bound.check({
		permission,
		resource: state.resource,
	});
	return canonicalOutcome(decision);
}

/**
 * The fault distinction shared by named queries and strict listing pages: `true` for `ALLOWED`
 * with `allowed: true`, `false` for a canonical policy denial (`EXPLICIT_DENY` or `NOT_GRANTED`
 * with `allowed: false`), and `undefined` for everything else — no decision, any other Core code
 * (`INVALID_REQUEST`, `INVALID_SUBJECT`, `INVALID_ASSIGNMENT`, `UNKNOWN_ROLE`,
 * `RESOURCE_MISMATCH`), a code outside Core's union, or `allowed` disagreeing with `code`. Those
 * are faults of the resolved principal or the evaluator, never a denial a page may omit.
 */
export function canonicalOutcome(decision: AuthorizationDecision | undefined): boolean | undefined {
	// A check that answers nothing is an evaluator fault.
	if (!decision) return undefined;
	const { allowed, code } = decision;
	if (code === "ALLOWED") return allowed === true ? true : undefined;
	if (code === "EXPLICIT_DENY" || code === "NOT_GRANTED")
		return allowed === false ? false : undefined;
	return undefined;
}
