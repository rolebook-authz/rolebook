/**
 * ROLEBOOK-71 relationship semantics gate: the in-memory world both prototypes read, the shared
 * bounded read layer, the error-precedence table, and the proof witness.
 *
 * Test-only research code. Nothing here is exported from a package entry point, published, or used
 * by a runtime path. See `docs/SECURITY_MODEL.md`.
 */
import { createHash } from "node:crypto";

export interface Ref {
	readonly type: string;
	readonly id: string;
}

export type ContextValue = string | number | boolean;
export type RequestContext = Readonly<Record<string, ContextValue>>;

/**
 * The closed conditional-edge grammar: an edge exists only while `context[context] === equals`
 * (strict equality on one scalar). A context without the key makes the edge unknown.
 */
export interface EdgeCondition {
	readonly context: string;
	readonly equals: ContextValue;
}

/**
 * The closed relation-expression grammar (S71-3). `role` holds when the subject holds that policy
 * role on the resource (directly, through a reached group, or from an ancestor of an inheriting
 * type). Expressions are finite trees; there is no recursion between relations.
 */
export type RelationExpr =
	| { readonly role: string }
	| { readonly union: readonly RelationExpr[] }
	| { readonly intersection: readonly RelationExpr[] }
	| { readonly exclusion: { readonly base: RelationExpr; readonly subtract: RelationExpr } };

/** Relation definitions keyed by concrete permission. */
export type RelationModel = Readonly<Record<string, RelationExpr>>;

/** Does the expression use anything beyond union of roles? */
export function usesIntersectionOrExclusion(expr: RelationExpr): boolean {
	if ("role" in expr) return false;
	if ("union" in expr) return expr.union.some(usesIntersectionOrExclusion);
	return true;
}

export interface WorldSubject extends Ref {
	readonly tenant: string;
}

export interface WorldGroup extends Ref {
	readonly tenant: string;
	/** Changes when a group is deleted and created again under the same id. */
	readonly incarnation: string;
}

/** A subject is a direct member of a group. */
export interface GroupMembershipLink {
	readonly id: string;
	readonly version: number;
	readonly subject: Ref;
	readonly group: Ref;
	readonly condition?: EdgeCondition;
}

/** Every member of `child` is also a member of `parent`. */
export interface GroupParentLink {
	readonly id: string;
	readonly version: number;
	readonly child: Ref;
	readonly parent: Ref;
	readonly condition?: EdgeCondition;
}

/** A resource's single parent link, with its own version. */
export interface ResourceParentLink extends Ref {
	readonly version: number;
}

export interface WorldResource extends Ref {
	readonly tenant: string;
	readonly incarnation: string;
	readonly sharingRevision: number;
	readonly parent?: ResourceParentLink;
}

/** A principal (subject or group) holds a policy role on one resource. */
export interface ResourceMembership {
	readonly id: string;
	readonly version: number;
	readonly principal: Ref;
	readonly role: string;
	readonly resource: Ref;
	readonly condition?: EdgeCondition;
}

export interface World {
	readonly tenants: readonly string[];
	/** A display label of the active policy generation; the proof also records the content digest. */
	readonly policyRevision: string;
	/** Resource types whose resources receive their ancestors' memberships (opt-in, Q3/Q14). */
	readonly inheritingTypes: readonly string[];
	readonly subjects: readonly WorldSubject[];
	readonly groups: readonly WorldGroup[];
	readonly groupMemberships: readonly GroupMembershipLink[];
	readonly groupParents: readonly GroupParentLink[];
	readonly resources: readonly WorldResource[];
	readonly memberships: readonly ResourceMembership[];
}

export interface CheckRequestSpec {
	readonly kind: "check";
	readonly tenant: string;
	readonly subject: Ref;
	readonly permission: string;
	readonly resource: Ref;
	readonly context?: RequestContext;
}

export interface ListRequestSpec {
	readonly kind: "list";
	readonly tenant: string;
	readonly subject: Ref;
	readonly permission: string;
	readonly resourceType: string;
	readonly context?: RequestContext;
}

/** Q13: which subjects of a finite universe would newly be allowed `permission` after a move. */
export interface MovePreflightSpec {
	readonly kind: "move-preflight";
	readonly tenant: string;
	readonly resource: Ref;
	readonly newParent: Ref;
	readonly permission: string;
	readonly subjects: readonly Ref[];
	readonly context?: RequestContext;
}

export type RequestSpec = CheckRequestSpec | ListRequestSpec | MovePreflightSpec;

/**
 * The deterministic error-precedence table (S71-3). When several apply, the earliest is reported.
 * Every unavailable reason outranks every unsupported one, so a cap is reported before a shape
 * approach A cannot express.
 */
export const UNAVAILABLE_REASONS = [
	"cross_tenant_link",
	"dangling_link",
	"cycle",
	"context_required",
	"lineage_depth_exceeded",
	"ancestry_cap",
	"principal_cap",
	"assignment_cap",
	"read_bound_exceeded",
] as const;
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number];

/** Approach A only: shapes the chosen resolver cannot express in Core's input. */
export const UNSUPPORTED_REASONS = [
	"unsupported_core_ancestry",
	"unsupported_permission",
	"unsupported_relation",
] as const;
export type UnsupportedReason = (typeof UNSUPPORTED_REASONS)[number];

export interface Unavailable {
	readonly status: "unavailable";
	readonly reason: UnavailableReason;
}

export interface Unsupported {
	readonly status: "unsupported";
	readonly reason: UnsupportedReason;
}

/** Pick the reported reason from a set independently of the order the reasons were found in. */
export function firstReason(
	reasons: ReadonlySet<UnavailableReason>,
): UnavailableReason | undefined {
	return UNAVAILABLE_REASONS.find((reason) => reasons.has(reason));
}

/** Fold many refusals into one by the precedence table: any unavailable before any unsupported. */
export function firstRefusal(
	refusals: readonly (Unavailable | Unsupported)[],
): Unavailable | Unsupported | undefined {
	const unavailable = firstReason(
		new Set(refusals.flatMap((entry) => (entry.status === "unavailable" ? [entry.reason] : []))),
	);
	if (unavailable !== undefined) return { status: "unavailable", reason: unavailable };
	const unsupported = UNSUPPORTED_REASONS.find((reason) =>
		refusals.some((entry) => entry.reason === reason),
	);
	return unsupported === undefined ? undefined : { status: "unsupported", reason: unsupported };
}

export interface Bounds {
	/** Core: distinct group principals (P). */
	readonly principals: number;
	/** Core: distinct assignments (S). */
	readonly assignments: number;
	/** Core: ancestors (A). */
	readonly ancestry: number;
	/** Parent-group links on the longest chain from a direct group (D); a proposal (O3). */
	readonly lineageDepth: number;
	/** Work: group links read per subject or per group (K = P + 1). */
	readonly linksPerNode: number;
	/** Work: membership rows read per resolution (M = 2 S). */
	readonly membershipRows: number;
	/** Work: resources of one type read per listing (L). */
	readonly listResources: number;
	/** Work: resources in a moved subtree read per preflight (R). */
	readonly preflightResources: number;
	/** Work: subjects in a preflight's universe (U). */
	readonly preflightSubjects: number;
}

/**
 * Core's limits (src/internal/input.ts `MAX`), the lineage depth limit and the work bounds. The
 * lineage limit of four and every work bound are proposals (O3), not agreed values.
 */
export const DEFAULT_BOUNDS: Bounds = Object.freeze({
	principals: 64,
	assignments: 256,
	ancestry: 16,
	lineageDepth: 4,
	linksPerNode: 65,
	membershipRows: 512,
	listResources: 10_000,
	preflightResources: 256,
	preflightSubjects: 64,
});

/**
 * Work counters, for tests and the measurement script only. A store row is "examined" when a
 * bounded read fetches it, and "retained" when the read keeps it.
 */
export interface ReadMeter {
	linksExamined: number;
	linksRetained: number;
	groupsRetained: number;
	resourcesExamined: number;
	membershipsExamined: number;
}

export function createMeter(): ReadMeter {
	return {
		linksExamined: 0,
		linksRetained: 0,
		groupsRetained: 0,
		resourcesExamined: 0,
		membershipsExamined: 0,
	};
}

/**
 * A bounded index read, as production storage would answer it: the first `limit + 1` rows in id
 * (or key) order, so the reader learns whether more than `limit` exist without reading them.
 */
export function readBounded<T>(
	rows: readonly T[] | undefined,
	limit: number,
): { readonly rows: T[]; readonly over: boolean } {
	const taken = (rows ?? []).slice(0, limit + 1);
	return { rows: taken, over: taken.length > limit };
}

/** Canonical ordering key of a reference: JSON of [type, id], compared by UTF-16 code units. */
export function refKey(ref: Ref): string {
	return JSON.stringify([ref.type, ref.id]);
}

export function compareRefs(left: Ref, right: Ref): number {
	return compareStrings(refKey(left), refKey(right));
}

export function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** JSON with object keys sorted, so equal content always has one spelling. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value !== null && typeof value === "object")
		return `{${Object.keys(value)
			.sort(compareStrings)
			.map(
				(key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
			)
			.join(",")}}`;
	return JSON.stringify(value);
}

export function contentDigest(value: unknown): string {
	return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

/** Edge truth under a context: true, false, or unknown when the context lacks the key. */
export type Truth = 0 | 1 | 2;
export const FALSE: Truth = 0;
export const UNKNOWN: Truth = 1;
export const TRUE: Truth = 2;

export function conditionTruth(
	condition: EdgeCondition | undefined,
	context: RequestContext | undefined,
): Truth {
	if (condition === undefined) return TRUE;
	if (context === undefined || !Object.hasOwn(context, condition.context)) return UNKNOWN;
	return context[condition.context] === condition.equals ? TRUE : FALSE;
}

/** Entity indexes. A world that defines one entity twice is malformed and is refused outright. */
export interface WorldIndex {
	readonly subjects: ReadonlyMap<string, WorldSubject>;
	readonly groups: ReadonlyMap<string, WorldGroup>;
	readonly resources: ReadonlyMap<string, WorldResource>;
	readonly memberLinksBySubject: ReadonlyMap<string, readonly GroupMembershipLink[]>;
	readonly parentLinksByChild: ReadonlyMap<string, readonly GroupParentLink[]>;
	/** Memberships by `resourceKey|principalKey`, in id order: the (resource, principal) index. */
	readonly membershipsByScopeHolder: ReadonlyMap<string, readonly ResourceMembership[]>;
	/** Resources by `tenant|type`, in key order: the listing index. */
	readonly resourcesByTenantType: ReadonlyMap<string, readonly WorldResource[]>;
	/** Resources by parent key, in key order: the children index. */
	readonly childrenByParent: ReadonlyMap<string, readonly WorldResource[]>;
}

export const scopeHolderKey = (scope: Ref, holder: string) => `${refKey(scope)}|${holder}`;

export function indexWorld(world: World): WorldIndex {
	return {
		subjects: indexUnique(world.subjects, "subject"),
		groups: indexUnique(world.groups, "group"),
		resources: indexUnique(world.resources, "resource"),
		memberLinksBySubject: groupBy(world.groupMemberships, (link) => refKey(link.subject)),
		parentLinksByChild: groupBy(world.groupParents, (link) => refKey(link.child)),
		membershipsByScopeHolder: groupBy(world.memberships, (link) =>
			scopeHolderKey(link.resource, refKey(link.principal)),
		),
		resourcesByTenantType: groupByKey(
			world.resources,
			(resource) => `${resource.tenant}|${resource.type}`,
		),
		childrenByParent: groupByKey(
			world.resources.filter((resource) => resource.parent !== undefined),
			(resource) => refKey(resource.parent as Ref),
		),
	};
}

function groupByKey<T extends Ref>(
	entries: readonly T[],
	key: (entry: T) => string,
): Map<string, T[]> {
	const grouped = new Map<string, T[]>();
	for (const entry of entries) grouped.set(key(entry), [...(grouped.get(key(entry)) ?? []), entry]);
	for (const list of grouped.values()) list.sort(compareRefs);
	return grouped;
}

function indexUnique<T extends Ref>(entries: readonly T[], noun: string): Map<string, T> {
	const index = new Map<string, T>();
	for (const entry of entries) {
		const key = refKey(entry);
		if (index.has(key)) throw new Error(`The world defines ${noun} ${key} twice.`);
		index.set(key, entry);
	}
	return index;
}

function groupBy<T extends { readonly id: string }>(
	entries: readonly T[],
	key: (entry: T) => string,
): Map<string, T[]> {
	const grouped = new Map<string, T[]>();
	for (const entry of entries) {
		const list = grouped.get(key(entry));
		if (list === undefined) grouped.set(key(entry), [entry]);
		else list.push(entry);
	}
	for (const list of grouped.values())
		list.sort((left, right) => compareStrings(left.id, right.id));
	return grouped;
}

/** What the bounded group read found for one subject; shared by both prototypes. */
export interface SubjectGraph {
	readonly reasons: ReadonlySet<UnavailableReason>;
	/** Every group retained, by key: at most `principals + 1`. Complete only without `reasons`. */
	readonly groups: ReadonlyMap<string, WorldGroup>;
	/** The subject's group-membership links retained (complete without `reasons`). */
	readonly memberLinks: readonly GroupMembershipLink[];
	/** Parent links retained: every outgoing link of every group, when complete. */
	readonly parentLinks: readonly GroupParentLink[];
}

/**
 * Stage 2 of a resolution: read a subject's groups (Q2, Q7, Q8, Q9, Q11, S71-3). Conditions are
 * ignored here, so integrity and bounds are judged on every link read. The read is canonical:
 * level by level from the subject, the groups of a level in key order, each node's links in id
 * order through a bounded index read. It stops at the first of: a node with more than
 * `linksPerNode` links (read_bound_exceeded; the fetched rows are not processed), a retained set
 * above `principals` groups (principal_cap, at the admitting link), a frontier more than
 * `lineageDepth` links from every direct group (lineage_depth_exceeded), or a cross-tenant end
 * (cross_tenant_link, which nothing outranks). A dangling end is recorded and the read goes on.
 * On a complete read the cycle check runs and the longest chain is compared with the limit.
 * Work: at most `principals + 1` nodes (the subject and up to `principals` groups) are expanded,
 * each fetching at most `linksPerNode + 1` rows, and at most `principals + 1` groups are retained.
 */
export function readSubjectGraph(
	index: WorldIndex,
	subject: WorldSubject,
	bounds: Bounds,
	meter: ReadMeter = createMeter(),
): SubjectGraph {
	const reasons = new Set<UnavailableReason>();
	const groups = new Map<string, WorldGroup>();
	const memberLinks: GroupMembershipLink[] = [];
	const parentLinks: GroupParentLink[] = [];
	let stopped = false;
	const stop = (reason: UnavailableReason) => {
		reasons.add(reason);
		stopped = true;
	};
	const fetch = <T>(rows: readonly T[] | undefined): readonly T[] => {
		const read = readBounded(rows, bounds.linksPerNode);
		meter.linksExamined += read.rows.length;
		if (!read.over) return read.rows;
		stop("read_bound_exceeded");
		return [];
	};
	const admit = (fromTenant: string, target: Ref, next: string[]) => {
		const group = index.groups.get(refKey(target));
		if (group === undefined) return void reasons.add("dangling_link");
		if (group.tenant !== fromTenant) return stop("cross_tenant_link");
		if (groups.has(refKey(group))) return;
		groups.set(refKey(group), group);
		next.push(refKey(group));
		if (groups.size > bounds.principals) stop("principal_cap");
	};
	let frontier: string[] = [];
	for (const link of fetch(index.memberLinksBySubject.get(refKey(subject)))) {
		memberLinks.push(link);
		admit(subject.tenant, link.group, frontier);
		if (stopped) break;
	}
	let level = 0;
	let complete = false;
	while (!stopped) {
		if (frontier.length === 0) {
			complete = true;
			break;
		}
		if (level > bounds.lineageDepth) {
			stop("lineage_depth_exceeded");
			break;
		}
		const next: string[] = [];
		for (const key of frontier.sort(compareStrings)) {
			const group = groups.get(key) as WorldGroup;
			for (const link of fetch(index.parentLinksByChild.get(key))) {
				parentLinks.push(link);
				admit(group.tenant, link.parent, next);
				if (stopped) break;
			}
			if (stopped) break;
		}
		frontier = next;
		level += 1;
	}
	const internal = parentLinks.filter((link) => groups.has(refKey(link.parent)));
	if (hasCycle([...groups.keys()], internal)) reasons.add("cycle");
	else if (complete) {
		const longest = new Map<string, number>();
		const depthOf = (key: string): number => {
			const known = longest.get(key);
			if (known !== undefined) return known;
			let depth = 0;
			for (const link of internal)
				if (refKey(link.child) === key) depth = Math.max(depth, 1 + depthOf(refKey(link.parent)));
			longest.set(key, depth);
			return depth;
		};
		const direct = memberLinks.map((link) => refKey(link.group)).filter((key) => groups.has(key));
		if (Math.max(0, ...direct.map(depthOf)) > bounds.lineageDepth)
			reasons.add("lineage_depth_exceeded");
	}
	meter.groupsRetained += groups.size;
	meter.linksRetained += memberLinks.length + parentLinks.length;
	parentLinks.sort((left, right) => compareStrings(left.id, right.id));
	return { reasons, groups, memberLinks, parentLinks };
}

/**
 * Stage 4 of a resolution: the memberships the holders have on the scopes, read through the
 * (resource, principal) index, scopes in chain order and holders in key order, with one row budget
 * of `membershipRows` for the whole resolution. Work: at most `membershipRows + 1` rows fetched.
 */
export function readMemberships(
	index: WorldIndex,
	scopes: readonly Ref[],
	holders: readonly string[],
	bounds: Bounds,
	meter: ReadMeter = createMeter(),
): { readonly rows: readonly ResourceMembership[]; readonly over: boolean } {
	const rows: ResourceMembership[] = [];
	const sorted = [...holders].sort(compareStrings);
	for (const scope of scopes)
		for (const holder of sorted) {
			const remaining = bounds.membershipRows - rows.length;
			const read = readBounded(
				index.membershipsByScopeHolder.get(scopeHolderKey(scope, holder)),
				remaining,
			);
			meter.membershipsExamined += read.rows.length;
			if (read.over) return { rows: [...rows, ...read.rows.slice(0, remaining)], over: true };
			rows.push(...read.rows);
		}
	return { rows, over: false };
}

/** Kahn's algorithm; anything left unsorted lies on or behind a cycle. */
function hasCycle(nodes: readonly string[], links: readonly GroupParentLink[]): boolean {
	const incoming = new Map<string, number>(nodes.map((key) => [key, 0]));
	for (const link of links)
		incoming.set(refKey(link.parent), (incoming.get(refKey(link.parent)) as number) + 1);
	const ready = nodes.filter((key) => incoming.get(key) === 0);
	let sorted = 0;
	while (ready.length > 0) {
		const key = ready.pop() as string;
		sorted += 1;
		for (const link of links) {
			if (refKey(link.child) !== key) continue;
			const remaining = (incoming.get(refKey(link.parent)) as number) - 1;
			incoming.set(refKey(link.parent), remaining);
			if (remaining === 0) ready.push(refKey(link.parent));
		}
	}
	return sorted !== nodes.length;
}

export interface ChainWalk {
	/** The resource, then its parent, and so on: complete only when `reasons` is empty. */
	readonly chain: readonly WorldResource[];
	readonly reasons: ReadonlySet<UnavailableReason>;
}

/**
 * Stage 3 of a resolution: walk a resource's parent links to the root. The walk stops at a
 * missing or foreign parent, at a repeated resource, or one step past the ancestry bound, so it
 * examines at most `ancestryBound + 2` resources on any world; the problem that stopped it is
 * reported.
 */
export function walkChain(
	index: WorldIndex,
	start: WorldResource,
	tenant: string,
	ancestryBound: number,
	meter: ReadMeter = createMeter(),
): ChainWalk {
	const reasons = new Set<UnavailableReason>();
	if (start.tenant !== tenant) reasons.add("cross_tenant_link");
	const chain: WorldResource[] = [start];
	meter.resourcesExamined += 1;
	const seen = new Set<string>([refKey(start)]);
	let current = start;
	while (current.parent !== undefined) {
		const parent = index.resources.get(refKey(current.parent));
		meter.resourcesExamined += 1;
		if (parent === undefined) {
			reasons.add("dangling_link");
			break;
		}
		if (parent.tenant !== current.tenant) {
			reasons.add("cross_tenant_link");
			break;
		}
		if (seen.has(refKey(parent))) {
			reasons.add("cycle");
			break;
		}
		if (chain.length > ancestryBound) {
			reasons.add("ancestry_cap");
			break;
		}
		seen.add(refKey(parent));
		chain.push(parent);
		current = parent;
	}
	return { chain, reasons };
}

/** The world after moving one resource under `newParent`: only that parent link and its version change. */
export function movedWorld(world: World, resource: Ref, newParent: Ref): World {
	return {
		...world,
		resources: world.resources.map((entry) =>
			refKey(entry) === refKey(resource)
				? {
						...entry,
						parent: {
							type: newParent.type,
							id: newParent.id,
							version: (entry.parent?.version ?? 0) + 1,
						},
					}
				: entry,
		),
	};
}

export interface LinkVersion {
	readonly id: string;
	readonly version: number;
}

export interface ResourceWitness {
	readonly type: string;
	readonly id: string;
	readonly tenant: string;
	readonly incarnation: string;
	readonly sharingRevision: number;
	readonly parentVersion?: number;
	/** Every membership a holder has on this resource, present when it is an examined scope. */
	readonly memberships?: readonly LinkVersion[];
}

/**
 * The complete dependency witness of one resolution (Q10, S71-1). It records every examined set
 * whole, including empty sets, so adding a link anywhere the resolution looked changes it:
 * the subject's complete group-membership set, every read group's incarnation and complete
 * parent-link set, and every chain resource with its incarnation, parent link, sharing revision
 * and (for examined scopes) complete membership set, which includes every deny row. It also
 * records the policy by content, the request context by content, and the configuration.
 */
export interface Dependencies {
	readonly policyRevision: string;
	readonly policyDigest: string;
	readonly contextDigest: string;
	readonly inheritingTypes: readonly string[];
	readonly bounds: Bounds;
	readonly subject: {
		readonly type: string;
		readonly id: string;
		readonly tenant: string;
		readonly groupMemberships: readonly LinkVersion[];
	};
	readonly groups: readonly {
		readonly type: string;
		readonly id: string;
		readonly tenant: string;
		readonly incarnation: string;
		readonly parentLinks: readonly LinkVersion[];
	}[];
	/** The target first, then every ancestor from the immediate parent to the root. */
	readonly resources: readonly ResourceWitness[];
}

/**
 * The subtree stage of a move preflight: the moved resource and every resource below it, read
 * breadth first through the children index in key order, with a budget of `preflightResources`
 * resources in all (the moved resource included). Like the group stage, it stops at its first
 * finding: a fetch with more rows than the remaining budget (read_bound_exceeded; the fetched rows
 * are not processed), or a resource of another tenant than the request's, the moved one or a
 * child (cross_tenant_link, which nothing outranks). A foreign child is never skipped. Work: at most
 * `preflightResources + 1` resources fetched.
 */
export function readSubtree(
	index: WorldIndex,
	root: WorldResource,
	tenant: string,
	bounds: Bounds,
	meter: ReadMeter = createMeter(),
):
	| { readonly resources: readonly Ref[]; readonly reason?: undefined }
	| { readonly reason: "read_bound_exceeded" | "cross_tenant_link" } {
	if (root.tenant !== tenant) return { reason: "cross_tenant_link" };
	const resources: WorldResource[] = [root];
	const seen = new Set([refKey(root)]);
	for (let position = 0; position < resources.length; position++) {
		const remaining = bounds.preflightResources - resources.length;
		const read = readBounded(
			index.childrenByParent.get(refKey(resources[position] as WorldResource)),
			remaining,
		);
		meter.resourcesExamined += read.rows.length;
		if (read.over) return { reason: "read_bound_exceeded" };
		for (const child of read.rows) {
			if (child.tenant !== tenant) return { reason: "cross_tenant_link" };
			if (seen.has(refKey(child))) continue;
			seen.add(refKey(child));
			resources.push(child);
		}
	}
	return {
		resources: resources
			.map((resource) => ({ type: resource.type, id: resource.id }))
			.sort(compareRefs),
	};
}

export const linkVersion = (link: LinkVersion): LinkVersion => ({
	id: link.id,
	version: link.version,
});
