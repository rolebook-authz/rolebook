/**
 * ROLEBOOK-71 acceptance: an independent checker for the SHAPE of a subject's group lineage under
 * the accepted limits (Q2, Q8): parent-group links are followed upward from the subject's direct
 * groups, a cycle among the groups reached is corruption, the longest chain from a direct group
 * may hold at most four parent-group links, and at most 64 distinct groups may result.
 *
 * The lineage limit is its own budget. It is never traded against the 16-ancestor resource cap;
 * the two meet only in Core's shared caps on distinct principals and assignments.
 *
 * It is not an authorization evaluator and reads no role or assignment. The fixtures it checks are
 * small complete graphs, so it reads them whole; it says nothing about production read bounds.
 * Test-only: outside every `src/`, not exported.
 */
import type { ShapeRef } from "./chain-shape.js";

export const MAX_GROUP_HOPS = 4;
export const MAX_GROUP_PRINCIPALS = 64;

export interface LineageLink {
	readonly child: ShapeRef;
	readonly parent: ShapeRef;
}

export type LineageRefusal = "cycle" | "lineage_depth_exceeded" | "principal_cap";

export type LineageVerdict =
	| { readonly ok: true; readonly principals: readonly ShapeRef[] }
	| { readonly ok: false; readonly reason: LineageRefusal };

function keyOf(ref: ShapeRef): string {
	return JSON.stringify([ref.type, ref.id]);
}

/**
 * The effective principals in canonical order (by the JSON of `[type, id]`, UTF-16 code units), or
 * the highest-ranked refusal: a cycle, then the lineage depth, then the principal cap.
 */
export function checkLineage(
	direct: readonly ShapeRef[],
	links: readonly LineageLink[],
): LineageVerdict {
	const refs = new Map<string, ShapeRef>();
	const parents = new Map<string, Set<string>>();
	for (const group of direct) refs.set(keyOf(group), group);
	for (const { child, parent } of links) {
		refs.set(keyOf(child), child);
		refs.set(keyOf(parent), parent);
		const known = parents.get(keyOf(child)) ?? new Set<string>();
		known.add(keyOf(parent));
		parents.set(keyOf(child), known);
	}
	// The longest upward chain from each group reached, depth first. Meeting a group that is still
	// on the current path is a cycle.
	const hops = new Map<string, number>();
	const onPath = new Set<string>();
	let cyclic = false;
	const longest = (group: string): number => {
		const known = hops.get(group);
		if (known !== undefined) return known;
		if (onPath.has(group)) {
			cyclic = true;
			return 0;
		}
		onPath.add(group);
		let best = 0;
		for (const parent of parents.get(group) ?? []) best = Math.max(best, 1 + longest(parent));
		onPath.delete(group);
		hops.set(group, best);
		return best;
	};
	let depth = 0;
	for (const group of direct) depth = Math.max(depth, longest(keyOf(group)));
	if (cyclic) return { ok: false, reason: "cycle" };
	if (depth > MAX_GROUP_HOPS) return { ok: false, reason: "lineage_depth_exceeded" };
	// `hops` now holds exactly the groups reachable from a direct group.
	const principals = [...hops.keys()].sort().flatMap((key) => {
		const ref = refs.get(key);
		return ref === undefined ? [] : [ref];
	});
	if (principals.length > MAX_GROUP_PRINCIPALS) return { ok: false, reason: "principal_cap" };
	return { ok: true, principals };
}
