/**
 * ROLEBOOK-71 prototype A: listing (Q12, S71-4) and the move preflight (Q13, S71-4), each with a
 * stated per-operation work bound. Test-only research code.
 */
import type { RolebookPolicy } from "@rolebook/core";
import {
	type Bounds,
	type CheckRequestSpec,
	compareRefs,
	compareStrings,
	createMeter,
	DEFAULT_BOUNDS,
	firstReason,
	firstRefusal,
	indexWorld,
	type ListRequestSpec,
	type MovePreflightSpec,
	movedWorld,
	readBounded,
	type ReadMeter,
	readSubjectGraph,
	readSubtree,
	type Ref,
	refKey,
	type RelationModel,
	type SubjectGraph,
	type Unavailable,
	type Unsupported,
	type World,
	type WorldIndex,
} from "./model.js";
import { decide, resolve, subjectStageReasons } from "./resolver.js";

export type Listing =
	| { readonly status: "listed"; readonly resources: readonly string[] }
	| Unavailable
	| Unsupported;

export interface ApproachOptions {
	readonly bounds?: Bounds;
	readonly relations?: RelationModel;
	/** Work counters, for tests and measurement only. */
	readonly meter?: ReadMeter;
}

const refused = (reason: Unavailable["reason"]): Unavailable => ({ status: "unavailable", reason });

/**
 * Stage 1 and 2 for an operation over many resources: the subject is read once, and an operation
 * whose subject cannot be resolved is refused whole, before any resource is read.
 */
export function readOperationSubject(
	index: WorldIndex,
	subject: Ref,
	tenant: string,
	context: CheckRequestSpec["context"],
	bounds: Bounds,
	meter: ReadMeter,
): SubjectGraph | Unavailable {
	const found = index.subjects.get(refKey(subject));
	if (found === undefined) return refused("dangling_link");
	if (found.tenant !== tenant) return refused("cross_tenant_link");
	const graph = readSubjectGraph(index, found, bounds, meter);
	const reason = firstReason(subjectStageReasons(graph, context));
	return reason === undefined ? graph : refused(reason);
}

function checkOf(
	request: {
		readonly tenant: string;
		readonly permission: string;
		readonly context?: CheckRequestSpec["context"];
	},
	subject: Ref,
	resource: Ref,
): CheckRequestSpec {
	return {
		kind: "check",
		tenant: request.tenant,
		subject,
		permission: request.permission,
		resource: { type: resource.type, id: resource.id },
		...(request.context === undefined ? {} : { context: request.context }),
	};
}

/**
 * The complete set of resources of one type the subject may use, or a whole-operation refusal.
 * The subject is read once; the resources of the type are read through the (tenant, type) index,
 * at most `listResources` of them (more is read_bound_exceeded); each is resolved (stages 3 and 4)
 * and every resolved one is decided by the real Core. If any single result is unavailable (or
 * unsupported), so is the listing: nothing is omitted while the listing reports completeness.
 * Work: one subject read, `listResources + 1` resources fetched, and per resource one chain walk
 * and one membership read.
 */
export function list(
	world: World,
	request: ListRequestSpec,
	policy: RolebookPolicy,
	options: ApproachOptions = {},
): Listing {
	const bounds = options.bounds ?? DEFAULT_BOUNDS;
	const meter = options.meter ?? createMeter();
	const index = indexWorld(world);
	const graph = readOperationSubject(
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
	if (scan.over) return refused("read_bound_exceeded");
	const refusals: (Unavailable | Unsupported)[] = [];
	const allowed: string[] = [];
	for (const resource of scan.rows) {
		const resolution = resolve(world, checkOf(request, request.subject, resource), policy, {
			...options,
			bounds,
			index,
			graph,
			meter,
		});
		if (resolution.status !== "resolved") refusals.push(resolution);
		else if (decide(policy, resolution, request.permission).allowed) allowed.push(resource.id);
	}
	return firstRefusal(refusals) ?? { status: "listed", resources: allowed.sort(compareStrings) };
}

export interface Widening {
	readonly resource: Ref;
	readonly subjects: readonly Ref[];
}

export type Preflight =
	| { readonly status: "preflight"; readonly widened: readonly Widening[] }
	| Unavailable
	| Unsupported;

/**
 * Q13: for an explicit finite subject universe (at most `preflightSubjects`), a permission and a
 * context, which subjects are allowed on the moved resource or a resource below it (at most
 * `preflightResources` in all) after the move but not before. The two worlds differ only by the
 * moved resource's parent link and its version; group data is unchanged, so each subject is read
 * once and the read serves both worlds. Effective decisions are compared, so widening by removing
 * an inherited deny is found even when no allow row is added. Any unavailable or unsupported input
 * makes the comparison so. It grants no authority. Work: at most `preflightSubjects` subject reads,
 * `preflightResources + 1` resources fetched for the subtree, and two resolutions (stages 3 and 4)
 * per resource and subject.
 */
export function previewMove(
	world: World,
	request: MovePreflightSpec,
	policy: RolebookPolicy,
	options: ApproachOptions = {},
): Preflight {
	const bounds = options.bounds ?? DEFAULT_BOUNDS;
	const meter = options.meter ?? createMeter();
	if (request.subjects.length > bounds.preflightSubjects) return refused("read_bound_exceeded");
	const before = indexWorld(world);
	const moved = before.resources.get(refKey(request.resource));
	if (moved === undefined || !before.resources.has(refKey(request.newParent)))
		return refused("dangling_link");
	// Only resources of the permission's type can be checked for it; others in the subtree are moved along.
	const permissionType = request.permission.slice(0, request.permission.indexOf(":"));
	const subtree = readSubtree(before, moved, request.tenant, bounds, meter);
	if (subtree.reason !== undefined) return refused(subtree.reason);
	const after = movedWorld(world, request.resource, request.newParent);
	const afterIndex = indexWorld(after);
	const refusals: (Unavailable | Unsupported)[] = [];
	const graphs = new Map<string, SubjectGraph>();
	const subjects = [...request.subjects].sort(compareRefs);
	for (const subject of subjects) {
		const graph = readOperationSubject(
			before,
			subject,
			request.tenant,
			request.context,
			bounds,
			meter,
		);
		if ("status" in graph) refusals.push(graph);
		else graphs.set(refKey(subject), graph);
	}
	const widened: Widening[] = [];
	for (const resource of subtree.resources.filter((entry) => entry.type === permissionType)) {
		const gained: Ref[] = [];
		for (const subject of subjects) {
			const graph = graphs.get(refKey(subject));
			if (graph === undefined) continue;
			const check = checkOf(request, subject, resource);
			const shared = { ...options, bounds, graph, meter };
			const was = resolve(world, check, policy, { ...shared, index: before });
			const will = resolve(after, check, policy, { ...shared, index: afterIndex });
			if (was.status !== "resolved") refusals.push(was);
			if (will.status !== "resolved") refusals.push(will);
			if (was.status !== "resolved" || will.status !== "resolved") continue;
			if (
				decide(policy, will, request.permission).allowed &&
				!decide(policy, was, request.permission).allowed
			)
				gained.push({ type: subject.type, id: subject.id });
		}
		if (gained.length > 0) widened.push({ resource, subjects: gained });
	}
	return firstRefusal(refusals) ?? { status: "preflight", widened };
}
