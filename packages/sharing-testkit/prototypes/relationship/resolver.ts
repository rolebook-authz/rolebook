/**
 * ROLEBOOK-71 prototype A: authoritative relationship resolution into Core snapshots.
 *
 * `resolve()` turns relationship data into the flat `BindInput` and `TrustedResource` that Core
 * already accepts, refuses it with a typed `unavailable` reason, or reports a shape this chosen
 * union-only resolver cannot express as `unsupported`. It never decides access: a resolved result
 * is decided by the real Core through `decide()`. Test-only research code.
 */
import {
	type AuthorizationDecision,
	type BindInput,
	createAuthorizer,
	type RoleAssignment,
	type RolebookPolicy,
	type TrustedResource,
} from "@rolebook/core";
import {
	type Bounds,
	type CheckRequestSpec,
	compareRefs,
	compareStrings,
	conditionTruth,
	contentDigest,
	createMeter,
	DEFAULT_BOUNDS,
	type Dependencies,
	firstReason,
	indexWorld,
	type LinkVersion,
	linkVersion,
	readBounded,
	readMemberships,
	type ReadMeter,
	readSubjectGraph,
	refKey,
	type RelationModel,
	type ResourceMembership,
	type SubjectGraph,
	TRUE,
	UNKNOWN,
	type Unavailable,
	type UnavailableReason,
	type Unsupported,
	usesIntersectionOrExclusion,
	walkChain,
	type World,
	type WorldIndex,
	type WorldResource,
} from "./model.js";

export interface Resolved {
	readonly status: "resolved";
	readonly bind: BindInput;
	readonly resource: TrustedResource;
	readonly dependencies: Dependencies;
}

export type Resolution = Resolved | Unavailable | Unsupported;

export interface ResolveOptions {
	readonly bounds?: Bounds;
	/** Relation definitions from the case; A supports only union of roles (S71-3). */
	readonly relations?: RelationModel;
	/** A prebuilt index of `world` (the store), so a listing does not rebuild it per resource. */
	readonly index?: WorldIndex;
	/** The subject's stage-2 read, reused by a listing or preflight instead of reading it again. */
	readonly graph?: SubjectGraph;
	/** Work counters, for tests and measurement only. */
	readonly meter?: ReadMeter;
}

const unavailable = (reasons: ReadonlySet<UnavailableReason>): Unavailable => ({
	status: "unavailable",
	reason: firstReason(reasons) as UnavailableReason,
});

/**
 * Does the chain have exactly Core's typed ancestry for this policy? Core requires each ancestor
 * to be the declared parent type of the one below and the last one to be a root type, and a type
 * cannot be its own parent, so a folder inside a folder can never be expressed (S71-2).
 */
export function coreAncestrySupported(
	policy: RolebookPolicy,
	chain: readonly { readonly type: string }[],
): boolean {
	// Exactly Core's rule: every type is declared, each entry's declared parent is the next entry's
	// type, and the last entry's type declares no parent. A parentless resource of a type that
	// declares one stops before the root, which Core refuses, so it is not accepted here either.
	return chain.every((entry, position) => {
		const definition = policy.resources[entry.type] as { readonly parent?: string } | undefined;
		return definition !== undefined && definition.parent === chain[position + 1]?.type;
	});
}

/** Stage 2 findings: the read's own reasons, plus context_required for an unknown link it read. */
export function subjectStageReasons(
	graph: SubjectGraph,
	context: CheckRequestSpec["context"],
): Set<UnavailableReason> {
	const reasons = new Set(graph.reasons);
	const read = [
		...graph.memberLinks.filter((link) => graph.groups.has(refKey(link.group))),
		...graph.parentLinks.filter((link) => graph.groups.has(refKey(link.parent))),
	];
	if (read.some((link) => conditionTruth(link.condition, context) === UNKNOWN))
		reasons.add("context_required");
	return reasons;
}

/**
 * Resolve one check request into Core input, or refuse it. Never partial, never order dependent.
 * The read runs in stages, each canonical and bounded (section 3.3 of the decision record):
 * 1 the request's references, 2 the subject's groups, 3 the target's chain, 4 the memberships.
 * The first stage with any finding ends the resolution and reports its highest-ranked finding;
 * later stages are not read. Only then are the shapes A cannot express checked.
 */
export function resolve(
	world: World,
	request: CheckRequestSpec,
	policy: RolebookPolicy,
	options: ResolveOptions = {},
): Resolution {
	const bounds = options.bounds ?? DEFAULT_BOUNDS;
	const index = options.index ?? indexWorld(world);
	const meter = options.meter ?? createMeter();
	// Stage 1: the request's own references.
	const reasons = new Set<UnavailableReason>();
	const subject = index.subjects.get(refKey(request.subject));
	const target = index.resources.get(refKey(request.resource));
	if (subject === undefined || target === undefined) reasons.add("dangling_link");
	if (subject !== undefined && subject.tenant !== request.tenant) reasons.add("cross_tenant_link");
	if (target !== undefined && target.tenant !== request.tenant) reasons.add("cross_tenant_link");
	if (subject === undefined || target === undefined || reasons.size > 0)
		return unavailable(reasons);

	// Stage 2: the subject's groups. Q6: an unknown link read makes the whole resolution unavailable.
	const graph = options.graph ?? readSubjectGraph(index, subject, bounds, meter);
	const subjectReasons = subjectStageReasons(graph, request.context);
	if (subjectReasons.size > 0) return unavailable(subjectReasons);

	// Stage 3: the target's chain.
	const walk = walkChain(index, target, request.tenant, bounds.ancestry, meter);
	if (walk.reasons.size > 0) return unavailable(walk.reasons);

	// Stage 4: the memberships. Q3: the target's own stay "self"; an ancestor's apply to its
	// descendants, but only when the target's type inherits.
	const inherits = world.inheritingTypes.includes(target.type);
	const scopes = inherits ? walk.chain : walk.chain.slice(0, 1);
	const holders = [refKey(subject), ...graph.groups.keys()];
	const read = readMemberships(index, scopes, holders, bounds, meter);
	const holds = (link: { readonly condition?: ResourceMembership["condition"] }) =>
		conditionTruth(link.condition, request.context) === TRUE;
	const reached = new Set(graph.memberLinks.filter(holds).map((link) => refKey(link.group)));
	const pending = [...reached];
	while (pending.length > 0) {
		const key = pending.pop() as string;
		for (const link of graph.parentLinks) {
			if (refKey(link.child) !== key || !holds(link) || reached.has(refKey(link.parent))) continue;
			reached.add(refKey(link.parent));
			pending.push(refKey(link.parent));
		}
	}
	const effective = new Set([refKey(subject), ...reached]);
	const assignments = new Map<string, RoleAssignment>();
	for (const membership of read.rows) {
		if (conditionTruth(membership.condition, request.context) === UNKNOWN)
			reasons.add("context_required");
		if (holds(membership) && effective.has(refKey(membership.principal))) {
			const assignment = toAssignment(membership, target);
			assignments.set(JSON.stringify(assignment), assignment);
		}
	}
	if (assignments.size > bounds.assignments) reasons.add("assignment_cap");
	if (read.over) reasons.add("read_bound_exceeded");
	if (reasons.size > 0) return unavailable(reasons);

	// Shapes A cannot express come after every unavailable reason (precedence table).
	if (!coreAncestrySupported(policy, walk.chain))
		return { status: "unsupported", reason: "unsupported_core_ancestry" };
	// Core refuses a permission that is not one the policy declares for the target's type
	// (RESOURCE_MISMATCH or INVALID_REQUEST), so A does not hand it over either.
	const colon = request.permission.indexOf(":");
	const actions = (policy.resources[target.type] as { readonly actions: readonly string[] })
		.actions;
	if (
		request.permission.slice(0, colon) !== target.type ||
		!actions.includes(request.permission.slice(colon + 1))
	)
		return { status: "unsupported", reason: "unsupported_permission" };
	const relation = options.relations?.[request.permission];
	if (relation !== undefined && usesIntersectionOrExclusion(relation))
		return { status: "unsupported", reason: "unsupported_relation" };

	const principals = [...reached]
		.map((key) => {
			const group = index.groups.get(key) as { readonly type: string; readonly id: string };
			return { type: group.type, id: group.id };
		})
		.sort(compareRefs);
	const bind: BindInput = {
		subject: { type: subject.type, id: subject.id },
		...(principals.length === 0 ? {} : { principals }),
		assignments: [...assignments.entries()]
			.sort(([left], [right]) => compareStrings(left, right))
			.map(([, assignment]) => assignment),
		...(request.context === undefined ? {} : { context: request.context }),
	};
	const scopeKeys = new Set(scopes.map(refKey));
	const rowsOf = (resource: WorldResource) =>
		read.rows
			.filter((row) => refKey(row.resource) === refKey(resource))
			.sort((left, right) => compareStrings(left.id, right.id))
			.map(linkVersion);
	return {
		status: "resolved",
		bind,
		resource: {
			ref: { type: target.type, id: target.id },
			ancestors: walk.chain.slice(1).map((ancestor) => ({ type: ancestor.type, id: ancestor.id })),
			attributes: {},
		},
		dependencies: {
			policyRevision: world.policyRevision,
			policyDigest: policyDigest(policy, options.relations),
			contextDigest: contentDigest(request.context ?? {}),
			inheritingTypes: [...world.inheritingTypes].sort(compareStrings),
			bounds,
			subject: {
				type: subject.type,
				id: subject.id,
				tenant: subject.tenant,
				groupMemberships: graph.memberLinks.map(linkVersion),
			},
			groups: [...graph.groups.values()].sort(compareRefs).map((group) => ({
				type: group.type,
				id: group.id,
				tenant: group.tenant,
				incarnation: group.incarnation,
				parentLinks: graph.parentLinks
					.filter((link) => refKey(link.child) === refKey(group))
					.map(linkVersion),
			})),
			resources: walk.chain.map((resource) => ({
				type: resource.type,
				id: resource.id,
				tenant: resource.tenant,
				incarnation: resource.incarnation,
				sharingRevision: resource.sharingRevision,
				...(resource.parent === undefined ? {} : { parentVersion: resource.parent.version }),
				...(scopeKeys.has(refKey(resource)) ? { memberships: rowsOf(resource) } : {}),
			})),
		},
	};
}

export function policyDigest(policy: RolebookPolicy, relations: RelationModel = {}): string {
	return contentDigest({ policy, relations });
}

function toAssignment(membership: ResourceMembership, target: WorldResource): RoleAssignment {
	const self = refKey(membership.resource) === refKey(target);
	return {
		subject: { type: membership.principal.type, id: membership.principal.id },
		role: membership.role,
		scope: {
			resource: { type: membership.resource.type, id: membership.resource.id },
			appliesTo: self ? "self" : "descendants",
		},
	};
}

/** The only codes Core gives an input it accepts; anything else is an input A must never produce. */
const ACCEPTED_CODES: ReadonlySet<string> = new Set(["ALLOWED", "NOT_GRANTED", "EXPLICIT_DENY"]);

/**
 * The real Core decides a resolved request; nothing here re-implements its rules. A resolved input
 * that Core refuses (INVALID_*, UNKNOWN_ROLE, RESOURCE_MISMATCH) is a defect in the resolver, so it
 * throws instead of passing the refusal on as an ordinary denial.
 */
export function decide(
	policy: RolebookPolicy,
	resolution: Resolved,
	permission: string,
): AuthorizationDecision {
	const decision = createAuthorizer(policy).check({
		...resolution.bind,
		permission,
		resource: resolution.resource,
	});
	if (!ACCEPTED_CODES.has(decision.code))
		throw new Error(`Approach A handed Core an input it refuses: ${decision.code}.`);
	return decision;
}

/** Compare a recorded set with the store, fetching at most one row more than was recorded. */
const sameLinks = (recorded: readonly LinkVersion[], current: readonly LinkVersion[] | undefined) =>
	JSON.stringify(recorded) ===
	JSON.stringify(readBounded(current, recorded.length).rows.map(linkVersion));

/**
 * Q10, S71-1: re-read every recorded key and compare it whole. Because each examined set is
 * recorded complete (including empty sets), a link added to any of them, a recreated group or
 * resource, a reparented ancestor, a changed policy or a changed context makes the proof stale,
 * even when no recorded edge changed. Each set is re-read with at most one row more than was
 * recorded, so the check is bounded like the resolution.
 */
export function isProofCurrent(
	dependencies: Dependencies,
	world: World,
	policy: RolebookPolicy,
	request: CheckRequestSpec,
	options: { readonly relations?: RelationModel; readonly bounds?: Bounds } = {},
): boolean {
	const index = indexWorld(world);
	if (
		dependencies.policyRevision !== world.policyRevision ||
		dependencies.policyDigest !== policyDigest(policy, options.relations) ||
		dependencies.contextDigest !== contentDigest(request.context ?? {}) ||
		JSON.stringify(dependencies.inheritingTypes) !==
			JSON.stringify([...world.inheritingTypes].sort(compareStrings)) ||
		JSON.stringify(dependencies.bounds) !== JSON.stringify(options.bounds ?? DEFAULT_BOUNDS)
	)
		return false;
	const subject = index.subjects.get(refKey(dependencies.subject));
	if (
		subject === undefined ||
		subject.tenant !== dependencies.subject.tenant ||
		!sameLinks(
			dependencies.subject.groupMemberships,
			index.memberLinksBySubject.get(refKey(subject)),
		)
	)
		return false;
	for (const recorded of dependencies.groups) {
		const group = index.groups.get(refKey(recorded));
		if (
			group === undefined ||
			group.tenant !== recorded.tenant ||
			group.incarnation !== recorded.incarnation ||
			!sameLinks(recorded.parentLinks, index.parentLinksByChild.get(refKey(group)))
		)
			return false;
	}
	const holders = [refKey(subject), ...dependencies.groups.map(refKey)];
	return dependencies.resources.every((recorded, position) => {
		const resource = index.resources.get(refKey(recorded));
		if (resource === undefined) return false;
		const next = dependencies.resources[position + 1];
		const parentMatches =
			next === undefined
				? resource.parent === undefined
				: resource.parent !== undefined &&
					refKey(resource.parent) === refKey(next) &&
					resource.parent.version === recorded.parentVersion;
		const memberships = recorded.memberships;
		const current =
			memberships === undefined
				? undefined
				: readMemberships(index, [resource], holders, {
						...DEFAULT_BOUNDS,
						membershipRows: memberships.length,
					});
		return (
			parentMatches &&
			resource.tenant === recorded.tenant &&
			resource.incarnation === recorded.incarnation &&
			resource.sharingRevision === recorded.sharingRevision &&
			(memberships === undefined ||
				(current?.over === false &&
					sameLinks(
						memberships,
						[...current.rows].sort((left, right) => compareStrings(left.id, right.id)),
					)))
		);
	});
}
