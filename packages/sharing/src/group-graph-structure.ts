import type { ResourceRef } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import { MAX_GROUP_PRINCIPALS } from "./types.js";

/**
 * Backend-neutral structure of the authorized nested-team graph (nested teams D, contract v4).
 *
 * This module is internal. It is not exported from the package index or any subpath, and it holds
 * no storage, lock, transaction, or authorization of its own. It defines:
 *
 * - the structural row types a graph store returns (node and logical edge rows),
 * - canonical reference validation and UTF-16 code-unit ordering,
 * - one bounded upward-closure walk shared by the lineage resolver and the command planner, and
 * - pure link/unlink planning (GW1-GW3) against a pluggable snapshot reader.
 *
 * Every function here expands or refuses structural evidence. None evaluates permissions: Core
 * remains the only permission evaluator, and graph expansion only produces group principals.
 */

/** Longest permitted path, in edges, through any chain of nested groups. */
export const GROUP_GRAPH_MAX_DEPTH = 4;
/** Distinct groups one resolution or one command closure may visit: Rolebook's principal cap. */
export const GROUP_GRAPH_MAX_GROUPS: number = MAX_GROUP_PRINCIPALS;
/** Parent rows read per visited node. A full read is overflow evidence, never truncation. */
export const GROUP_GRAPH_PARENT_READ_LIMIT: number = GROUP_GRAPH_MAX_GROUPS + 1;
/** Height propagation and repair passes: heights 0..4 converge within five rounds. */
export const GROUP_GRAPH_HEIGHT_ROUNDS = GROUP_GRAPH_MAX_DEPTH + 1;

const MAX_INT64 = 9223372036854775807n;
const POSITIVE_DECIMAL = /^[1-9][0-9]{0,18}$/;
const NON_NEGATIVE_DECIMAL = /^(?:0|[1-9][0-9]{0,18})$/;

export type Awaitable<T> = T | PromiseLike<T>;

/**
 * Immutable graph profile binding. Every row a reader returns must carry the same tenant and
 * profile; every endpoint must have the configured group type.
 *
 * `identityStability` is `registry_incarnation` when the group registry stores an incarnation that
 * nodes stamp at link time, or `ids_never_reused` for an explicit trusted declaration that group
 * IDs are never reused. A profile with neither cannot be constructed.
 */
export interface GroupGraphProfile {
	readonly tenantId: string;
	readonly profileId: string;
	readonly groupType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
}

/** Stored node: one per group that ever took part in a link. Nodes are never deleted. */
export interface GroupGraphNodeRow {
	readonly tenantId: string;
	readonly profileId: string;
	readonly groupType: string;
	readonly groupId: string;
	/** Cached height: longest downward path in edges. Never trusted for resolution depth. */
	readonly down: number;
	/** Complete parent-set revision, a positive canonical decimal. Never `0`. */
	readonly parentSetRevision: string;
	/** Registry incarnation stamped at link; `null` only under `ids_never_reused`. */
	readonly registryIncarnation: string | null;
}

/** Logical edge child -> parent. `childDown` is a mutable cache, never part of edge identity. */
export interface GroupGraphEdgeRow {
	readonly tenantId: string;
	readonly profileId: string;
	readonly childType: string;
	readonly childId: string;
	readonly parentType: string;
	readonly parentId: string;
	readonly childDown: number;
}

/** Reads a resolver needs: all within one database snapshot supplied by the caller. */
export interface GroupGraphClosureReader {
	readNode(group: ResourceRef): Awaitable<GroupGraphNodeRow | null>;
	/** Parent edges of `child`, at most `limit` rows, in any order. */
	readParentEdges(child: ResourceRef, limit: number): Awaitable<readonly GroupGraphEdgeRow[]>;
}

/** Additional indexed reads the command planner needs. */
export interface GroupGraphPlannerReader extends GroupGraphClosureReader {
	/** The one logical edge `child -> parent`, or `null`. */
	readEdge(child: ResourceRef, parent: ResourceRef): Awaitable<GroupGraphEdgeRow | null>;
	/**
	 * One highest-`child_down` child edge of `parent` from the `(tenant, parent, child_down DESC)`
	 * index, skipping edges from `excludingChildren` (at most `GROUP_GRAPH_MAX_GROUPS` entries).
	 */
	readHighestChildEdge(
		parent: ResourceRef,
		excludingChildren: readonly ResourceRef[],
	): Awaitable<GroupGraphEdgeRow | null>;
}

/** Transactional group registry endpoint evidence. */
export type GroupRegistryEndpoint =
	| { readonly present: false }
	| { readonly present: true; readonly incarnation: string | null };

export interface GroupRegistryReader {
	readEndpoint(group: ResourceRef): Awaitable<GroupRegistryEndpoint>;
}

/**
 * Structural corruption kinds: stored graph data that a correct reader faithfully returned and that
 * violates the graph invariants. Only these may become quarantine-confirmation candidates.
 */
export type GroupGraphStructuralKind =
	| "malformed_row"
	| "self_edge"
	| "duplicate_edge"
	| "missing_node"
	| "cycle"
	| "depth_exceeded"
	| "height_inconsistent";

export const GROUP_GRAPH_STRUCTURAL_KINDS: readonly GroupGraphStructuralKind[] = Object.freeze([
	"malformed_row",
	"self_edge",
	"duplicate_edge",
	"missing_node",
	"cycle",
	"depth_exceeded",
	"height_inconsistent",
]);

export interface GroupGraphStructuralFinding {
	readonly kind: GroupGraphStructuralKind;
	readonly group: ResourceRef;
	readonly related?: ResourceRef;
}

/**
 * A reader broke its own contract, so the result says nothing reliable about stored graph data:
 *
 * - `invalid_result`: not an object/array/`null` as specified (including `undefined` for an absent
 *   row), a row whose fields throw when read, or a tenant/profile field that is not a valid ID.
 * - `cross_tenant`, `cross_profile`: a well-formed row from another tenant or profile, which a
 *   reader keyed on this tenant and profile can never legitimately return.
 * - `key_mismatch`: a row keyed differently from the query (another node, child, or parent).
 * - `row_limit`: more rows than the requested limit.
 * - `excluded_child`: a highest-child read returned a child it was told to skip.
 *
 * A violation is always a refusal (unavailable), never a structural finding, so a broken reader
 * cannot push a healthy tenant into quarantine. Cross-tenant data is therefore refused but
 * attributed to the reader rather than the graph: every stored edge carries one tenant binding
 * shared by both endpoints, so a correct tenant-keyed reader cannot surface one.
 */
export type GroupGraphReaderViolationReason =
	| "invalid_result"
	| "cross_tenant"
	| "cross_profile"
	| "key_mismatch"
	| "row_limit"
	| "excluded_child";

export interface GroupGraphReaderViolation {
	readonly reason: GroupGraphReaderViolationReason;
	/** The read's key: the node, child, or parent the reader was asked about. */
	readonly group: ResourceRef;
}

/** Legitimate GW-2 overflow. Never structural, never quarantine. */
export interface GroupGraphOverflow {
	readonly kind: "parent_overflow" | "closure_overflow";
	readonly group: ResourceRef;
}

// ---------------------------------------------------------------------------------------------
// Canonical references and ordering
// ---------------------------------------------------------------------------------------------

/** UTF-16 code-unit order by type, then id. Independent of locale, rows, and traversal order. */
export function compareGroupRefs(left: ResourceRef, right: ResourceRef): number {
	if (left.type !== right.type) return left.type < right.type ? -1 : 1;
	if (left.id !== right.id) return left.id < right.id ? -1 : 1;
	return 0;
}

/** Unambiguous map key for a group reference. */
export function groupGraphKey(ref: ResourceRef): string {
	return JSON.stringify([ref.type, ref.id]);
}

function freezeRef(type: string, id: string): ResourceRef {
	return Object.freeze({ type, id });
}

/** A frozen copy of a canonical reference of the profile's group type, or `null`. */
export function captureGroupRef(profile: GroupGraphProfile, value: unknown): ResourceRef | null {
	try {
		if (typeof value !== "object" || value === null) return null;
		const { type, id } = value as { type?: unknown; id?: unknown };
		if (!validOpaqueId(type) || !validOpaqueId(id) || type !== profile.groupType) return null;
		return freezeRef(type, id);
	} catch {
		return null;
	}
}

/** A frozen copy of a well-formed profile, or `null`. */
export function captureGroupGraphProfile(value: unknown): GroupGraphProfile | null {
	try {
		if (typeof value !== "object" || value === null) return null;
		const { tenantId, profileId, groupType, identityStability } = value as Record<string, unknown>;
		if (!validOpaqueId(tenantId) || !validOpaqueId(profileId) || !validOpaqueId(groupType))
			return null;
		if (identityStability !== "registry_incarnation" && identityStability !== "ids_never_reused")
			return null;
		return Object.freeze({ tenantId, profileId, groupType, identityStability });
	} catch {
		return null;
	}
}

/** Positive canonical int64 decimal: the form of every parent-set revision. */
export function isPositiveRevision(value: unknown): value is string {
	return typeof value === "string" && POSITIVE_DECIMAL.test(value) && BigInt(value) <= MAX_INT64;
}

/**
 * The parent-set revision a first-party decoder may return. Numeric driver forms of a positive
 * int64 are accepted. Anything else is not a row: the caller throws rather than omitting it.
 */
export function canonicalParentSetRevision(value: unknown): string | null {
	if (typeof value === "string") return isPositiveRevision(value) ? value : null;
	if (typeof value === "bigint" && value > 0n && value <= MAX_INT64) {
		const text = value.toString();
		return isPositiveRevision(text) ? text : null;
	}
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
		const text = String(value);
		return isPositiveRevision(text) ? text : null;
	}
	return null;
}

/** Non-negative canonical int64 decimal: lifecycle generations and structural allocators. */
export function isNonNegativeCounter(value: unknown): value is string {
	return (
		typeof value === "string" && NON_NEGATIVE_DECIMAL.test(value) && BigInt(value) <= MAX_INT64
	);
}

/** A valid stored height cache: a non-negative safe integer. */
export function isGroupGraphCacheHeight(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// ---------------------------------------------------------------------------------------------
// Row validation
// ---------------------------------------------------------------------------------------------

/**
 * One captured row. `cacheValid` is `false` only when the caller asked to ignore the height cache
 * (`ignoreCache`) and the stored value was not a valid height; `row.down`/`row.childDown` is then
 * a placeholder `0` that must not be used as evidence. Cache-reset sweeps are the only callers.
 */
export type CapturedRow<T> =
	| { readonly status: "ok"; readonly row: T; readonly cacheValid: boolean }
	| { readonly status: "corrupt"; readonly finding: GroupGraphStructuralFinding }
	| { readonly status: "violation"; readonly violation: GroupGraphReaderViolation };

export interface CaptureOptions {
	/** Accept any stored height cache value; identity and structure are still validated. */
	readonly ignoreCache?: boolean;
}

function structural(
	kind: GroupGraphStructuralKind,
	group: ResourceRef,
	related?: ResourceRef,
): GroupGraphStructuralFinding {
	return Object.freeze(related ? { kind, group, related } : { kind, group });
}

function readerViolation(
	reason: GroupGraphReaderViolationReason,
	group: ResourceRef,
): GroupGraphReaderViolation {
	return Object.freeze({ reason, group });
}

const NODE_FIELDS = [
	"tenantId",
	"profileId",
	"groupType",
	"groupId",
	"down",
	"parentSetRevision",
	"registryIncarnation",
] as const;
const EDGE_FIELDS = [
	"tenantId",
	"profileId",
	"childType",
	"childId",
	"parentType",
	"parentId",
	"childDown",
] as const;

/** Read each named field exactly once, or `null` for a non-object or a throwing row. */
function snapshotRow<F extends string>(
	value: unknown,
	fields: readonly F[],
): Record<F, unknown> | null {
	try {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
		const copy = {} as Record<F, unknown>;
		for (const field of fields) copy[field] = (value as Record<string, unknown>)[field];
		return copy;
	} catch {
		return null;
	}
}

function bindingViolation(
	profile: GroupGraphProfile,
	tenantId: unknown,
	profileId: unknown,
	at: ResourceRef,
): GroupGraphReaderViolation | null {
	if (tenantId !== profile.tenantId)
		return readerViolation(validOpaqueId(tenantId) ? "cross_tenant" : "invalid_result", at);
	if (profileId !== profile.profileId)
		return readerViolation(validOpaqueId(profileId) ? "cross_profile" : "invalid_result", at);
	return null;
}

/**
 * Validate a node row returned for a read keyed on `expected`.
 *
 * Reader violations: a non-object (including `undefined`; absence is `null`, which callers
 * handle before capture), a throwing row, another tenant or profile, or another type/id than the
 * key. Structural `malformed_row`: a key of a type other than the profile's (only reachable from
 * primary-key pages, whose key comes from the row itself), an invalid parent-set revision, an
 * incarnation that does not fit the profile mode, or, unless `ignoreCache`, a height cache that is
 * not a non-negative safe integer.
 */
export function captureNodeRow(
	profile: GroupGraphProfile,
	expected: ResourceRef,
	value: unknown,
	options: CaptureOptions = {},
): CapturedRow<GroupGraphNodeRow> {
	const row = snapshotRow(value, NODE_FIELDS);
	if (!row) return { status: "violation", violation: readerViolation("invalid_result", expected) };
	const binding = bindingViolation(profile, row.tenantId, row.profileId, expected);
	if (binding) return { status: "violation", violation: binding };
	if (row.groupType !== expected.type || row.groupId !== expected.id)
		return { status: "violation", violation: readerViolation("key_mismatch", expected) };
	const malformed = { status: "corrupt", finding: structural("malformed_row", expected) } as const;
	if (expected.type !== profile.groupType || !validOpaqueId(expected.id)) return malformed;
	if (!isPositiveRevision(row.parentSetRevision)) return malformed;
	const incarnation = row.registryIncarnation;
	const incarnationValid =
		profile.identityStability === "ids_never_reused"
			? incarnation === null
			: validOpaqueId(incarnation);
	if (!incarnationValid) return malformed;
	const cacheValid = isGroupGraphCacheHeight(row.down);
	if (!cacheValid && !options.ignoreCache) return malformed;
	return {
		status: "ok",
		cacheValid,
		row: Object.freeze({
			tenantId: profile.tenantId,
			profileId: profile.profileId,
			groupType: expected.type,
			groupId: expected.id,
			down: cacheValid ? (row.down as number) : 0,
			parentSetRevision: row.parentSetRevision,
			registryIncarnation: incarnation as string | null,
		}),
	};
}

/**
 * The key an edge read was issued with. Parent-edge reads key on `child`, highest-child reads on
 * `parent`, and exact-edge reads on both.
 */
export type GroupGraphEdgeReadKey =
	| { readonly child: ResourceRef; readonly parent?: ResourceRef }
	| { readonly child?: ResourceRef; readonly parent: ResourceRef };

/**
 * Validate an edge row returned for `key`. Reader violations are as for nodes, with
 * `key_mismatch` for a row whose keyed endpoint differs. Unkeyed fields are stored data: an
 * endpoint of another type or with an invalid ID, or (unless `ignoreCache`) an invalid
 * `child_down`, is `malformed_row`; a row whose endpoints are equal is `self_edge`.
 */
export function captureEdgeRow(
	profile: GroupGraphProfile,
	key: GroupGraphEdgeReadKey,
	value: unknown,
	options: CaptureOptions = {},
): CapturedRow<GroupGraphEdgeRow> {
	const at = (key.child ?? key.parent) as ResourceRef;
	const row = snapshotRow(value, EDGE_FIELDS);
	if (!row) return { status: "violation", violation: readerViolation("invalid_result", at) };
	const binding = bindingViolation(profile, row.tenantId, row.profileId, at);
	if (binding) return { status: "violation", violation: binding };
	if (
		(key.child && (row.childType !== key.child.type || row.childId !== key.child.id)) ||
		(key.parent && (row.parentType !== key.parent.type || row.parentId !== key.parent.id))
	)
		return { status: "violation", violation: readerViolation("key_mismatch", at) };
	const { childType, childId, parentType, parentId } = row;
	if (
		childType !== profile.groupType ||
		parentType !== profile.groupType ||
		!validOpaqueId(childId) ||
		!validOpaqueId(parentId)
	)
		return { status: "corrupt", finding: structural("malformed_row", at) };
	const cacheValid = isGroupGraphCacheHeight(row.childDown);
	if (!cacheValid && !options.ignoreCache)
		return { status: "corrupt", finding: structural("malformed_row", at) };
	if (childId === parentId)
		return { status: "corrupt", finding: structural("self_edge", freezeRef(childType, childId)) };
	return {
		status: "ok",
		cacheValid,
		row: Object.freeze({
			tenantId: profile.tenantId,
			profileId: profile.profileId,
			childType,
			childId,
			parentType,
			parentId,
			childDown: cacheValid ? (row.childDown as number) : 0,
		}),
	};
}

const VIOLATION_PRECEDENCE: readonly GroupGraphReaderViolationReason[] = [
	"invalid_result",
	"cross_tenant",
	"cross_profile",
	"key_mismatch",
];
const FINDING_PRECEDENCE: readonly GroupGraphStructuralKind[] = ["malformed_row", "self_edge"];

/**
 * Capture every row of one parent-edge read and reduce problems by fixed precedence: any reader
 * violation (by reason order) before any structural finding (malformed before self edge). Every
 * problem from one read is attributed to the read's key, so the reported problem does not depend
 * on the order in which the reader returned the rows.
 */
export function captureParentEdges(
	profile: GroupGraphProfile,
	child: ResourceRef,
	values: readonly unknown[],
): CapturedRow<readonly GroupGraphEdgeRow[]> {
	let violation: GroupGraphReaderViolation | null = null;
	let finding: GroupGraphStructuralFinding | null = null;
	const rows: GroupGraphEdgeRow[] = [];
	for (const value of values) {
		const captured = captureEdgeRow(profile, { child }, value);
		if (captured.status === "violation") {
			const reason = captured.violation.reason;
			if (
				!violation ||
				VIOLATION_PRECEDENCE.indexOf(reason) < VIOLATION_PRECEDENCE.indexOf(violation.reason)
			)
				violation = captured.violation;
		} else if (captured.status === "corrupt") {
			const kind = captured.finding.kind;
			if (!finding || FINDING_PRECEDENCE.indexOf(kind) < FINDING_PRECEDENCE.indexOf(finding.kind))
				finding = captured.finding;
		} else rows.push(captured.row);
	}
	if (violation) return { status: "violation", violation };
	if (finding) return { status: "corrupt", finding };
	return { status: "ok", cacheValid: true, row: rows };
}

export function edgeChild(edge: GroupGraphEdgeRow): ResourceRef {
	return freezeRef(edge.childType, edge.childId);
}

export function edgeParent(edge: GroupGraphEdgeRow): ResourceRef {
	return freezeRef(edge.parentType, edge.parentId);
}

// ---------------------------------------------------------------------------------------------
// Bounded upward closure
// ---------------------------------------------------------------------------------------------

export interface GroupGraphClosureNode {
	readonly ref: ResourceRef;
	readonly key: string;
	/** `null` for an absent node: its witness is the absent witness, never revision 0. */
	readonly row: GroupGraphNodeRow | null;
	/** Complete parent edges, sorted by parent in UTF-16 order. */
	readonly parentEdges: readonly GroupGraphEdgeRow[];
	/** Whether some visited edge reaches this node. */
	readonly reachedByEdge: boolean;
	/** Whether the walk started at this node. */
	readonly start: boolean;
}

export interface GroupGraphClosure {
	/** Visited nodes in canonical BFS order: starts first, then by level, parents in UTF-16 order. */
	readonly order: readonly string[];
	readonly nodes: ReadonlyMap<string, GroupGraphClosureNode>;
	/** Longest upward path, in edges, from each visited node. */
	readonly longestUp: ReadonlyMap<string, number>;
	/** Maximum `longestUp` over visited nodes. */
	readonly maxDepth: number;
	/** Number of `readNode` plus `readParentEdges` calls made. */
	readonly reads: number;
}

export type GroupGraphClosureResult =
	| { readonly status: "complete"; readonly closure: GroupGraphClosure }
	| { readonly status: "corrupt"; readonly finding: GroupGraphStructuralFinding }
	| { readonly status: "overflow"; readonly overflow: GroupGraphOverflow }
	| { readonly status: "reader_violation"; readonly violation: GroupGraphReaderViolation };

interface MutableClosureNode {
	ref: ResourceRef;
	key: string;
	row: GroupGraphNodeRow | null;
	parentEdges: GroupGraphEdgeRow[];
	reachedByEdge: boolean;
	start: boolean;
	level: number;
}

/**
 * Walk the complete upward closure of `starts` breadth-first, then validate it.
 *
 * Bounds: at most `GROUP_GRAPH_MAX_GROUPS` distinct nodes, at most `GROUP_GRAPH_PARENT_READ_LIMIT`
 * parent rows per node, and a node discovered beyond `GROUP_GRAPH_MAX_DEPTH` levels is a depth
 * violation. A full parent read or a 65th distinct node is overflow evidence: the walk stops and
 * reports it rather than truncating.
 *
 * Determinism, precisely: for a fixed set of rows per read, the complete result and every refusal
 * (status, kind or reason, and refs) are independent of the order in which a reader returns rows.
 * Parent rows are sorted before use, so the visit order is canonical; problems within one read
 * are reduced by fixed precedence and attributed to the read's key (`captureParentEdges`). Across
 * reads, the first problem in canonical visit order wins.
 *
 * Once complete, the walk checks, in this order: missing nodes (an absent node that is reached by
 * an edge or has parent edges), cycles, actual longest-path depth (computed from edges only, never
 * from height caches), and local height-cache consistency (each node height within 0..4, each edge
 * `child_down` equal to the child height, and each parent at least one above that edge's
 * `child_down`).
 *
 * `starts` must be canonical, distinct, sorted, and at most `GROUP_GRAPH_MAX_GROUPS` long.
 */
export async function walkGroupGraphClosure(
	profile: GroupGraphProfile,
	reader: GroupGraphClosureReader,
	starts: readonly ResourceRef[],
): Promise<GroupGraphClosureResult> {
	const nodes = new Map<string, MutableClosureNode>();
	const order: string[] = [];
	for (const ref of starts) {
		const key = groupGraphKey(ref);
		nodes.set(key, {
			ref,
			key,
			row: null,
			parentEdges: [],
			reachedByEdge: false,
			start: true,
			level: 0,
		});
		order.push(key);
	}
	let reads = 0;
	for (let index = 0; index < order.length; index += 1) {
		const current = nodes.get(order[index] as string) as MutableClosureNode;
		reads += 2;
		const rawNode = await reader.readNode(current.ref);
		if (rawNode !== null) {
			const captured = captureNodeRow(profile, current.ref, rawNode);
			if (captured.status === "violation")
				return { status: "reader_violation", violation: captured.violation };
			if (captured.status === "corrupt") return { status: "corrupt", finding: captured.finding };
			current.row = captured.row;
		}
		const rawEdges = await reader.readParentEdges(current.ref, GROUP_GRAPH_PARENT_READ_LIMIT);
		if (!Array.isArray(rawEdges))
			return {
				status: "reader_violation",
				violation: readerViolation("invalid_result", current.ref),
			};
		if (rawEdges.length > GROUP_GRAPH_PARENT_READ_LIMIT)
			return { status: "reader_violation", violation: readerViolation("row_limit", current.ref) };
		const capturedEdges = captureParentEdges(profile, current.ref, rawEdges);
		if (capturedEdges.status === "violation")
			return { status: "reader_violation", violation: capturedEdges.violation };
		if (capturedEdges.status === "corrupt")
			return { status: "corrupt", finding: capturedEdges.finding };
		const edges = [...capturedEdges.row];
		edges.sort((left, right) => compareGroupRefs(edgeParent(left), edgeParent(right)));
		for (let edge = 1; edge < edges.length; edge += 1) {
			const parent = edgeParent(edges[edge] as GroupGraphEdgeRow);
			if (compareGroupRefs(edgeParent(edges[edge - 1] as GroupGraphEdgeRow), parent) === 0)
				return { status: "corrupt", finding: structural("duplicate_edge", current.ref, parent) };
		}
		if (edges.length === GROUP_GRAPH_PARENT_READ_LIMIT)
			return { status: "overflow", overflow: { kind: "parent_overflow", group: current.ref } };
		current.parentEdges = edges;
		for (const edge of edges) {
			const parent = edgeParent(edge);
			const key = groupGraphKey(parent);
			const known = nodes.get(key);
			if (known) {
				known.reachedByEdge = true;
				continue;
			}
			if (nodes.size === GROUP_GRAPH_MAX_GROUPS)
				return { status: "overflow", overflow: { kind: "closure_overflow", group: parent } };
			const level = current.level + 1;
			if (level > GROUP_GRAPH_MAX_DEPTH)
				return { status: "corrupt", finding: structural("depth_exceeded", current.ref, parent) };
			nodes.set(key, {
				ref: parent,
				key,
				row: null,
				parentEdges: [],
				reachedByEdge: true,
				start: false,
				level,
			});
			order.push(key);
		}
	}

	for (const key of order) {
		const node = nodes.get(key) as MutableClosureNode;
		if (node.row === null && (node.reachedByEdge || node.parentEdges.length > 0))
			return { status: "corrupt", finding: structural("missing_node", node.ref) };
	}

	const longestUp = new Map<string, number>();
	const visiting = new Set<string>();
	let cycle: GroupGraphStructuralFinding | null = null;
	const visit = (key: string): number => {
		const known = longestUp.get(key);
		if (known !== undefined) return known;
		const node = nodes.get(key) as MutableClosureNode;
		visiting.add(key);
		let longest = 0;
		for (const edge of node.parentEdges) {
			const parentKey = groupGraphKey(edgeParent(edge));
			if (visiting.has(parentKey)) {
				cycle ??= structural("cycle", node.ref, edgeParent(edge));
				continue;
			}
			longest = Math.max(longest, 1 + visit(parentKey));
		}
		visiting.delete(key);
		longestUp.set(key, longest);
		return longest;
	};
	for (const key of order) {
		visit(key);
		if (cycle) return { status: "corrupt", finding: cycle };
	}

	let maxDepth = 0;
	for (const key of order) {
		const depth = longestUp.get(key) as number;
		if (depth > GROUP_GRAPH_MAX_DEPTH) {
			const node = nodes.get(key) as MutableClosureNode;
			return { status: "corrupt", finding: structural("depth_exceeded", node.ref) };
		}
		maxDepth = Math.max(maxDepth, depth);
	}

	for (const key of order) {
		const node = nodes.get(key) as MutableClosureNode;
		const row = node.row;
		if (row === null) continue;
		if (row.down > GROUP_GRAPH_MAX_DEPTH)
			return { status: "corrupt", finding: structural("height_inconsistent", node.ref) };
		for (const edge of node.parentEdges) {
			const parent = nodes.get(groupGraphKey(edgeParent(edge))) as MutableClosureNode;
			const parentDown = (parent.row as GroupGraphNodeRow).down;
			if (edge.childDown !== row.down || parentDown < edge.childDown + 1)
				return {
					status: "corrupt",
					finding: structural("height_inconsistent", node.ref, parent.ref),
				};
		}
	}

	const frozen = new Map<string, GroupGraphClosureNode>();
	for (const key of order) {
		const node = nodes.get(key) as MutableClosureNode;
		frozen.set(
			key,
			Object.freeze({
				ref: node.ref,
				key,
				row: node.row,
				parentEdges: Object.freeze(node.parentEdges),
				reachedByEdge: node.reachedByEdge,
				start: node.start,
			}),
		);
	}
	return {
		status: "complete",
		closure: Object.freeze({
			order: Object.freeze(order),
			nodes: frozen,
			longestUp,
			maxDepth,
			reads,
		}),
	};
}

// ---------------------------------------------------------------------------------------------
// Link / unlink planning (GW1-GW3)
// ---------------------------------------------------------------------------------------------

/**
 * Caller assertions for one planned structural command. They are not proved here: the caller (the
 * future SQL graph session) must hold the B/A fences and Gg X for this transaction, must have
 * verified the active lifecycle under that lock, and must have authorized this exact concrete
 * bootstrap action through the independent control plane before planning. The planner refuses a
 * session whose assertions do not name this command, so a plan cannot be produced for one action
 * under another's authorization. This is deliberately not an authorization-free command facade.
 */
export interface GroupGraphCommandSession {
	readonly graphLock: "exclusive";
	readonly lifecycleState: "active";
	readonly authorizedAction: "link" | "unlink";
	readonly profile: GroupGraphProfile;
	readonly reader: GroupGraphPlannerReader;
	/** Required for link. Normal unlink does not consult the registry. */
	readonly registry?: GroupRegistryReader;
}

export interface GroupGraphCommand {
	readonly kind: "link" | "unlink";
	readonly child: ResourceRef;
	readonly parent: ResourceRef;
}

export interface GroupGraphEdgeKey {
	readonly child: ResourceRef;
	readonly parent: ResourceRef;
}

export interface GroupGraphHeightUpdate {
	readonly group: ResourceRef;
	readonly from: number;
	readonly to: number;
}

export interface GroupGraphChildDownUpdate {
	readonly child: ResourceRef;
	readonly parent: ResourceRef;
	readonly from: number;
	readonly to: number;
}

export type GroupGraphCommandRefusal =
	| "requirements_unmet"
	| "invalid_command"
	| "self_link"
	| "would_cycle"
	| "depth_limit"
	| "registry_unavailable"
	| "closure_overflow"
	| "graph_corrupt"
	| "reader_violation";

export interface GroupGraphCommandChange {
	readonly outcome: "change";
	readonly command: "link" | "unlink";
	/** Nodes to create; each takes its first parent-set revision from the structural allocator. */
	readonly nodeCreates: readonly {
		readonly group: ResourceRef;
		readonly registryIncarnation: string | null;
	}[];
	/** Isolated nodes whose stale registry incarnation is re-stamped. */
	readonly nodeRestamps: readonly {
		readonly group: ResourceRef;
		readonly registryIncarnation: string | null;
	}[];
	readonly edgeInsert: (GroupGraphEdgeKey & { readonly childDown: number }) | null;
	readonly edgeDelete: GroupGraphEdgeKey | null;
	/** Every node whose complete parent-set revision the structural allocator advances. Sorted. */
	readonly parentSetAdvances: readonly ResourceRef[];
	readonly nodeDownUpdates: readonly GroupGraphHeightUpdate[];
	readonly edgeChildDownUpdates: readonly GroupGraphChildDownUpdate[];
	/** Propagation rounds that recomputed at least one node. At most `GROUP_GRAPH_HEIGHT_ROUNDS`. */
	readonly heightRounds: number;
}

export type GroupGraphCommandPlan =
	| { readonly outcome: "noop"; readonly command: "link" | "unlink" }
	| GroupGraphCommandChange
	| {
			readonly outcome: "refused";
			readonly command: "link" | "unlink";
			readonly refusal: GroupGraphCommandRefusal;
			/** Present for `graph_corrupt`: a quarantine-confirmation candidate. */
			readonly finding?: GroupGraphStructuralFinding;
			/** Present for `reader_violation`: never a quarantine candidate. */
			readonly violation?: GroupGraphReaderViolation;
			readonly group?: ResourceRef;
	  };

interface PlanRefusalDetail {
	readonly finding?: GroupGraphStructuralFinding;
	readonly violation?: GroupGraphReaderViolation;
	readonly group?: ResourceRef;
}

class PlanRefusal extends Error {
	constructor(
		readonly refusal: GroupGraphCommandRefusal,
		readonly detail: PlanRefusalDetail = {},
	) {
		super(refusal);
	}
}

function corrupt(kind: GroupGraphStructuralKind, group: ResourceRef, related?: ResourceRef): never {
	throw new PlanRefusal("graph_corrupt", { finding: structural(kind, group, related) });
}

function violated(reason: GroupGraphReaderViolationReason, group: ResourceRef): never {
	const violation = readerViolation(reason, group);
	throw new PlanRefusal("reader_violation", { violation, group });
}

function unwrap<T>(captured: CapturedRow<T>): T {
	if (captured.status === "violation")
		throw new PlanRefusal("reader_violation", {
			violation: captured.violation,
			group: captured.violation.group,
		});
	if (captured.status === "corrupt")
		throw new PlanRefusal("graph_corrupt", { finding: captured.finding });
	return captured.row;
}

async function readNodeChecked(
	session: GroupGraphCommandSession,
	group: ResourceRef,
): Promise<GroupGraphNodeRow | null> {
	const raw = await session.reader.readNode(group);
	if (raw === null) return null;
	return unwrap(captureNodeRow(session.profile, group, raw));
}

async function readHighestChecked(
	session: GroupGraphCommandSession,
	parent: ResourceRef,
	excluding: readonly ResourceRef[],
): Promise<GroupGraphEdgeRow | null> {
	const raw = await session.reader.readHighestChildEdge(parent, excluding);
	if (raw === null) return null;
	const row = unwrap(captureEdgeRow(session.profile, { parent }, raw));
	const child = edgeChild(row);
	if (excluding.some((excluded) => compareGroupRefs(excluded, child) === 0))
		violated("excluded_child", parent);
	return row;
}

async function hasAnyParent(
	session: GroupGraphCommandSession,
	child: ResourceRef,
): Promise<boolean> {
	const raw = await session.reader.readParentEdges(child, 1);
	if (!Array.isArray(raw)) violated("invalid_result", child);
	if (raw.length > 1) violated("row_limit", child);
	unwrap(captureParentEdges(session.profile, child, raw));
	return raw.length === 1;
}

function recomputedDown(highest: GroupGraphEdgeRow | null): number {
	return highest === null ? 0 : highest.childDown + 1;
}

/**
 * Plan one normal link or unlink. The plan is pure data: the caller applies it in the same
 * transaction that produced every read, allocating revisions from the structural allocator.
 *
 * Link (C -> P): canonical, distinct, currently present registry endpoints; an existing logical
 * edge is an idempotent no-op. A stored node whose registry incarnation differs is re-stamped only
 * when isolated (no parent edge and no child edge); otherwise the link refuses. P's upward closure
 * (P included) is walked with the shared bounds; C inside it refuses as a cycle. The actual longest
 * `up(P)` is used, and `down(C) + 1 + up(P) <= 4` is required. C and P must agree with an indexed
 * highest-child recomputation, and every closure edge must satisfy the local height inequalities.
 * These local checks prove height preservation by induction only while every earlier write kept
 * them (C1); a consistently forged subtree below C can escape them, which is why the resolver
 * independently measures real path length.
 *
 * Unlink (C -> P): canonical IDs only, no registry. A missing edge is an idempotent no-op. P's
 * closure is captured before removal with identical bounds; if it overflows the unlink refuses and
 * a repair path is required. Heights are then recomputed with C's edge excluded.
 *
 * Height propagation visits P and its affected ancestors in layers of longest distance from P, at
 * most five layers over at most 64 nodes, with one highest-child read per recomputed node. No
 * descendant scan, degree cap, or closure counter is used.
 */
export async function planGroupGraphCommand(
	session: GroupGraphCommandSession,
	command: GroupGraphCommand,
): Promise<GroupGraphCommandPlan> {
	const kind = command?.kind;
	const commandKind = kind === "unlink" ? "unlink" : "link";
	try {
		if (kind !== "link" && kind !== "unlink") throw new PlanRefusal("invalid_command");
		const profile = captureGroupGraphProfile(session?.profile);
		if (
			!profile ||
			session.graphLock !== "exclusive" ||
			session.lifecycleState !== "active" ||
			session.authorizedAction !== kind ||
			(kind === "link" && !session.registry)
		)
			throw new PlanRefusal("requirements_unmet");
		const bound: GroupGraphCommandSession = { ...session, profile };
		const child = captureGroupRef(profile, command.child);
		const parent = captureGroupRef(profile, command.parent);
		if (!child || !parent) throw new PlanRefusal("invalid_command");
		if (compareGroupRefs(child, parent) === 0) throw new PlanRefusal("self_link", { group: child });
		return kind === "link"
			? await planLink(bound, child, parent)
			: await planUnlink(bound, child, parent);
	} catch (error) {
		if (!(error instanceof PlanRefusal)) throw error;
		return Object.freeze({
			outcome: "refused",
			command: commandKind,
			refusal: error.refusal,
			...(error.detail.finding ? { finding: error.detail.finding } : {}),
			...(error.detail.violation ? { violation: error.detail.violation } : {}),
			...(error.detail.group ? { group: error.detail.group } : {}),
		});
	}
}

async function readEdgeChecked(
	session: GroupGraphCommandSession,
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphEdgeRow | null> {
	const raw = await session.reader.readEdge(child, parent);
	if (raw === null) return null;
	return unwrap(captureEdgeRow(session.profile, { child, parent }, raw));
}

async function registryIncarnation(
	session: GroupGraphCommandSession,
	group: ResourceRef,
): Promise<string | null> {
	const endpoint = await (session.registry as GroupRegistryReader).readEndpoint(group);
	if (endpoint?.present !== true) throw new PlanRefusal("registry_unavailable", { group });
	if (session.profile.identityStability === "ids_never_reused") return null;
	if (!validOpaqueId(endpoint.incarnation))
		throw new PlanRefusal("registry_unavailable", { group });
	return endpoint.incarnation;
}

async function closureOf(
	session: GroupGraphCommandSession,
	parent: ResourceRef,
): Promise<GroupGraphClosure> {
	const walked = await walkGroupGraphClosure(session.profile, session.reader, [parent]);
	switch (walked.status) {
		case "complete":
			return walked.closure;
		case "corrupt":
			throw new PlanRefusal("graph_corrupt", { finding: walked.finding });
		case "overflow":
			throw new PlanRefusal("closure_overflow", { group: walked.overflow.group });
		default:
			throw new PlanRefusal("reader_violation", {
				violation: walked.violation,
				group: walked.violation.group,
			});
	}
}

/** Check a node's cached height against one indexed highest-child read. */
async function checkLocalHeight(
	session: GroupGraphCommandSession,
	group: ResourceRef,
	row: GroupGraphNodeRow | null,
): Promise<void> {
	const highest = await readHighestChecked(session, group, []);
	if (row === null) {
		// No `related`: which child a tie-breaking index returns is not evidence.
		if (highest !== null) corrupt("missing_node", group);
		return;
	}
	if (row.down > GROUP_GRAPH_MAX_DEPTH || row.down !== recomputedDown(highest))
		corrupt("height_inconsistent", group);
}

async function planLink(
	session: GroupGraphCommandSession,
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphCommandPlan> {
	const childIncarnation = await registryIncarnation(session, child);
	const parentIncarnation = await registryIncarnation(session, parent);
	const existing = await readEdgeChecked(session, child, parent);
	const childRow = await readNodeChecked(session, child);
	const parentRow = await readNodeChecked(session, parent);
	const endpoints = [
		[child, childRow, childIncarnation],
		[parent, parentRow, parentIncarnation],
	] as const;
	if (existing) {
		if (!childRow) corrupt("missing_node", child, parent);
		if (!parentRow) corrupt("missing_node", parent, child);
		// An endpoint of an existing edge is never isolated, so a stale stamp cannot be re-stamped:
		// replaying a link over a recreated group refuses rather than reporting idempotent success.
		for (const [group, row, incarnation] of endpoints)
			if ((row as GroupGraphNodeRow).registryIncarnation !== incarnation)
				throw new PlanRefusal("registry_unavailable", { group });
		return Object.freeze({ outcome: "noop", command: "link" });
	}

	const nodeCreates: { group: ResourceRef; registryIncarnation: string | null }[] = [];
	const nodeRestamps: { group: ResourceRef; registryIncarnation: string | null }[] = [];
	for (const [group, row, incarnation] of endpoints) {
		if (row === null) {
			nodeCreates.push({ group, registryIncarnation: incarnation });
			continue;
		}
		if (row.registryIncarnation === incarnation) continue;
		const isolated =
			!(await hasAnyParent(session, group)) &&
			(await readHighestChecked(session, group, [])) === null;
		if (!isolated) throw new PlanRefusal("registry_unavailable", { group });
		nodeRestamps.push({ group, registryIncarnation: incarnation });
	}

	if (childRow === null && (await hasAnyParent(session, child))) corrupt("missing_node", child);
	await checkLocalHeight(session, child, childRow);
	const closure = await closureOf(session, parent);
	if (closure.nodes.has(groupGraphKey(child)))
		throw new PlanRefusal("would_cycle", { group: child });
	await checkLocalHeight(session, parent, parentRow);

	const downC = childRow?.down ?? 0;
	const upP = closure.longestUp.get(groupGraphKey(parent)) as number;
	if (downC + 1 + upP > GROUP_GRAPH_MAX_DEPTH)
		throw new PlanRefusal("depth_limit", { group: child });

	const heights = await propagateHeights(session, closure, parent, {
		insert: { child, childDown: downC },
	});
	const advances = new Map<string, ResourceRef>();
	advances.set(groupGraphKey(child), child);
	for (const entry of [...nodeCreates, ...nodeRestamps])
		advances.set(groupGraphKey(entry.group), entry.group);
	return Object.freeze({
		outcome: "change",
		command: "link",
		nodeCreates: Object.freeze(nodeCreates),
		nodeRestamps: Object.freeze(nodeRestamps),
		edgeInsert: Object.freeze({ child, parent, childDown: downC }),
		edgeDelete: null,
		parentSetAdvances: Object.freeze([...advances.values()].sort(compareGroupRefs)),
		...heights,
	});
}

async function planUnlink(
	session: GroupGraphCommandSession,
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphCommandPlan> {
	const existing = await readEdgeChecked(session, child, parent);
	if (!existing) return Object.freeze({ outcome: "noop", command: "unlink" });
	const childRow = await readNodeChecked(session, child);
	if (!childRow) corrupt("missing_node", child, parent);
	if (!(await readNodeChecked(session, parent))) corrupt("missing_node", parent, child);
	if (existing.childDown !== childRow.down) corrupt("height_inconsistent", child, parent);
	await checkLocalHeight(session, child, childRow);
	const closure = await closureOf(session, parent);
	if (closure.nodes.has(groupGraphKey(child))) corrupt("cycle", child, parent);
	const parentNode = closure.nodes.get(groupGraphKey(parent)) as GroupGraphClosureNode;
	await checkLocalHeight(session, parent, parentNode.row);

	const heights = await propagateHeights(session, closure, parent, { remove: child });
	return Object.freeze({
		outcome: "change",
		command: "unlink",
		nodeCreates: Object.freeze([]),
		nodeRestamps: Object.freeze([]),
		edgeInsert: null,
		edgeDelete: Object.freeze({ child, parent }),
		parentSetAdvances: Object.freeze([child]),
		...heights,
	});
}

/**
 * Recompute heights for P and its affected ancestors after one edge change into P.
 *
 * Layers are the longest distance from P inside its validated closure, so every node is recomputed
 * after each of its changed closure children. A node is read only when it is P or one of its
 * closure children changed. Its new height is one more than the maximum of (a) the one highest
 * stored child edge, skipping every child whose edge this plan already rewrote or removed, and
 * (b) those rewritten edges' planned values.
 */
async function propagateHeights(
	session: GroupGraphCommandSession,
	closure: GroupGraphClosure,
	parent: ResourceRef,
	change:
		| { readonly insert: { child: ResourceRef; childDown: number } }
		| { readonly remove: ResourceRef },
): Promise<{
	nodeDownUpdates: readonly GroupGraphHeightUpdate[];
	edgeChildDownUpdates: readonly GroupGraphChildDownUpdate[];
	heightRounds: number;
}> {
	const parentKey = groupGraphKey(parent);
	// Longest distance from P, in topological order of the acyclic closure.
	const distance = new Map<string, number>([[parentKey, 0]]);
	const topo: string[] = [];
	const done = new Set<string>();
	const order = (key: string): void => {
		if (done.has(key)) return;
		done.add(key);
		for (const edge of (closure.nodes.get(key) as GroupGraphClosureNode).parentEdges)
			order(groupGraphKey(edgeParent(edge)));
		topo.push(key);
	};
	order(parentKey);
	topo.reverse();
	for (const key of topo) {
		const from = distance.get(key) as number;
		for (const edge of (closure.nodes.get(key) as GroupGraphClosureNode).parentEdges) {
			const next = groupGraphKey(edgeParent(edge));
			distance.set(next, Math.max(distance.get(next) ?? 0, from + 1));
		}
	}

	const height = new Map<string, number>();
	for (const key of topo) height.set(key, closure.nodes.get(key)?.row?.down ?? 0);
	// Planned child edge values into each node, keyed by child, plus removed children.
	const rewritten = new Map<string, Map<string, { child: ResourceRef; childDown: number }>>();
	const excluded = new Map<string, ResourceRef[]>();
	if ("insert" in change) {
		rewritten.set(parentKey, new Map([[groupGraphKey(change.insert.child), change.insert]]));
		excluded.set(parentKey, [change.insert.child]);
	} else excluded.set(parentKey, [change.remove]);
	const dirty = new Set<string>([parentKey]);
	const nodeDownUpdates: GroupGraphHeightUpdate[] = [];
	const edgeChildDownUpdates: GroupGraphChildDownUpdate[] = [];
	let heightRounds = 0;

	const layers: string[][] = [];
	for (const key of topo) {
		const layer = distance.get(key) as number;
		(layers[layer] ??= []).push(key);
	}
	for (const layer of layers) {
		const pending = (layer ?? [])
			.filter((key) => dirty.has(key))
			.sort((left, right) =>
				compareGroupRefs(
					(closure.nodes.get(left) as GroupGraphClosureNode).ref,
					(closure.nodes.get(right) as GroupGraphClosureNode).ref,
				),
			);
		if (pending.length === 0) continue;
		heightRounds += 1;
		for (const key of pending) {
			const node = closure.nodes.get(key) as GroupGraphClosureNode;
			const skip = excluded.get(key) ?? [];
			const highest = await readHighestChecked(session, node.ref, skip);
			let best = highest === null ? -1 : highest.childDown;
			for (const planned of rewritten.get(key)?.values() ?? [])
				best = Math.max(best, planned.childDown);
			const next = best + 1;
			if (next > GROUP_GRAPH_MAX_DEPTH) corrupt("height_inconsistent", node.ref);
			const previous = height.get(key) as number;
			if (next === previous) continue;
			height.set(key, next);
			nodeDownUpdates.push({ group: node.ref, from: previous, to: next });
			for (const edge of node.parentEdges) {
				const ancestor = edgeParent(edge);
				const ancestorKey = groupGraphKey(ancestor);
				edgeChildDownUpdates.push({
					child: node.ref,
					parent: ancestor,
					from: edge.childDown,
					to: next,
				});
				const planned = rewritten.get(ancestorKey) ?? new Map();
				planned.set(key, { child: node.ref, childDown: next });
				rewritten.set(ancestorKey, planned);
				excluded.set(ancestorKey, [...(excluded.get(ancestorKey) ?? []), node.ref]);
				dirty.add(ancestorKey);
			}
		}
	}
	return {
		nodeDownUpdates: Object.freeze(nodeDownUpdates.map((entry) => Object.freeze(entry))),
		edgeChildDownUpdates: Object.freeze(edgeChildDownUpdates.map((entry) => Object.freeze(entry))),
		heightRounds,
	};
}
