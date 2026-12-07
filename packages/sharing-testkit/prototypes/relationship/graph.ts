/**
 * ROLEBOOK-71 prototype B: a small separate graph evaluator with typed relations, union,
 * intersection and exclusion, over the same world, bounded read, bounds and unavailable reasons as
 * prototype A.
 *
 * It is a comparison instrument only. It does not call Core and has no notion of Core's typed
 * ancestry: it answers "does the subject hold this permission" from relation expressions, with
 * three-valued logic for conditional edges, from fixture data alone. Test-only research code.
 */
import type { RolebookPolicy } from "@rolebook/core";
import {
	type Bounds,
	type CheckRequestSpec,
	compareRefs,
	compareStrings,
	conditionTruth,
	createMeter,
	DEFAULT_BOUNDS,
	FALSE,
	firstReason,
	indexWorld,
	type ListRequestSpec,
	type MovePreflightSpec,
	movedWorld,
	readBounded,
	readMemberships,
	type ReadMeter,
	readSubjectGraph,
	readSubtree,
	type Ref,
	refKey,
	type RelationExpr,
	type RelationModel,
	type SubjectGraph,
	TRUE,
	type Truth,
	UNKNOWN,
	type Unavailable,
	type UnavailableReason,
	walkChain,
	type World,
	type WorldIndex,
} from "./model.js";
import { subjectStageReasons } from "./resolver.js";

export type GraphDecision = { readonly status: "decided"; readonly allowed: boolean } | Unavailable;
export type GraphListing =
	| { readonly status: "listed"; readonly resources: readonly string[] }
	| Unavailable;

interface PolicyRuleShape {
	readonly effect: string;
	readonly permission: string;
	readonly where?: unknown;
	readonly fields?: unknown;
}

/**
 * The policy as a relation: the union of roles with an unconditional, field-free allow, minus the
 * union of roles with a deny. That is Core's answer for such rules, and it is where B and A agree.
 */
export function derivedRelation(policy: RolebookPolicy, permission: string): RelationExpr {
	const type = permission.slice(0, permission.indexOf(":"));
	const allow: RelationExpr[] = [];
	const deny: RelationExpr[] = [];
	for (const role of Object.keys(policy.roles).sort(compareStrings)) {
		let allows = false;
		let denies = false;
		for (const rule of closure(policy, role, new Set())) {
			if (rule.permission !== permission && rule.permission !== `${type}:*`) continue;
			if (rule.where !== undefined)
				throw new Error("Approach B does not evaluate policy conditions.");
			if (rule.effect === "deny") denies = true;
			else if (rule.fields === undefined) allows = true;
		}
		if (allows) allow.push({ role });
		if (denies) deny.push({ role });
	}
	return { exclusion: { base: { union: allow }, subtract: { union: deny } } };
}

function closure(policy: RolebookPolicy, role: string, seen: Set<string>): PolicyRuleShape[] {
	if (seen.has(role)) return [];
	seen.add(role);
	const definition = policy.roles[role] as {
		readonly rules: readonly PolicyRuleShape[];
		readonly inherits?: readonly string[];
	};
	return [
		...definition.rules,
		...(definition.inherits ?? []).flatMap((parent) => closure(policy, parent, seen)),
	];
}

/** Kleene logic: union is max, intersection is min, exclusion is base AND NOT subtract. */
function evaluateExpr(expr: RelationExpr, roleTruth: (role: string) => Truth): Truth {
	if ("role" in expr) return roleTruth(expr.role);
	if ("union" in expr)
		return expr.union.reduce<Truth>(
			(truth, part) => Math.max(truth, evaluateExpr(part, roleTruth)) as Truth,
			FALSE,
		);
	if ("intersection" in expr)
		return expr.intersection.reduce<Truth>(
			(truth, part) => Math.min(truth, evaluateExpr(part, roleTruth)) as Truth,
			TRUE,
		);
	const base = evaluateExpr(expr.exclusion.base, roleTruth);
	const subtract = evaluateExpr(expr.exclusion.subtract, roleTruth);
	return Math.min(base, TRUE - subtract) as Truth;
}

export interface GraphOptions {
	readonly bounds?: Bounds;
	readonly index?: WorldIndex;
	readonly graph?: SubjectGraph;
	readonly meter?: ReadMeter;
}

/**
 * B's check. It reads through the same staged, bounded reads as A (stages 1 to 4) and reports a
 * stage's findings by the same table; it differs in evaluation, which is lazy three-valued logic
 * over relation expressions instead of Core.
 */
export function graphCheck(
	world: World,
	request: CheckRequestSpec,
	policy: RolebookPolicy,
	model: RelationModel = {},
	options: GraphOptions = {},
): GraphDecision {
	const bounds = options.bounds ?? DEFAULT_BOUNDS;
	const index = options.index ?? indexWorld(world);
	const meter = options.meter ?? createMeter();
	const subject = index.subjects.get(refKey(request.subject));
	const target = index.resources.get(refKey(request.resource));
	if (subject === undefined || target === undefined)
		return { status: "unavailable", reason: "dangling_link" };
	if (subject.tenant !== request.tenant || target.tenant !== request.tenant)
		return { status: "unavailable", reason: "cross_tenant_link" };
	const graph = options.graph ?? readSubjectGraph(index, subject, bounds, meter);
	// After a failed read the table decides, so a missing context read in the stage still ranks.
	if (graph.reasons.size > 0)
		return {
			status: "unavailable",
			reason: firstReason(subjectStageReasons(graph, request.context)) as UnavailableReason,
		};
	const walk = walkChain(index, target, request.tenant, bounds.ancestry, meter);
	if (walk.reasons.size > 0)
		return { status: "unavailable", reason: firstReason(walk.reasons) as UnavailableReason };
	const scopes = world.inheritingTypes.includes(target.type) ? walk.chain : [target];
	const read = readMemberships(
		index,
		scopes,
		[refKey(subject), ...graph.groups.keys()],
		bounds,
		meter,
	);

	// Each group is as true as its best path, and a path as true as its weakest link.
	const truth = new Map<string, Truth>([[refKey(subject), TRUE]]);
	const edges = [
		...graph.memberLinks.map((link) => ({ from: refKey(subject), to: refKey(link.group), link })),
		...graph.parentLinks.map((link) => ({
			from: refKey(link.child),
			to: refKey(link.parent),
			link,
		})),
	];
	let changed = true;
	while (changed) {
		changed = false;
		for (const edge of edges) {
			const through = Math.min(
				truth.get(edge.from) ?? FALSE,
				conditionTruth(edge.link.condition, request.context),
			) as Truth;
			if (through > (truth.get(edge.to) ?? FALSE)) {
				truth.set(edge.to, through);
				changed = true;
			}
		}
	}
	const tuples = read.rows
		.map((membership) => ({
			membership,
			truth: Math.min(
				truth.get(refKey(membership.principal)) ?? FALSE,
				conditionTruth(membership.condition, request.context),
			) as Truth,
		}))
		.filter((tuple) => tuple.truth >= UNKNOWN);
	const distinct = new Set(
		tuples.map(({ membership }) =>
			JSON.stringify([refKey(membership.principal), membership.role, refKey(membership.resource)]),
		),
	);
	if (read.over || distinct.size > bounds.assignments) {
		const failed = new Set<UnavailableReason>();
		if (read.over) failed.add("read_bound_exceeded");
		if (distinct.size > bounds.assignments) failed.add("assignment_cap");
		if (read.rows.some((row) => conditionTruth(row.condition, request.context) === UNKNOWN))
			failed.add("context_required");
		return { status: "unavailable", reason: firstReason(failed) as UnavailableReason };
	}
	const roleTruth = (role: string): Truth =>
		tuples
			.filter((tuple) => tuple.membership.role === role)
			.reduce<Truth>((best, tuple) => Math.max(best, tuple.truth) as Truth, FALSE);
	const expr = model[request.permission] ?? derivedRelation(policy, request.permission);
	const answer = evaluateExpr(expr, roleTruth);
	if (answer === UNKNOWN) return { status: "unavailable", reason: "context_required" };
	return { status: "decided", allowed: answer === TRUE };
}

/** B reads the subject once per operation; B stays lazy about context, so only the read's own findings refuse. */
function graphSubject(
	index: WorldIndex,
	subject: Ref,
	tenant: string,
	context: CheckRequestSpec["context"],
	bounds: Bounds,
	meter: ReadMeter,
): SubjectGraph | Unavailable {
	const found = index.subjects.get(refKey(subject));
	if (found === undefined) return { status: "unavailable", reason: "dangling_link" };
	if (found.tenant !== tenant) return { status: "unavailable", reason: "cross_tenant_link" };
	const graph = readSubjectGraph(index, found, bounds, meter);
	if (graph.reasons.size === 0) return graph;
	return {
		status: "unavailable",
		reason: firstReason(subjectStageReasons(graph, context)) as UnavailableReason,
	};
}

/**
 * B's listing, with the same bounds as A's: the subject is read once, at most `listResources`
 * resources of the type are read, and any single unavailable result makes the listing unavailable.
 */
export function graphList(
	world: World,
	request: ListRequestSpec,
	policy: RolebookPolicy,
	model: RelationModel = {},
	options: GraphOptions = {},
): GraphListing {
	const bounds = options.bounds ?? DEFAULT_BOUNDS;
	const meter = options.meter ?? createMeter();
	const index = indexWorld(world);
	const graph = graphSubject(
		index,
		request.subject,
		request.tenant,
		request.context,
		bounds,
		meter,
	);
	if ("status" in graph) return graph;
	const scan = readBounded(
		index.resourcesByTenantType.get(`${request.tenant}|${request.resourceType}`),
		bounds.listResources,
	);
	meter.resourcesExamined += scan.rows.length;
	if (scan.over) return { status: "unavailable", reason: "read_bound_exceeded" };
	const reasons = new Set<UnavailableReason>();
	const allowed: string[] = [];
	for (const resource of scan.rows) {
		const decision = graphCheck(
			world,
			{
				kind: "check",
				tenant: request.tenant,
				subject: request.subject,
				permission: request.permission,
				resource: { type: resource.type, id: resource.id },
				...(request.context === undefined ? {} : { context: request.context }),
			},
			policy,
			model,
			{ bounds, index, graph, meter },
		);
		if (decision.status === "unavailable") reasons.add(decision.reason);
		else if (decision.allowed) allowed.push(resource.id);
	}
	const reason = firstReason(reasons);
	if (reason !== undefined) return { status: "unavailable", reason };
	return { status: "listed", resources: allowed.sort(compareStrings) };
}

export type GraphPreflight =
	| {
			readonly status: "preflight";
			readonly widened: readonly { readonly resource: Ref; readonly subjects: readonly Ref[] }[];
	  }
	| Unavailable;

/** Q13 in graph terms, with the same bounds as A: subjects allowed after the move only. */
export function graphPreflight(
	world: World,
	request: MovePreflightSpec,
	policy: RolebookPolicy,
	model: RelationModel = {},
	options: GraphOptions = {},
): GraphPreflight {
	const bounds = options.bounds ?? DEFAULT_BOUNDS;
	const meter = options.meter ?? createMeter();
	if (request.subjects.length > bounds.preflightSubjects)
		return { status: "unavailable", reason: "read_bound_exceeded" };
	const before = indexWorld(world);
	const moved = before.resources.get(refKey(request.resource));
	if (moved === undefined || !before.resources.has(refKey(request.newParent)))
		return { status: "unavailable", reason: "dangling_link" };
	const permissionType = request.permission.slice(0, request.permission.indexOf(":"));
	const subtree = readSubtree(before, moved, request.tenant, bounds, meter);
	if (subtree.reason !== undefined) return { status: "unavailable", reason: subtree.reason };
	const after = movedWorld(world, request.resource, request.newParent);
	const afterIndex = indexWorld(after);
	const reasons = new Set<UnavailableReason>();
	const graphs = new Map<string, SubjectGraph>();
	const subjects = [...request.subjects].sort(compareRefs);
	for (const subject of subjects) {
		const graph = graphSubject(before, subject, request.tenant, request.context, bounds, meter);
		if ("status" in graph) reasons.add(graph.reason);
		else graphs.set(refKey(subject), graph);
	}
	const widened: { resource: Ref; subjects: Ref[] }[] = [];
	for (const resource of subtree.resources.filter((entry) => entry.type === permissionType)) {
		const gained: Ref[] = [];
		for (const subject of subjects) {
			const graph = graphs.get(refKey(subject));
			if (graph === undefined) continue;
			const check: CheckRequestSpec = {
				kind: "check",
				tenant: request.tenant,
				subject,
				permission: request.permission,
				resource,
				...(request.context === undefined ? {} : { context: request.context }),
			};
			const was = graphCheck(world, check, policy, model, { bounds, index: before, graph, meter });
			const will = graphCheck(after, check, policy, model, {
				bounds,
				index: afterIndex,
				graph,
				meter,
			});
			if (was.status === "unavailable") reasons.add(was.reason);
			if (will.status === "unavailable") reasons.add(will.reason);
			if (was.status === "decided" && will.status === "decided" && will.allowed && !was.allowed)
				gained.push({ type: subject.type, id: subject.id });
		}
		if (gained.length > 0) widened.push({ resource, subjects: gained });
	}
	const reason = firstReason(reasons);
	if (reason !== undefined) return { status: "unavailable", reason };
	return { status: "preflight", widened };
}
