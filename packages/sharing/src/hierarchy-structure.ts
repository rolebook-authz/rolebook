/**
 * Pure structural rules of the resource hierarchy relation (`sharing.hierarchy-writes/1`, contract
 * HW-0 to HW-5 and the R6 build supplement). No I/O: the SQL adapters read rows through their own
 * checked transaction and pass them in, one primary-key read at a time, through `readRow`.
 *
 * This module is dormant infrastructure. Nothing here enables inheritance, exposes a public hierarchy
 * mutation, or changes a flat tenant's authority: those require the complete B+C boundary.
 */
import type { ResourceDefinition } from "@rolebook/core";

/** Core's ancestry cap (16) plus the resource itself. */
/**
 * The hierarchy protocol this binary implements (1: no group graph). An admission whose
 * `protocolFloor` exceeds it is refused by every read and command (`protocol_floor`).
 */
export const SUPPORTED_HIERARCHY_PROTOCOL = 1;

export const HIERARCHY_MAX_ANCESTORS = 16;
export const HIERARCHY_MAX_WALK_ROWS = HIERARCHY_MAX_ANCESTORS + 1;
/** Largest stored subtree height: a root whose deepest descendant sits at depth 16. */
export const HIERARCHY_MAX_HEIGHT = HIERARCHY_MAX_ANCESTORS;

/** Tenant-level closed outcome: lifecycle, evidence or budget unavailable (R6 §7). */
export type HierarchyUnavailableReason =
	| "not_enrolled"
	| "enrolled"
	| "building"
	| "quarantined"
	| "epoch_mismatch"
	| "lifecycle_mismatch"
	| "protocol_floor"
	| "corrupt"
	| "barrier_missing"
	| "profile_unbound"
	| "profile_mismatch"
	| "budget_exhausted"
	| "policy_incompatible"
	| "unsupported_isolation"
	| "serialization_conflict"
	/** Retained wire value (v2 pending provider); still used by not-yet-implemented C providers. */
	| "policy_identity_unresolved"
	/**
	 * Qualified policy identity v3: the policy header, catalog, issuer binding or a resolved policy
	 * relation family does not match (missing, malformed, shadowed, cross-store or incomplete).
	 */
	| "policy_profile_mismatch"
	/**
	 * An enrolled inherited read has no complete transaction-local identity projection (resolver
	 * absent, another authority, malformed principal/groups/facts/revisions or expiry evidence).
	 */
	| "identity_unavailable"
	/**
	 * Nested-team graph (contract v4 §10). Distinct from hierarchy `quarantined`: the group graph
	 * admission is quarantined. Principal overflow is `principal_cap`, never quarantine.
	 */
	| "graph_quarantined"
	| "graph_corrupt"
	| "principal_cap"
	| "registry_unavailable"
	| "lineage_invalid"
	/** Group-graph budget (allocator or repair), distinct from hierarchy `budget_exhausted`. */
	| "budget";

/**
 * A closed, typed refusal for a tenant whose hierarchy state cannot be used. Thrown before any
 * effect; the SQL adapters also mark a registered transaction rollback-only before throwing.
 */
export class HierarchyUnavailableError extends Error {
	readonly code = "HIERARCHY_UNAVAILABLE" as const;
	constructor(
		readonly reason: HierarchyUnavailableReason,
		options?: { readonly cause?: unknown },
	) {
		super(`Hierarchy unavailable: ${reason}`, options);
		this.name = "HierarchyUnavailableError";
	}
}

const structuralGraphFaults = new WeakSet<object>();

/**
 * A first-party structural decode or walk failure. Only this brand may schedule state-only
 * confirmation. Application, registry, policy and transport errors are not this value.
 */
export function structuralGraphCorrupt(cause?: unknown): HierarchyUnavailableError {
	const error = new HierarchyUnavailableError(
		"graph_corrupt",
		cause === undefined ? undefined : { cause },
	);
	structuralGraphFaults.add(error);
	return error;
}

/** True only for an error `structuralGraphCorrupt` created. */
export function isStructuralGraphFault(error: unknown): error is HierarchyUnavailableError {
	return (
		error instanceof HierarchyUnavailableError &&
		error.reason === "graph_corrupt" &&
		structuralGraphFaults.has(error)
	);
}

/**
 * A closed refusal (R6 §7): authority at an inherited scope that this path does not support.
 * `assertProtectedContentWritable` and hierarchy commands such as ownership transfer throw it
 * before any effect. The protected write adapter does not: an inheriting enrolled type is
 * classified and authorized through the locked inherited read. It never falls back to flat
 * membership authorization.
 */
export class InheritedScopeUnsupportedError extends Error {
	readonly code = "INHERITED_SCOPE_UNSUPPORTED" as const;
	constructor(readonly resourceType: string) {
		super(`Inherited scope unsupported for ${resourceType}`);
		this.name = "InheritedScopeUnsupportedError";
	}
}

/** Why delegable-scope (DS) evidence could not be completed (R6 §7 DELEGATION_UNAVAILABLE). */
export type DelegationUnavailableReason =
	| "evidence_incomplete"
	| "assignment_cap"
	| "unknown_role"
	| "evidence_pending";

/** A closed DS refusal: the proof could not be decided from complete, bounded evidence. */
export class DelegationUnavailableError extends Error {
	readonly code = "DELEGATION_UNAVAILABLE" as const;
	constructor(readonly reason: DelegationUnavailableReason) {
		super(`Delegation unavailable: ${reason}`);
		this.name = "DelegationUnavailableError";
	}
}

export function isHierarchyUnavailableError(error: unknown): error is HierarchyUnavailableError {
	return error instanceof HierarchyUnavailableError;
}

/** Proposed refusal names of HW-3, plus the two lookup outcomes a command needs. */
export type HierarchyCommandRefusal =
	| "hierarchy_cycle"
	| "ancestry_cap"
	| "hierarchy_not_leaf"
	| "hierarchy_edge_refused"
	| "hierarchy_exists"
	| "hierarchy_not_found"
	| "hierarchy_corrupt";

/** Why a bounded walk found stored state that no registered writer can produce (HW-2, HW-7). */
export type HierarchyCorruption =
	| "missing_row"
	| "repeated_reference"
	| "undeclared_type"
	| "edge_not_allowed"
	| "missing_parent"
	| "root_on_parented_type"
	| "height_below_child"
	| "height_out_of_range"
	| "chain_too_long"
	| "malformed_row";

export interface HierarchyRef {
	readonly type: string;
	readonly id: string;
}

/** One stored row of the hierarchy relation, decoded and validated by the adapter. */
export interface HierarchyLinkRow {
	readonly type: string;
	readonly id: string;
	readonly parent: HierarchyRef | null;
	readonly subtreeHeight: number;
	/** Decimal text of the tenant hierarchy revision that last set the parent. */
	readonly linkRevision: string;
}

/**
 * The policy's type graph as the hierarchy reads it: declared types, each one's declared parent,
 * and the `recursive` flag. Built once per policy; never from caller input.
 */
export interface HierarchyTypeGraph {
	declared(type: string): boolean;
	parentOf(type: string): string | undefined;
	recursive(type: string): boolean;
}

export function hierarchyTypeGraph(
	resources: Readonly<Record<string, ResourceDefinition>>,
): HierarchyTypeGraph {
	const parents = new Map<string, string | undefined>();
	const recursive = new Set<string>();
	for (const [type, definition] of Object.entries(resources)) {
		parents.set(type, definition.parent);
		if (definition.recursive === true) recursive.add(type);
	}
	return Object.freeze({
		declared: (type: string) => parents.has(type),
		parentOf: (type: string) => parents.get(type),
		recursive: (type: string) => recursive.has(type),
	});
}

/** Contract 2.2: the edge child→parent "advances" to the declared parent or "stays" on a recursive type. */
export function hierarchyEdgeAllowed(
	graph: HierarchyTypeGraph,
	childType: string,
	parentType: string,
): boolean {
	if (!graph.declared(childType) || !graph.declared(parentType)) return false;
	if (graph.parentOf(childType) === parentType) return true;
	return childType === parentType && graph.recursive(childType);
}

/** Whether a resource of `type` may be stored as a root (null parent): its type declares no parent. */
export function hierarchyRootAllowed(graph: HierarchyTypeGraph, type: string): boolean {
	return graph.declared(type) && graph.parentOf(type) === undefined;
}

export function sameHierarchyRef(a: HierarchyRef, b: HierarchyRef): boolean {
	return a.type === b.type && a.id === b.id;
}

function refKey(ref: HierarchyRef): string {
	return JSON.stringify([ref.type, ref.id]);
}

export type HierarchyWalk =
	| {
			readonly status: "ok";
			/** `chain[0]` is the start row, then its parent, up to the root. At most 17 rows. */
			readonly chain: readonly HierarchyLinkRow[];
			/** Number of ancestors of the start row. */
			readonly depth: number;
	  }
	| {
			readonly status: "corrupt";
			readonly reason: HierarchyCorruption;
			/** The reference whose stored state is wrong. */
			readonly at: HierarchyRef;
	  };

function validRow(row: HierarchyLinkRow, expected: HierarchyRef): boolean {
	return (
		row.type === expected.type &&
		row.id === expected.id &&
		Number.isSafeInteger(row.subtreeHeight) &&
		/^(0|[1-9][0-9]*)$/.test(row.linkRevision) &&
		(row.parent === null ||
			(typeof row.parent.type === "string" &&
				typeof row.parent.id === "string" &&
				row.parent.type.length > 0 &&
				row.parent.id.length > 0))
	);
}

/**
 * HW-2: follow parent pointers by primary key from `start`, at most 17 rows, and refuse as
 * corruption on a missing row, a repeated reference, an undeclared type, an edge contract 2.2 does
 * not allow, a null parent on a type that declares one, a stored height below one more than the
 * height of the row it was reached from (or outside 0..16), or a seventeenth row that still has a
 * parent. Every read must come from one read point; the adapter guarantees that by holding H.
 */
export async function walkHierarchy(
	graph: HierarchyTypeGraph,
	start: HierarchyRef,
	readRow: (ref: HierarchyRef) => Promise<HierarchyLinkRow | undefined>,
): Promise<HierarchyWalk> {
	const chain: HierarchyLinkRow[] = [];
	const seen = new Set<string>();
	let next: HierarchyRef | null = start;
	let below: HierarchyLinkRow | undefined;
	while (next !== null) {
		if (chain.length === HIERARCHY_MAX_WALK_ROWS) {
			return { status: "corrupt", reason: "chain_too_long", at: next };
		}
		const key = refKey(next);
		if (seen.has(key)) return { status: "corrupt", reason: "repeated_reference", at: next };
		seen.add(key);
		const row = await readRow(next);
		if (row === undefined) return { status: "corrupt", reason: "missing_row", at: next };
		if (!validRow(row, next)) return { status: "corrupt", reason: "malformed_row", at: next };
		if (!graph.declared(row.type))
			return { status: "corrupt", reason: "undeclared_type", at: next };
		if (row.subtreeHeight < 0 || row.subtreeHeight > HIERARCHY_MAX_HEIGHT)
			return { status: "corrupt", reason: "height_out_of_range", at: next };
		if (below !== undefined && row.subtreeHeight < below.subtreeHeight + 1)
			return { status: "corrupt", reason: "height_below_child", at: next };
		if (row.parent === null) {
			if (!hierarchyRootAllowed(graph, row.type))
				return { status: "corrupt", reason: "root_on_parented_type", at: next };
		} else if (!hierarchyEdgeAllowed(graph, row.type, row.parent.type)) {
			return { status: "corrupt", reason: "edge_not_allowed", at: next };
		}
		chain.push(row);
		below = row;
		next = row.parent;
	}
	// A 17-row chain is depth 16 for its start row, which Core accepts.
	return { status: "ok", chain: Object.freeze(chain), depth: chain.length - 1 };
}

export type HierarchyPlan =
	| { readonly status: "ok" }
	| { readonly status: "refused"; readonly refusal: HierarchyCommandRefusal }
	| { readonly status: "corrupt"; readonly reason: HierarchyCorruption; readonly at: HierarchyRef };

const OK: HierarchyPlan = Object.freeze({ status: "ok" });
const refuse = (refusal: HierarchyCommandRefusal): HierarchyPlan =>
	Object.freeze({ status: "refused", refusal });

function corruptPlan(walk: Extract<HierarchyWalk, { status: "corrupt" }>): HierarchyPlan {
	return Object.freeze({ status: "corrupt", reason: walk.reason, at: walk.at });
}

/** HW-3 create: X has no row; root only for a parentless type; otherwise edge allowed and depth fits. */
export function planHierarchyCreate(
	graph: HierarchyTypeGraph,
	target: HierarchyRef,
	existing: HierarchyLinkRow | undefined,
	parentWalk: HierarchyWalk | null,
): HierarchyPlan {
	if (!graph.declared(target.type)) return refuse("hierarchy_edge_refused");
	if (existing !== undefined) return refuse("hierarchy_exists");
	if (parentWalk === null)
		return hierarchyRootAllowed(graph, target.type) ? OK : refuse("hierarchy_edge_refused");
	if (parentWalk.status === "corrupt") return corruptPlan(parentWalk);
	const parent = parentWalk.chain[0];
	if (parent === undefined) return refuse("hierarchy_not_found");
	if (sameHierarchyRef(parent, target)) return refuse("hierarchy_cycle");
	if (!hierarchyEdgeAllowed(graph, target.type, parent.type))
		return refuse("hierarchy_edge_refused");
	return parentWalk.depth + 1 <= HIERARCHY_MAX_ANCESTORS ? OK : refuse("ancestry_cap");
}

/**
 * HW-3 move: M has a row; P is not M and the complete walk from P does not meet M (else a cycle);
 * the edge is allowed; `depth(P) + 1 + subtree_height(M) <= 16`. A move to the root requires a
 * parentless type. The moved row's own stored height is validated by the caller's walk of M.
 */
export function planHierarchyMove(
	graph: HierarchyTypeGraph,
	moved: HierarchyLinkRow | undefined,
	parentWalk: HierarchyWalk | null,
): HierarchyPlan {
	if (moved === undefined) return refuse("hierarchy_not_found");
	if (moved.subtreeHeight < 0 || moved.subtreeHeight > HIERARCHY_MAX_HEIGHT)
		return Object.freeze({ status: "corrupt", reason: "height_out_of_range", at: moved });
	if (parentWalk === null)
		return hierarchyRootAllowed(graph, moved.type) ? OK : refuse("hierarchy_edge_refused");
	if (parentWalk.status === "corrupt") return corruptPlan(parentWalk);
	if (parentWalk.chain.some((row) => sameHierarchyRef(row, moved)))
		return refuse("hierarchy_cycle");
	const parent = parentWalk.chain[0];
	if (parent === undefined) return refuse("hierarchy_not_found");
	if (!hierarchyEdgeAllowed(graph, moved.type, parent.type))
		return refuse("hierarchy_edge_refused");
	return parentWalk.depth + 1 + moved.subtreeHeight <= HIERARCHY_MAX_ANCESTORS
		? OK
		: refuse("ancestry_cap");
}

/** HW-3 delete: X has a row and no child. A cascade is unsupported. */
export function planHierarchyDelete(
	target: HierarchyLinkRow | undefined,
	hasChild: boolean,
): HierarchyPlan {
	if (target === undefined) return refuse("hierarchy_not_found");
	return hasChild ? refuse("hierarchy_not_leaf") : OK;
}

/** HW-4: a row's height from its highest child (`undefined` when it has none). */
export function recomputedSubtreeHeight(highestChildHeight: number | undefined): number {
	return highestChildHeight === undefined ? 0 : highestChildHeight + 1;
}

/** Tenant admission lifecycle states persisted in A (HW-6, IN-7). */
export type HierarchyLifecycleState = "building" | "active" | "quarantined";

/** The only allowed explicit transitions; there is no general state setter (R6 §2). */
export type HierarchyLifecycleTransition =
	| { readonly kind: "enroll" }
	| { readonly kind: "activate" }
	| { readonly kind: "quarantine" }
	/**
	 * Clean re-entry after a verifier pass. `resumes` is the state persisted when quarantine was
	 * entered: `building` re-enters building, `active` re-enters active only under the unchanged
	 * receipt conditions the store checks; it never promotes a building tenant.
	 */
	| { readonly kind: "release"; readonly resumes: "building" | "active" }
	| { readonly kind: "rotateEpoch" };

export function nextHierarchyLifecycleState(
	current: HierarchyLifecycleState | undefined,
	transition: HierarchyLifecycleTransition,
): HierarchyLifecycleState | undefined {
	switch (transition.kind) {
		case "enroll":
			return current === undefined ? "building" : undefined;
		case "activate":
			return current === "building" ? "active" : undefined;
		case "quarantine":
			return current === "building" || current === "active" ? "quarantined" : undefined;
		case "release":
			return current === "quarantined" ? transition.resumes : undefined;
		case "rotateEpoch":
			// A restore/epoch rotation leaves admission unavailable until fresh inventory.
			return current === undefined ? undefined : "building";
	}
}
