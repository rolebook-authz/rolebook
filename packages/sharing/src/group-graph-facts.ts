import { AsyncLocalStorage } from "node:async_hooks";
import type { ResourceRef } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import {
	type GroupLineageResolution,
	type GroupLineageUnavailableCause,
} from "./group-graph-resolver.js";
import { compareGroupRefs, GROUP_GRAPH_MAX_GROUPS } from "./group-graph-structure.js";
import {
	HierarchyUnavailableError,
	type HierarchyUnavailableReason,
} from "./hierarchy-structure.js";
import {
	MAX_GROUP_PRINCIPALS,
	MAX_OPAQUE_ID_LENGTH,
	type TenantPrincipal,
	type TransactionalAuthorizationFact,
} from "./types.js";

/**
 * Subject-scoped lineage facts and group-tagged member facts (nested teams D, contract v4 §6).
 *
 * Encoding is canonical JSON inside `TransactionalAuthorizationFact.values` strings, the same
 * installed fact shape as a team-set fact. It is not decision-metadata text: schemaVersion 1
 * fields are at most 1024 characters and their revision domains are closed, and schemaVersion 2
 * is the hierarchy evidence block. A 64-group lineage exceeds 1024 characters, so it stays in
 * the fact. Control-receipt columns are at most 128 characters or a `sha256:` digest; the repair
 * receipt is the three short binding fields, never this blob.
 *
 * Opaque caller digests are not accepted. The adapter recomputes the fact and byte-compares it.
 */

export const GROUP_LINEAGE_FACT_TYPE = "rolebook.teams.group-lineage.v1";
export const GROUP_MEMBER_FACT_TYPE = "rolebook.teams.group-member.v1";

/** Fact paths a control policy must not depend on. */
export const GROUP_GRAPH_FACT_PATHS: readonly string[] = Object.freeze([
	"subject.groupLineage",
	"subject.effectiveGroups",
	"context.groupLineage",
	"context.effectiveGroups",
]);

const LINEAGE_KEYS = ["profileId", "groupType", "graph", "direct", "lineage"] as const;
const MEMBER_KEYS = ["groupType", "groupId"] as const;
const DECIMAL = /^(0|[1-9][0-9]{0,18})$/;
const WITNESS = /^[1-9][0-9]{0,18}$/;
/**
 * Worst-case JSON text of one opaque id: every UTF-16 code unit escapes as six characters
 * (`\u0000` / one half of a surrogate pair), plus the two surrounding quotes.
 */
const MAX_ESCAPED_ID_JSON = MAX_OPAQUE_ID_LENGTH * 6 + 2;
/** Brackets, commas, and 64 maximally escaped ids. Longer text is refused before parse. */
const MAX_DIRECT_JSON =
	2 + GROUP_GRAPH_MAX_GROUPS * MAX_ESCAPED_ID_JSON + (GROUP_GRAPH_MAX_GROUPS - 1);
/**
 * One lineage entry is `["id","witness"]`. The id is maximally escaped and the witness is 19 digits:
 * two brackets, the id, `","`, the witness, and the closing quote.
 */
const MAX_LINEAGE_ENTRY_JSON = MAX_ESCAPED_ID_JSON + 24;
const MAX_LINEAGE_JSON =
	2 + GROUP_GRAPH_MAX_GROUPS * MAX_LINEAGE_ENTRY_JSON + (GROUP_GRAPH_MAX_GROUPS - 1);

/**
 * Structural graph causes stay on their own reasons. A configuration or profile mismatch is
 * `profile_mismatch` at the fence, not `graph_quarantined`.
 */
export function lineageUnavailableReason(
	cause: GroupLineageUnavailableCause,
): HierarchyUnavailableReason {
	switch (cause) {
		case "profile_unbound":
			return "profile_unbound";
		case "graph_quarantined":
			return "graph_quarantined";
		case "graph_corrupt":
			return "graph_corrupt";
		case "principal_cap":
			return "principal_cap";
		case "registry_unavailable":
			return "registry_unavailable";
		case "lineage_invalid":
			return "lineage_invalid";
		case "budget":
			return "budget";
	}
}

function sortIds(ids: readonly string[]): string[] {
	if (ids.length > GROUP_GRAPH_MAX_GROUPS) throw new RangeError("direct group cap");
	const sorted = [...ids].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
	for (let index = 1; index < sorted.length; index += 1) {
		if (sorted[index] === sorted[index - 1]) throw new RangeError("duplicate direct group");
	}
	return sorted;
}

/** Canonical JSON array of team ids, UTF-16 code-unit order. Duplicates and more than 64 ids throw. */
export function encodeDirectTeamIds(ids: readonly string[]): string {
	return JSON.stringify(sortIds(ids));
}

/** Canonical JSON `[groupId, witness]` entries sorted by group id. `null` is the absent witness. */
export function encodeLineageWitnesses(
	entries: readonly (readonly [string, string | null])[],
): string {
	if (entries.length > GROUP_GRAPH_MAX_GROUPS) throw new RangeError("lineage cap");
	const sorted = [...entries].sort((left, right) =>
		left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0,
	);
	for (let index = 1; index < sorted.length; index += 1) {
		if (sorted[index]?.[0] === sorted[index - 1]?.[0])
			throw new RangeError("duplicate lineage group");
	}
	return JSON.stringify(sorted);
}

function canonicalValues(values: Readonly<Record<string, string>>): string {
	const keys = Object.keys(values).sort();
	return JSON.stringify(keys.map((key) => [key, values[key]]));
}

export function sameFactSubject(
	fact: TransactionalAuthorizationFact,
	subject: ResourceRef,
): boolean {
	return fact.subject.type === subject.type && fact.subject.id === subject.id;
}

/**
 * Facts for one resolved subject. `graphToken` is `"absent"` or the lifecycle generation.
 * Groups are already sorted by the resolver; member facts follow that order.
 */
export function factsForLineage(input: {
	readonly tenantId: string;
	readonly subject: ResourceRef;
	readonly profileId: string;
	readonly groupType: string;
	readonly graphToken: string;
	readonly resolution: Extract<GroupLineageResolution, { ok: true }>;
}): readonly TransactionalAuthorizationFact[] {
	const { resolution } = input;
	const direct = encodeDirectTeamIds(resolution.direct.map((group) => group.id));
	const lineage = encodeLineageWitnesses(
		resolution.nodes.map((node) => [node.group.id, node.witness]),
	);
	const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
	const lineageFact: TransactionalAuthorizationFact = Object.freeze({
		type: GROUP_LINEAGE_FACT_TYPE,
		tenantId: input.tenantId,
		subject,
		values: Object.freeze({
			profileId: input.profileId,
			groupType: input.groupType,
			graph: input.graphToken,
			direct,
			lineage,
		}),
	});
	const members = resolution.groups.map((group) =>
		Object.freeze({
			type: GROUP_MEMBER_FACT_TYPE,
			tenantId: input.tenantId,
			subject,
			values: Object.freeze({ groupType: group.type, groupId: group.id }),
			group,
		}),
	);
	const contributors = new Map<string, readonly string[]>();
	for (const node of resolution.nodes)
		contributors.set(
			node.group.id,
			node.contributingDirect.map((group) => group.id),
		);
	contributorsByFact.set(lineageFact, contributors);
	return Object.freeze([lineageFact, ...members]);
}

const contributorsByFact = new WeakMap<
	TransactionalAuthorizationFact,
	ReadonlyMap<string, readonly string[]>
>();

/**
 * Canonical JSON of the direct groups that reach `target` on the resolution that emitted `fact`.
 * Absent when `fact` is not that lineage fact or `target` is not one of its groups.
 */
export function contributingDirectEncoding(
	fact: TransactionalAuthorizationFact,
	target: ResourceRef,
): string | undefined {
	if (fact.values.groupType !== target.type) return undefined;
	const ids = contributorsByFact.get(fact)?.get(target.id);
	return ids === undefined ? undefined : encodeDirectTeamIds(ids);
}

export interface GraphSnapshotDecision {
	readonly teamType: string;
	/** Effective team groups from this snapshot, subject excluded, canonical order. */
	readonly groups: readonly ResourceRef[];
	readonly facts: readonly TransactionalAuthorizationFact[];
	/**
	 * ROLEBOOK-111: the membership rows this snapshot read besides the actor's own selection. A
	 * `ResourceRef` is the one changed/revoked member whose own row was selected; `"all"` means every
	 * membership on the resource was read unprojected. Absent: only the actor's selection. Sharing
	 * refuses a `changeRole`/`revokeMember`/`leave` whose snapshot does not attest its member this way.
	 */
	readonly inspected?: MembershipReadTarget;
}

const snapshotDecisions = new WeakMap<object, GraphSnapshotDecision>();
/**
 * ROLEBOOK-111: an unprojected snapshot returned by a `groupGraph` adapter without actor
 * qualification (for example, a direct actorless read or a forwarding adapter that copied the
 * input and dropped Sharing's `"all"` read mark). Direct storage callers still see no invented
 * actor (`graphSnapshotDecision` stays `undefined`), while any Sharing authorization or mutation
 * path fails closed instead of falling back to stale identity team hints.
 */
const unqualifiedGraphSnapshots = new WeakSet<object>();
const graphReadScope = new AsyncLocalStorage<{ sawGraph: boolean }>();

/**
 * Run one adapter read inside a graph-observation scope. If a graph-backed adapter executes
 * during `run`, `sawGraph` is `true` even when a forwarding wrapper copies both the read input
 * and the returned snapshot (dropping WeakMap attachments).
 */
export function runWithGraphReadScope<T>(
	run: () => Promise<T>,
): Promise<{ readonly value: T; readonly sawGraph: boolean }> {
	const scope = { sawGraph: false };
	return graphReadScope.run(scope, async () => ({
		value: await run(),
		sawGraph: scope.sawGraph,
	}));
}

/** Record that a graph-backed adapter served the enclosing `runWithGraphReadScope` read. */
export function noteGraphAdapterRead(): void {
	const scope = graphReadScope.getStore();
	if (scope) scope.sawGraph = true;
}

/**
 * What a mutation read must inspect besides the actor's own rows: one member's row, or `"all"`
 * (an unprojected write read, whose actor a graph adapter still qualifies).
 */
export type MembershipReadTarget = ResourceRef | "all";

/**
 * ROLEBOOK-111: the read target Sharing marks on the exact `readAccess` input it builds.
 *
 * - A member: a `changeRole`/`revokeMember`/`leave` read. A graph adapter replaces requested team
 *   principals with the directory's lineage, so without this mark a target team the actor is not
 *   in would be dropped and the delegation ceiling would see no current membership. The mark
 *   selects that one row on the target only: it is never lineage, never a snapshot decision group,
 *   and never joins the actor.
 * - `"all"`: a write read whose projection would exceed what an adapter accepts, so it is left
 *   unprojected. A graph adapter still resolves the actor's directory lineage (from
 *   `requiredEligibleSubjects[0]`) so stale team hints never reach planning.
 *
 * The mark is a hint only: a forwarding adapter may drop it. The adapter attests what it actually
 * read on the snapshot's `GraphSnapshotDecision.inspected`, and Sharing checks that attestation.
 */
const membershipReadTargets = new WeakMap<object, MembershipReadTarget>();

export function markMembershipReadTarget(input: object, target: MembershipReadTarget): void {
	membershipReadTargets.set(
		input,
		target === "all" ? "all" : Object.freeze({ type: target.type, id: target.id }),
	);
}

export function membershipReadTarget(input: object): MembershipReadTarget | undefined {
	return membershipReadTargets.get(input);
}

/**
 * Whether a snapshot's graph decision attests that `member`'s own row was read: selected exactly,
 * or every membership read unprojected. A decision without that attestation (a forwarding adapter
 * that dropped the read mark, or an adapter that predates it) proves nothing about the member.
 */
export function graphSnapshotInspected(
	decision: GraphSnapshotDecision,
	member: ResourceRef,
): boolean {
	const inspected = decision.inspected;
	return inspected === "all" || (inspected !== undefined && sameRef(inspected, member));
}

export function attachGraphSnapshotDecision(
	snapshot: object,
	decision: GraphSnapshotDecision,
): void {
	snapshotDecisions.set(snapshot, Object.freeze(decision));
}

export function graphSnapshotDecision(snapshot: object): GraphSnapshotDecision | undefined {
	return snapshotDecisions.get(snapshot);
}

export function markUnqualifiedGraphSnapshot(snapshot: object): void {
	unqualifiedGraphSnapshots.add(snapshot);
}

export function isUnqualifiedGraphSnapshot(snapshot: object): boolean {
	return unqualifiedGraphSnapshots.has(snapshot);
}

function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

/**
 * Replace only the configured team groups with this snapshot's resolved set. The qualified
 * directory is the sole current membership authority for that team type, including when the local
 * group array is empty. The local projection stays the authority for eligibility, assignments,
 * other group types, and base facts. A same-type group or team-tagged fact on the projection is a
 * superseded hint and is replaced. This is not an equality check against a second membership list.
 * Non-team principals stay. A membership read target (see `markMembershipReadTarget`) is a row the
 * snapshot selected, not a group of the actor, so it is never added here. Lineage and member facts
 * are the snapshot's; other facts stay, except a team-tagged fact whose group is no longer effective.
 */
export function applyGraphSnapshotPrincipal(
	principal: TenantPrincipal,
	decision: GraphSnapshotDecision,
): TenantPrincipal {
	const subject = principal.subject;
	const lineage = decision.groups.filter((group) => !sameRef(group, subject));
	const extras = (principal.groups ?? []).filter(
		(group) => group.type !== decision.teamType && !lineage.some((item) => sameRef(item, group)),
	);
	const unique: ResourceRef[] = [];
	for (const group of [...lineage, ...extras].sort(compareGroupRefs)) {
		if (!unique.some((existing) => sameRef(existing, group))) unique.push(group);
	}
	if (unique.length > MAX_GROUP_PRINCIPALS) throw new HierarchyUnavailableError("principal_cap");
	const baseFacts = (principal.authorizationFacts ?? []).filter((fact) => {
		if (fact.type === GROUP_LINEAGE_FACT_TYPE || fact.type === GROUP_MEMBER_FACT_TYPE) return false;
		return !(
			fact.group !== undefined &&
			fact.group.type === decision.teamType &&
			!unique.some((group) => sameRef(group, fact.group as ResourceRef))
		);
	});
	const { groups: _previous, ...rest } = principal;
	return Object.freeze({
		...rest,
		authorizationFacts: Object.freeze([...baseFacts, ...decision.facts]),
		...(unique.length === 0 ? {} : { groups: Object.freeze(unique) }),
	});
}

/** Sorted group principals from a successful resolution (type, then id, UTF-16). */
export function lineageGroupPrincipals(
	resolution: Extract<GroupLineageResolution, { ok: true }>,
): readonly ResourceRef[] {
	return Object.freeze([...resolution.groups].sort(compareGroupRefs));
}

interface CapturedLineage {
	readonly profileId: string;
	readonly groupType: string;
	readonly graph: string;
	readonly direct: string;
	readonly lineage: string;
	readonly canonical: string;
}

function textValue(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function captureLineageValues(values: Readonly<Record<string, unknown>>): CapturedLineage | null {
	const keys = Object.keys(values);
	if (
		keys.length !== LINEAGE_KEYS.length ||
		LINEAGE_KEYS.some((key) => !Object.hasOwn(values, key))
	)
		return null;
	const profileId = textValue(values.profileId);
	const groupType = textValue(values.groupType);
	const graph = textValue(values.graph);
	const direct = textValue(values.direct);
	const lineage = textValue(values.lineage);
	if (!profileId || !groupType || !graph || direct === null || lineage === null) return null;
	if (!validOpaqueId(profileId) || !validOpaqueId(groupType)) return null;
	if (graph !== "absent" && !DECIMAL.test(graph)) return null;
	if (
		profileId.includes("\0") ||
		groupType.includes("\0") ||
		direct.includes("\0") ||
		lineage.includes("\0")
	)
		return null;
	if (!canonicalDirect(direct) || !canonicalLineage(lineage)) return null;
	return {
		profileId,
		groupType,
		graph,
		direct,
		lineage,
		canonical: canonicalValues({ profileId, groupType, graph, direct, lineage }),
	};
}

function canonicalDirect(value: string): boolean {
	if (value.length > MAX_DIRECT_JSON) return false;
	try {
		const parsed = JSON.parse(value) as unknown;
		if (!Array.isArray(parsed) || parsed.length > GROUP_GRAPH_MAX_GROUPS) return false;
		if (parsed.some((id) => !validOpaqueId(id))) return false;
		if (new Set(parsed).size !== parsed.length) return false;
		return encodeDirectTeamIds(parsed as string[]) === value;
	} catch {
		return false;
	}
}

function lineageIds(value: string): readonly string[] | null {
	if (!canonicalLineage(value)) return null;
	const parsed = JSON.parse(value) as readonly (readonly [string, string | null])[];
	return parsed.map((entry) => entry[0]);
}

function canonicalLineage(value: string): boolean {
	if (value.length > MAX_LINEAGE_JSON) return false;
	try {
		const parsed = JSON.parse(value) as unknown;
		if (!Array.isArray(parsed) || parsed.length > GROUP_GRAPH_MAX_GROUPS) return false;
		const entries: (readonly [string, string | null])[] = [];
		const seen = new Set<string>();
		for (const entry of parsed) {
			if (!Array.isArray(entry) || entry.length !== 2) return false;
			const [id, witness] = entry as readonly unknown[];
			if (!validOpaqueId(id) || seen.has(id)) return false;
			if (witness !== null && (typeof witness !== "string" || !WITNESS.test(witness))) return false;
			seen.add(id);
			entries.push([id, witness]);
		}
		return encodeLineageWitnesses(entries) === value;
	} catch {
		return false;
	}
}

function captureMember(
	fact: TransactionalAuthorizationFact,
	groupType: string,
): ResourceRef | null {
	const values = fact.values as Readonly<Record<string, unknown>>;
	const keys = Object.keys(values);
	if (keys.length !== MEMBER_KEYS.length || MEMBER_KEYS.some((key) => !Object.hasOwn(values, key)))
		return null;
	const factType = textValue(values.groupType);
	const groupId = textValue(values.groupId);
	if (factType !== groupType || !validOpaqueId(groupId)) return null;
	if (!fact.group || fact.group.type !== groupType || fact.group.id !== groupId) return null;
	return Object.freeze({ type: groupType, id: groupId });
}

/**
 * Every graph fact must name this tenant and one of the subjects the fence is recomputing.
 * A fact for another subject, another tenant, or a group principal is unavailable evidence.
 */
export function graphEvidenceCovers(
	facts: readonly TransactionalAuthorizationFact[],
	tenantId: string,
	subjects: readonly ResourceRef[],
): boolean {
	for (const fact of facts) {
		if (fact.type !== GROUP_LINEAGE_FACT_TYPE && fact.type !== GROUP_MEMBER_FACT_TYPE) continue;
		if (fact.tenantId !== tenantId) return false;
		if (!subjects.some((subject) => sameFactSubject(fact, subject))) return false;
	}
	return true;
}

export type LineageFenceResult =
	| { readonly status: "ok" }
	| { readonly status: "conflict" }
	| { readonly status: "unavailable"; readonly reason: HierarchyUnavailableReason };

/**
 * Byte-compare one subject's presented lineage and member facts with a recomputation.
 * A different valid current lineage is `conflict`. Malformed, missing, duplicate, wrong-profile,
 * or present-but-not-the-current-graph evidence is unavailable.
 */
export function fenceSubjectLineage(input: {
	readonly tenantId: string;
	readonly subject: ResourceRef;
	readonly facts: readonly TransactionalAuthorizationFact[];
	readonly profileId: string;
	readonly groupType: string;
	readonly graphToken: string;
	readonly resolution: GroupLineageResolution;
}): LineageFenceResult {
	if (!input.resolution.ok)
		return {
			status: "unavailable",
			reason: lineageUnavailableReason(input.resolution.cause),
		};
	const expected = factsForLineage({
		tenantId: input.tenantId,
		subject: input.subject,
		profileId: input.profileId,
		groupType: input.groupType,
		graphToken: input.graphToken,
		resolution: input.resolution,
	});
	const presented = input.facts.filter(
		(fact) =>
			fact.tenantId === input.tenantId &&
			sameFactSubject(fact, input.subject) &&
			(fact.type === GROUP_LINEAGE_FACT_TYPE || fact.type === GROUP_MEMBER_FACT_TYPE),
	);
	const lineageFacts = presented.filter((fact) => fact.type === GROUP_LINEAGE_FACT_TYPE);
	if (lineageFacts.length !== 1) return { status: "unavailable", reason: "lineage_invalid" };
	const lineage = lineageFacts[0] as TransactionalAuthorizationFact;
	if (lineage.group !== undefined) return { status: "unavailable", reason: "lineage_invalid" };
	const captured = captureLineageValues(lineage.values as Readonly<Record<string, unknown>>);
	if (!captured) return { status: "unavailable", reason: "lineage_invalid" };
	if (captured.profileId !== input.profileId || captured.groupType !== input.groupType)
		return { status: "unavailable", reason: "profile_mismatch" };
	if (captured.graph !== input.graphToken)
		return { status: "unavailable", reason: "lineage_invalid" };
	const encoded = lineageIds(captured.lineage);
	if (!encoded) return { status: "unavailable", reason: "lineage_invalid" };
	const members = presented.filter((fact) => fact.type === GROUP_MEMBER_FACT_TYPE);
	const memberIds: string[] = [];
	const seen = new Set<string>();
	for (const fact of members) {
		const ref = captureMember(fact, input.groupType);
		if (!ref || seen.has(ref.id)) return { status: "unavailable", reason: "lineage_invalid" };
		seen.add(ref.id);
		memberIds.push(ref.id);
	}
	// Member facts must be the lineage fact's own groups, in that canonical order. A missing,
	// extra, duplicate, or reordered fact is malformed. A different well-formed snapshot conflicts.
	if (memberIds.length !== encoded.length || memberIds.some((id, index) => id !== encoded[index]))
		return { status: "unavailable", reason: "lineage_invalid" };
	const expectedLineage = expected[0] as TransactionalAuthorizationFact;
	if (captured.canonical !== canonicalValues(expectedLineage.values)) return { status: "conflict" };
	return { status: "ok" };
}
