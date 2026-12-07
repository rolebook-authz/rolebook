import type { ResourceRef } from "@rolebook/core";
import type {
	GroupGraphCommandChange,
	GroupGraphCommandSession,
	GroupGraphEdgeRow,
	GroupGraphNodeRow,
	GroupGraphPlannerReader,
	GroupGraphProfile,
	GroupRegistryEndpoint,
	GroupRegistryReader,
} from "../src/group-graph-structure.js";

/**
 * In-memory graph store for the pure graph tests. It is test-only: it plays one database snapshot,
 * counts every read, can return rows in forward, reverse, or seeded-shuffled order (ties in the
 * highest-child index included), and applies planned changes while asserting each planned `from`
 * value matches the stored one. It never decides semantics; the oracles below compute expectations
 * independently from the bare edge set.
 */

export const TENANT = "tenant_a";
export const PROFILE_ID = "profile_main";
export const TEAM = "team";

export const profile: GroupGraphProfile = Object.freeze({
	tenantId: TENANT,
	profileId: PROFILE_ID,
	groupType: TEAM,
	identityStability: "registry_incarnation",
});

export function t(id: string): ResourceRef {
	return { type: TEAM, id };
}

const key = (ref: ResourceRef): string => JSON.stringify([ref.type, ref.id]);
const edgeKey = (child: string, parent: string): string => JSON.stringify([child, parent]);

export type RowOrder = "forward" | "reverse" | number;

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

export function shuffle<T>(items: readonly T[], seed: number): T[] {
	const random = mulberry32(seed);
	const copy = [...items];
	for (let index = copy.length - 1; index > 0; index -= 1) {
		const other = Math.floor(random() * (index + 1));
		[copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
	}
	return copy;
}

export interface Counters {
	readNode: number;
	readParentEdges: number;
	readEdge: number;
	readHighestChildEdge: number;
	readEndpoint: number;
}

export class MemoryGraph {
	readonly nodes = new Map<
		string,
		{ -readonly [K in keyof GroupGraphNodeRow]: GroupGraphNodeRow[K] }
	>();
	readonly edges = new Map<
		string,
		{ -readonly [K in keyof GroupGraphEdgeRow]: GroupGraphEdgeRow[K] }
	>();
	/** Registry endpoints: id -> incarnation. Absent id means missing endpoint. */
	readonly registry = new Map<string, string | null>();
	counters: Counters = {
		readNode: 0,
		readParentEdges: 0,
		readEdge: 0,
		readHighestChildEdge: 0,
		readEndpoint: 0,
	};
	allocator = 0;
	order: RowOrder = "forward";
	/** Raw overrides injected by corruption tests. */
	nodeOverride = new Map<string, unknown>();
	parentEdgesOverride = new Map<string, unknown>();
	extraParentEdges = new Map<string, unknown[]>();

	constructor(readonly graphProfile: GroupGraphProfile = profile) {}

	resetCounters(): void {
		this.counters = {
			readNode: 0,
			readParentEdges: 0,
			readEdge: 0,
			readHighestChildEdge: 0,
			readEndpoint: 0,
		};
	}

	allocate(): string {
		this.allocator += 1;
		return String(this.allocator);
	}

	/** Register endpoints in the group registry with incarnation `inc-<id>` by default. */
	register(...ids: string[]): this {
		for (const id of ids)
			this.registry.set(
				id,
				this.graphProfile.identityStability === "ids_never_reused" ? null : `inc-${id}`,
			);
		return this;
	}

	/** Store a node directly (bypassing planning) with given height. */
	putNode(id: string, down = 0, extra: Partial<GroupGraphNodeRow> = {}): this {
		this.nodes.set(key(t(id)), {
			tenantId: this.graphProfile.tenantId,
			profileId: this.graphProfile.profileId,
			groupType: TEAM,
			groupId: id,
			down,
			parentSetRevision: this.allocate(),
			registryIncarnation:
				this.graphProfile.identityStability === "ids_never_reused" ? null : `inc-${id}`,
			...extra,
		});
		return this;
	}

	/** Store an edge directly (bypassing planning). */
	putEdge(
		child: string,
		parent: string,
		childDown = 0,
		extra: Partial<GroupGraphEdgeRow> = {},
	): this {
		this.edges.set(edgeKey(child, parent), {
			tenantId: this.graphProfile.tenantId,
			profileId: this.graphProfile.profileId,
			childType: TEAM,
			childId: child,
			parentType: TEAM,
			parentId: parent,
			childDown,
			...extra,
		});
		return this;
	}

	/**
	 * Store a whole graph directly with exact height caches computed by the oracle. Every node
	 * named by an edge or in `isolated` gets a node row and a registry endpoint.
	 */
	static fromEdges(
		edges: readonly (readonly [string, string])[],
		isolated: readonly string[] = [],
	): MemoryGraph {
		const graph = new MemoryGraph();
		const ids = new Set<string>(isolated);
		for (const [child, parent] of edges) {
			ids.add(child);
			ids.add(parent);
		}
		const heights = oracleHeights(edges, [...ids]);
		for (const id of [...ids].sort()) graph.putNode(id, heights.get(id) ?? 0).register(id);
		for (const [child, parent] of edges) graph.putEdge(child, parent, heights.get(child) ?? 0);
		return graph;
	}

	private ordered<T>(items: T[], compare: (a: T, b: T) => number): T[] {
		const sorted = items.sort(compare);
		if (this.order === "forward") return sorted;
		if (this.order === "reverse") return sorted.reverse();
		return shuffle(sorted, this.order);
	}

	reader(): GroupGraphPlannerReader & GroupRegistryReader {
		return {
			readNode: (group) => {
				this.counters.readNode += 1;
				const k = key(group);
				if (this.nodeOverride.has(k)) return this.nodeOverride.get(k) as GroupGraphNodeRow;
				const node = this.nodes.get(k);
				return node ? { ...node } : null;
			},
			readParentEdges: (child, limit) => {
				this.counters.readParentEdges += 1;
				const k = key(child);
				if (this.parentEdgesOverride.has(k))
					return this.parentEdgesOverride.get(k) as GroupGraphEdgeRow[];
				const rows: unknown[] = [...this.edges.values()]
					.filter((edge) => edge.childType === child.type && edge.childId === child.id)
					.map((edge) => ({ ...edge }));
				rows.push(...(this.extraParentEdges.get(k) ?? []));
				return this.ordered(rows, () => 0).slice(0, limit) as GroupGraphEdgeRow[];
			},
			readEdge: (child, parent) => {
				this.counters.readEdge += 1;
				const edge = this.edges.get(edgeKey(child.id, parent.id));
				return edge ? { ...edge } : null;
			},
			readHighestChildEdge: (parent, excluding) => {
				this.counters.readHighestChildEdge += 1;
				const skip = new Set(excluding.map((ref) => ref.id));
				const rows = [...this.edges.values()].filter(
					(edge) => edge.parentId === parent.id && !skip.has(edge.childId),
				);
				if (rows.length === 0) return null;
				const top = Math.max(...rows.map((row) => row.childDown));
				const tied = this.ordered(
					rows.filter((row) => row.childDown === top),
					(a, b) => (a.childId < b.childId ? -1 : 1),
				);
				return { ...(tied[0] as GroupGraphEdgeRow) };
			},
			readEndpoint: (group): GroupRegistryEndpoint => {
				this.counters.readEndpoint += 1;
				if (!this.registry.has(group.id)) return { present: false };
				return { present: true, incarnation: this.registry.get(group.id) ?? null };
			},
		};
	}

	session(action: "link" | "unlink"): GroupGraphCommandSession {
		const reader = this.reader();
		return {
			graphLock: "exclusive",
			lifecycleState: "active",
			authorizedAction: action,
			profile: this.graphProfile,
			reader,
			registry: reader,
		};
	}

	/** Apply a planned change, asserting every planned `from` value is the stored value. */
	apply(plan: GroupGraphCommandChange): void {
		for (const create of plan.nodeCreates) {
			if (this.nodes.has(key(create.group)))
				throw new Error(`plan creates existing ${create.group.id}`);
			this.nodes.set(key(create.group), {
				tenantId: this.graphProfile.tenantId,
				profileId: this.graphProfile.profileId,
				groupType: TEAM,
				groupId: create.group.id,
				down: 0,
				parentSetRevision: "0",
				registryIncarnation: create.registryIncarnation,
			});
		}
		for (const restamp of plan.nodeRestamps) {
			const node = this.nodes.get(key(restamp.group));
			if (!node) throw new Error("restamp of absent node");
			node.registryIncarnation = restamp.registryIncarnation;
		}
		if (plan.edgeInsert) {
			const k = edgeKey(plan.edgeInsert.child.id, plan.edgeInsert.parent.id);
			if (this.edges.has(k)) throw new Error("insert of existing edge");
			this.putEdge(plan.edgeInsert.child.id, plan.edgeInsert.parent.id, plan.edgeInsert.childDown);
		}
		if (plan.edgeDelete) {
			const k = edgeKey(plan.edgeDelete.child.id, plan.edgeDelete.parent.id);
			if (!this.edges.delete(k)) throw new Error("delete of missing edge");
		}
		for (const advance of plan.parentSetAdvances) {
			const node = this.nodes.get(key(advance));
			if (!node) throw new Error("advance of absent node");
			node.parentSetRevision = this.allocate();
		}
		for (const update of plan.nodeDownUpdates) {
			const node = this.nodes.get(key(update.group));
			if (!node || node.down !== update.from)
				throw new Error(`stale node update ${update.group.id}`);
			node.down = update.to;
		}
		for (const update of plan.edgeChildDownUpdates) {
			const edge = this.edges.get(edgeKey(update.child.id, update.parent.id));
			if (!edge || edge.childDown !== update.from)
				throw new Error(`stale edge update ${update.child.id}`);
			edge.childDown = update.to;
		}
	}

	edgeList(): [string, string][] {
		return [...this.edges.values()].map((edge) => [edge.childId, edge.parentId]);
	}

	/** Whether every cache equals the oracle heights of the current edge set. */
	cachesExact(): boolean {
		const heights = oracleHeights(
			this.edgeList(),
			[...this.nodes.values()].map((node) => node.groupId),
		);
		for (const node of this.nodes.values())
			if (node.down !== heights.get(node.groupId)) return false;
		for (const edge of this.edges.values())
			if (edge.childDown !== this.nodes.get(key(t(edge.childId)))?.down) return false;
		return true;
	}
}

// -------------------------------------------------------------------------------------------
// Independent oracles over a bare edge list (child, parent). Exponential, for small graphs only.
// -------------------------------------------------------------------------------------------

/** Longest downward path from each node; requires an acyclic edge set. */
export function oracleHeights(
	edges: readonly (readonly [string, string])[],
	ids: readonly string[],
): Map<string, number> {
	const children = new Map<string, string[]>();
	for (const [child, parent] of edges)
		children.set(parent, [...(children.get(parent) ?? []), child]);
	const height = (id: string, guard: number): number => {
		if (guard > 64) throw new Error("oracleHeights on a cyclic graph");
		let best = 0;
		for (const child of children.get(id) ?? []) best = Math.max(best, 1 + height(child, guard + 1));
		return best;
	};
	return new Map(ids.map((id) => [id, height(id, 0)]));
}

export interface OracleLineage {
	readonly reachable: string[];
	readonly cyclic: boolean;
	/** Longest simple upward path in edges from any direct node (only meaningful when acyclic). */
	readonly longest: number;
}

/** Reachability by fixpoint, cycle by brute-force self-reachability, longest path by enumeration. */
export function oracleLineage(
	edges: readonly (readonly [string, string])[],
	direct: readonly string[],
): OracleLineage {
	const reach = new Set(direct);
	let grew = true;
	while (grew) {
		grew = false;
		for (const [child, parent] of edges)
			if (reach.has(child) && !reach.has(parent)) {
				reach.add(parent);
				grew = true;
			}
	}
	const parentsOf = (id: string): string[] =>
		edges.filter(([child]) => child === id).map(([, parent]) => parent);
	const reachesSelf = (start: string): boolean => {
		const seen = new Set<string>();
		const stack = parentsOf(start);
		while (stack.length) {
			const next = stack.pop() as string;
			if (next === start) return true;
			if (seen.has(next)) continue;
			seen.add(next);
			stack.push(...parentsOf(next));
		}
		return false;
	};
	const cyclic = [...reach].some(reachesSelf);
	let longest = 0;
	if (!cyclic) {
		const walk = (id: string, length: number): void => {
			longest = Math.max(longest, length);
			for (const parent of parentsOf(id)) walk(parent, length + 1);
		};
		for (const id of direct) walk(id, 0);
	}
	return { reachable: [...reach].sort(), cyclic, longest };
}
