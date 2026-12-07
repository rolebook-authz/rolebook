import type { ResourceRef } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import {
	captureGroupGraphProfile,
	captureGroupRef,
	compareGroupRefs,
	edgeParent,
	GROUP_GRAPH_MAX_GROUPS,
	type GroupGraphClosure,
	type GroupGraphClosureNode,
	type GroupGraphClosureReader,
	type GroupGraphProfile,
	type GroupGraphReaderViolation,
	type GroupGraphStructuralFinding,
	type GroupRegistryReader,
	groupGraphKey,
	walkGroupGraphClosure,
} from "./group-graph-structure.js";

/**
 * Pure nested-team lineage resolution (nested teams D, contract v4, section 6). Internal only.
 *
 * Given one subject's complete direct groups and a reader bound to one database snapshot, expand
 * the complete bounded upward closure into a flat, deduplicated, UTF-16-sorted group principal
 * list for Core, with per-node complete parent-set witnesses and contributing direct groups. The
 * whole resolution refuses on structural corruption, overflow, missing registry evidence, or
 * invalid input. It never truncates, never evaluates permissions, and never writes.
 *
 * Not yet here (held for frozen B+C/76 interfaces): Gg state loading, lifecycle generation,
 * subject-scoped lineage fact encoding, write-transaction recomputation and byte comparison,
 * quarantine confirmation, and every SQL reader.
 */

/** Caller-observed graph admission for this tenant/profile, from the same snapshot. */
export type GroupGraphAdmission = "absent" | "active" | "quarantined";

export interface GroupLineageResolutionInput {
	readonly profile: GroupGraphProfile;
	readonly graph: GroupGraphAdmission;
	readonly reader: GroupGraphClosureReader;
	readonly registry: GroupRegistryReader;
	/** The subject's complete direct groups, from the same snapshot as the graph reads. */
	readonly directGroups: readonly ResourceRef[];
}

export interface GroupLineageNode {
	readonly group: ResourceRef;
	/** Complete parent-set revision, or `null` for an absent node (the absent witness). */
	readonly witness: string | null;
	/** Whether the subject is a direct member of this group. */
	readonly direct: boolean;
	/** Direct groups from which this group is reached, including itself when direct. Sorted. */
	readonly contributingDirect: readonly ResourceRef[];
	/** Longest upward path, in edges, from this group. */
	readonly longestUp: number;
}

export interface GroupLineageResolved {
	readonly ok: true;
	readonly graph: "absent" | "active";
	/** Direct groups, deduplicated and sorted by type then id in UTF-16 code-unit order. */
	readonly direct: readonly ResourceRef[];
	/** Every effective group (direct and inherited), deduplicated and sorted the same way. */
	readonly groups: readonly ResourceRef[];
	/** One entry per effective group, in the order of `groups`. */
	readonly nodes: readonly GroupLineageNode[];
	/** Longest path, in edges, through the resolved closure. */
	readonly maxDepth: number;
}

export type GroupLineageUnavailableCause =
	| "profile_unbound"
	| "graph_quarantined"
	| "graph_corrupt"
	| "principal_cap"
	| "registry_unavailable"
	| "lineage_invalid"
	| "budget";

export interface GroupLineageUnavailable {
	readonly ok: false;
	readonly cause: GroupLineageUnavailableCause;
	/** Present for `graph_corrupt`: a quarantine-confirmation candidate, not a confirmation. */
	readonly finding?: GroupGraphStructuralFinding;
	/**
	 * Present when a reader broke its contract (`budget` for `row_limit`, otherwise
	 * `lineage_invalid`). Never a quarantine candidate.
	 */
	readonly violation?: GroupGraphReaderViolation;
	/** The group the refusal is about, when one is known. */
	readonly group?: ResourceRef;
	/** Present for `principal_cap` and `registry_unavailable`. */
	readonly detail?:
		| "direct_overflow"
		| "parent_overflow"
		| "closure_overflow"
		| "missing_endpoint"
		| "incarnation_mismatch";
}

export type GroupLineageResolution = GroupLineageResolved | GroupLineageUnavailable;

function unavailable(
	cause: GroupLineageUnavailableCause,
	extra: Omit<GroupLineageUnavailable, "ok" | "cause"> = {},
): GroupLineageUnavailable {
	return Object.freeze({ ok: false, cause, ...extra });
}

function captureDirectGroups(
	profile: GroupGraphProfile,
	value: unknown,
): readonly ResourceRef[] | "invalid" | "overflow" {
	try {
		if (!Array.isArray(value)) return "invalid";
		const length = value.length;
		const seen = new Map<string, ResourceRef>();
		for (let index = 0; index < length; index += 1) {
			if (!Object.hasOwn(value, index)) return "invalid";
			const ref = captureGroupRef(profile, value[index]);
			if (!ref) return "invalid";
			seen.set(groupGraphKey(ref), ref);
			if (seen.size > GROUP_GRAPH_MAX_GROUPS) return "overflow";
		}
		return [...seen.values()].sort(compareGroupRefs);
	} catch {
		return "invalid";
	}
}

/**
 * Resolve one subject's effective groups. See the module comment for scope.
 *
 * Precedence is fixed and independent of row order: invalid profile, quarantined graph, invalid
 * or over-cap direct input, then the bounded closure walk (structural corruption and overflow in
 * canonical visit order, then missing nodes, cycles, longest-path depth, and height caches), then
 * registry evidence for every visited group in sorted order.
 *
 * Registry rule: every visited group must be present. Under `registry_incarnation`, a stored node
 * whose incarnation differs from the registry's refuses when its parent set is non-empty or some
 * visited edge reaches it; an isolated direct node may ignore the stale stamp, because no edge it
 * holds or receives contributes a principal. An absent node has no stamp to compare.
 */
export async function resolveGroupLineage(
	input: GroupLineageResolutionInput,
): Promise<GroupLineageResolution> {
	const profile = captureGroupGraphProfile(input?.profile);
	if (!profile) return unavailable("profile_unbound");
	const graph = input.graph;
	if (graph === "quarantined") return unavailable("graph_quarantined");
	if (graph !== "absent" && graph !== "active") return unavailable("profile_unbound");
	const direct = captureDirectGroups(profile, input.directGroups);
	if (direct === "invalid") return unavailable("lineage_invalid");
	if (direct === "overflow") return unavailable("principal_cap", { detail: "direct_overflow" });

	let closure: GroupGraphClosure | null = null;
	if (graph === "active") {
		const walked = await walkGroupGraphClosure(profile, input.reader, direct);
		if (walked.status === "corrupt")
			return unavailable("graph_corrupt", { finding: walked.finding, group: walked.finding.group });
		if (walked.status === "overflow")
			return unavailable("principal_cap", {
				detail: walked.overflow.kind,
				group: walked.overflow.group,
			});
		if (walked.status === "reader_violation")
			// A reader breaking its contract is unavailable evidence, never a quarantine candidate.
			return unavailable(walked.violation.reason === "row_limit" ? "budget" : "lineage_invalid", {
				violation: walked.violation,
				group: walked.violation.group,
			});
		closure = walked.closure;
	}

	const visited: GroupLineageClosureView[] = closure
		? closure.order.map((key) => viewOf(closure.nodes.get(key) as GroupGraphClosureNode))
		: direct.map((ref) => ({
				ref,
				key: groupGraphKey(ref),
				row: null,
				parents: [],
				reachedByEdge: false,
			}));
	visited.sort((left, right) => compareGroupRefs(left.ref, right.ref));

	for (const node of visited) {
		const endpoint = await input.registry.readEndpoint(node.ref);
		if (endpoint?.present !== true)
			return unavailable("registry_unavailable", { detail: "missing_endpoint", group: node.ref });
		if (profile.identityStability === "ids_never_reused" || node.row === null) continue;
		const registryIncarnation = endpoint.incarnation;
		if (!validOpaqueId(registryIncarnation))
			return unavailable("registry_unavailable", { detail: "missing_endpoint", group: node.ref });
		if (registryIncarnation === node.row.registryIncarnation) continue;
		if (node.parents.length > 0 || node.reachedByEdge)
			return unavailable("registry_unavailable", {
				detail: "incarnation_mismatch",
				group: node.ref,
			});
	}

	const byKey = new Map(visited.map((node) => [node.key, node]));
	const directKeys = new Set(direct.map(groupGraphKey));
	const contributors = new Map<string, ResourceRef[]>();
	for (const start of direct) {
		const reached = new Set<string>();
		const stack = [groupGraphKey(start)];
		while (stack.length > 0) {
			const key = stack.pop() as string;
			if (reached.has(key)) continue;
			reached.add(key);
			const list = contributors.get(key) ?? [];
			list.push(start);
			contributors.set(key, list);
			for (const parent of (byKey.get(key) as GroupLineageClosureView).parents)
				stack.push(groupGraphKey(parent));
		}
	}

	const nodes = visited.map((node) =>
		Object.freeze({
			group: node.ref,
			witness: node.row?.parentSetRevision ?? null,
			direct: directKeys.has(node.key),
			// `direct` is sorted and visited in that order, so each list is already canonical.
			contributingDirect: Object.freeze(contributors.get(node.key) ?? []),
			longestUp: closure?.longestUp.get(node.key) ?? 0,
		}),
	);
	return Object.freeze({
		ok: true,
		graph,
		direct: Object.freeze(direct),
		groups: Object.freeze(visited.map((node) => node.ref)),
		nodes: Object.freeze(nodes),
		maxDepth: closure?.maxDepth ?? 0,
	});
}

interface GroupLineageClosureView {
	readonly ref: ResourceRef;
	readonly key: string;
	readonly row: GroupGraphClosureNode["row"];
	readonly parents: readonly ResourceRef[];
	readonly reachedByEdge: boolean;
}

function viewOf(node: GroupGraphClosureNode): GroupLineageClosureView {
	return {
		ref: node.ref,
		key: node.key,
		row: node.row,
		parents: node.parentEdges.map(edgeParent),
		reachedByEdge: node.reachedByEdge,
	};
}
