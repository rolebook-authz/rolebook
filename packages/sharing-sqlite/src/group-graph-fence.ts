import type { ResourceRef } from "@rolebook/core";
import {
	HierarchyUnavailableError,
	MAX_GROUP_PRINCIPALS,
	type TenantPrincipal,
	type TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import {
	applyGraphSnapshotPrincipal,
	factsForLineage,
	fenceSubjectLineage,
	graphEvidenceCovers,
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
	isStructuralGraphFault,
	lineageGroupPrincipals,
	noteGraphAdapterRead,
	resolveStoredLineage,
	type GraphSnapshotDecision,
	type MembershipReadTarget,
	type GroupGraphAdmissionRow,
	type GroupRegistryReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { GroupGraphProfile } from "@rolebook/sharing/internal/transaction-runtime";
import {
	lockSqliteGroupGraph,
	sqliteGroupGraphPresent,
	sqliteGroupGraphProfile,
	sqliteGroupGraphStore,
} from "./group-graph-sql.js";
import type { SqliteBootstrapIntegrity } from "./hierarchy-bootstrap.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";
import type { SqliteAdapterContext } from "./statements.js";

/**
 * Built-in nested-team fence. The adapter, not an application callback, recomputes lineage in the
 * current transaction and byte-compares it. A late `revalidateAuthorizationFacts` callback must
 * not be what acquires Gg.
 */

export interface SqliteGroupDirectory {
	readDirectTeams(input: {
		readonly executor: ParameterizedSqliteExecutor;
		readonly tenantId: string;
		readonly subject: ResourceRef;
		/** `share` on the write compare. BEGIN IMMEDIATE is the exclusion; there is no row-share syntax. */
		readonly lock?: "share" | "none";
	}): Promise<readonly ResourceRef[]>;
	readEndpoint(input: {
		readonly executor: ParameterizedSqliteExecutor;
		readonly tenantId: string;
		readonly group: ResourceRef;
		readonly lock?: "share" | "none";
	}): Promise<
		{ readonly present: false } | { readonly present: true; readonly incarnation: string | null }
	>;
}

export interface SqliteGroupGraphOption {
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly directory: SqliteGroupDirectory;
	/** When set, a failed outer read confirms structural corruption without the detecting actor. */
	readonly integrity?: SqliteBootstrapIntegrity;
}

const GRAPH_TYPES = new Set([GROUP_LINEAGE_FACT_TYPE, GROUP_MEMBER_FACT_TYPE]);

export function isGraphFact(fact: TransactionalAuthorizationFact): boolean {
	return GRAPH_TYPES.has(fact.type);
}

function same(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

function compareRefs(left: ResourceRef, right: ResourceRef): number {
	if (left.type < right.type) return -1;
	if (left.type > right.type) return 1;
	if (left.id < right.id) return -1;
	if (left.id > right.id) return 1;
	return 0;
}

/**
 * The membership-row selection: subject, resolved team lineage, row targets, and non-team
 * principals, in canonical order. `groups` is the directory closure and the only membership source
 * for `teamType`. A same-type group on `requested` is a superseded hint and is omitted, including
 * when that list is empty. Other group types stay. This is not an equality check against a second
 * membership list. A `targets` entry (the member a `changeRole`/`revokeMember` changes) selects its
 * own row on the target and nothing more: it is never lineage and never in the snapshot decision,
 * so it cannot join the actor's principals (ROLEBOOK-111).
 */
function mergeExpandedPrincipals(
	subject: ResourceRef,
	requested: readonly ResourceRef[],
	groups: readonly ResourceRef[],
	teamType: string,
	targets: readonly ResourceRef[] = [],
): readonly ResourceRef[] {
	const lineage = groups.filter((group) => !same(group, subject));
	const rowTargets = targets.filter(
		(principal) => !same(principal, subject) && !lineage.some((group) => same(group, principal)),
	);
	const extras = requested.filter(
		(principal) =>
			!same(principal, subject) &&
			principal.type !== teamType &&
			!lineage.some((group) => same(group, principal)) &&
			!rowTargets.some((kept) => same(kept, principal)),
	);
	const actorGroups: ResourceRef[] = [];
	for (const principal of [...lineage, ...extras].sort(compareRefs)) {
		if (!actorGroups.some((existing) => same(existing, principal))) actorGroups.push(principal);
	}
	// Cap only the actor's own effective principals; a separately inspected member row joins the
	// SQL row selection without consuming the actor's 64-group budget (ROLEBOOK-111).
	if (actorGroups.length > MAX_GROUP_PRINCIPALS)
		throw new HierarchyUnavailableError("principal_cap");
	const unique: ResourceRef[] = [];
	for (const principal of [...actorGroups, ...rowTargets].sort(compareRefs)) {
		if (!unique.some((existing) => same(existing, principal))) unique.push(principal);
	}
	return Object.freeze([subject, ...unique]);
}

function subjectsOf(
	context: SqliteAdapterContext,
	actor: ResourceRef,
	extra: readonly ResourceRef[],
	teamType: string | undefined,
): readonly ResourceRef[] {
	const groups = context.groupSubjectTypes;
	const seen = new Set<string>();
	const subjects: ResourceRef[] = [];
	const add = (subject: ResourceRef | undefined) => {
		if (!subject) return;
		if (groups.has(subject.type) || subject.type === teamType) return;
		const key = `${subject.type}\0${subject.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		subjects.push(subject);
	};
	add(actor);
	for (const subject of extra) add(subject);
	return subjects;
}

export type SqliteGraphAdmission =
	| { readonly kind: "flat" }
	| {
			readonly kind: "nested";
			readonly profile: GroupGraphProfile;
			readonly row: GroupGraphAdmissionRow | null;
			readonly option: SqliteGroupGraphOption;
	  };

async function admission(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	lock: "share" | "none",
) {
	const tables = context.writerBarrier;
	const option = context.options.groupGraph;
	if (!tables) {
		if (option) throw new HierarchyUnavailableError("profile_unbound");
		return { kind: "flat" as const };
	}
	if (!option) {
		if (await sqliteGroupGraphPresent(tx, tables, tenantId))
			throw new HierarchyUnavailableError("profile_mismatch");
		return { kind: "flat" as const };
	}
	const profile: GroupGraphProfile | null = sqliteGroupGraphProfile(
		tables,
		tenantId,
		option.teamType,
		option.identityStability,
	);
	if (!profile) throw new HierarchyUnavailableError("profile_unbound");
	const row = await (lock === "share"
		? lockSqliteGroupGraph(tx, tables, profile)
		: sqliteGroupGraphStore(tx, tables, profile).readAdmission());
	if (row?.state === "quarantined") throw new HierarchyUnavailableError("graph_quarantined");
	return { kind: "nested" as const, profile, row, option };
}

/** Gg state under the write lock. No membership or registry read. */
export async function admitSqliteGroupGraph(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<SqliteGraphAdmission> {
	return admission(context, tx, tenantId, "share");
}

/**
 * Current Gg state in this snapshot. No row lock: receipt and preliminary reads use this before
 * the journal, and caller-owned lifecycle refusal uses it so Gg is not locked after R.
 */
export async function observeSqliteGroupGraph(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<SqliteGraphAdmission> {
	const gate = await admission(context, tx, tenantId, "none");
	if (gate.kind === "nested") noteGraphAdapterRead();
	return gate;
}

/**
 * A decoder throw is the same structural fault as a returned corrupt walk. Tag the original error
 * with the directory's direct starts so the fresh confirmer rechecks those roots.
 */
async function resolveSqliteLineage(
	context: SqliteAdapterContext,
	tenantId: string,
	direct: readonly ResourceRef[],
	resolve: () => Promise<Awaited<ReturnType<typeof resolveStoredLineage>>>,
): Promise<Awaited<ReturnType<typeof resolveStoredLineage>>> {
	try {
		return await resolve();
	} catch (error) {
		if (isStructuralGraphFault(error)) tagGraphCorruption(context, error, tenantId, direct);
		throw error;
	}
}

/**
 * Membership and registry checks after the resource read. BEGIN IMMEDIATE already excludes other
 * writers, so an empty-set insert cannot commit during this transaction. Witness reads are plain.
 */
export async function compareSqliteGroupLineage(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	gate: Extract<SqliteGraphAdmission, { kind: "nested" }>,
	input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly subjects: readonly ResourceRef[];
		readonly facts: readonly TransactionalAuthorizationFact[];
		/** `"none"` when rank E already share-locked membership and endpoints. */
		readonly directoryLock?: "share" | "none";
	},
): Promise<"ok" | "conflict"> {
	const { profile, row, option } = gate;
	if (context.groupSubjectTypes.has(input.actor.type) || input.actor.type === option.teamType)
		throw new HierarchyUnavailableError("lineage_invalid");
	const subjects = subjectsOf(context, input.actor, input.subjects, option.teamType);
	if (!graphEvidenceCovers(input.facts, input.tenantId, subjects))
		throw new HierarchyUnavailableError("lineage_invalid");
	const token = row ? row.lifecycleGeneration : "absent";
	const graph = row ? "active" : "absent";
	const directoryLock = input.directoryLock ?? "share";
	const store = sqliteGroupGraphStore(
		tx,
		context.writerBarrier as NonNullable<typeof context.writerBarrier>,
		profile,
	);
	const registry: GroupRegistryReader = {
		readEndpoint: (group) =>
			option.directory.readEndpoint({
				executor: tx,
				tenantId: input.tenantId,
				group,
				lock: directoryLock,
			}),
	};
	for (const subject of subjects) {
		const direct = await option.directory.readDirectTeams({
			executor: tx,
			tenantId: input.tenantId,
			subject,
			lock: directoryLock,
		});
		const resolution = await resolveSqliteLineage(context, input.tenantId, direct, () =>
			resolveStoredLineage(profile, store, registry, graph, direct),
		);
		const fenced = fenceSubjectLineage({
			tenantId: input.tenantId,
			subject,
			facts: input.facts,
			profileId: profile.profileId,
			groupType: profile.groupType,
			graphToken: token,
			resolution,
		});
		if (fenced.status === "conflict") return "conflict";
		if (fenced.status === "unavailable") {
			const error = new HierarchyUnavailableError(fenced.reason);
			if (fenced.reason === "graph_corrupt")
				tagGraphCorruption(context, error, input.tenantId, direct);
			throw error;
		}
	}
	return "ok";
}

/**
 * Rank E, after the caller's eligible-subject fence: read each subject's direct membership,
 * then the registry endpoints the closure visits. SQLite's immediate transaction is the fence;
 * there is no table-level SHARE lock and these reads are not G/T. An empty directory read is
 * absence, not a missing fence.
 */
export async function lockSqliteGraphSubjects(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	gate: Extract<SqliteGraphAdmission, { kind: "nested" }>,
	input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly subjects: readonly ResourceRef[];
	},
): Promise<void> {
	const { profile, row, option } = gate;
	const subjects = subjectsOf(context, input.actor, input.subjects, option.teamType);
	const graph = row ? "active" : "absent";
	const store = sqliteGroupGraphStore(
		tx,
		context.writerBarrier as NonNullable<typeof context.writerBarrier>,
		profile,
	);
	for (const subject of subjects) {
		const direct = await option.directory.readDirectTeams({
			executor: tx,
			tenantId: input.tenantId,
			subject,
			lock: "share",
		});
		const resolution = await resolveSqliteLineage(context, input.tenantId, direct, () =>
			resolveStoredLineage(
				profile,
				store,
				{
					readEndpoint: (group) =>
						option.directory.readEndpoint({
							executor: tx,
							tenantId: input.tenantId,
							group,
							lock: "share",
						}),
				},
				graph,
				direct,
			),
		);
		if (!resolution.ok) {
			const error = new HierarchyUnavailableError(
				resolution.cause === "profile_unbound" ? "profile_unbound" : resolution.cause,
			);
			if (resolution.cause === "graph_corrupt")
				tagGraphCorruption(context, error, input.tenantId, direct);
			throw error;
		}
	}
}

export async function fenceSqliteGroupLineage(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly subjects: readonly ResourceRef[];
		readonly facts: readonly TransactionalAuthorizationFact[];
	},
): Promise<"ok" | "conflict"> {
	const gate = await admitSqliteGroupGraph(context, tx, input.tenantId);
	if (gate.kind === "flat") return "ok";
	return compareSqliteGroupLineage(context, tx, gate, input);
}

/** Read-only snapshot expansion. No Gg row lock. Replaces only the configured team groups. */
export async function expandSqliteLineagePrincipals(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	principals: readonly ResourceRef[],
	inspect?: MembershipReadTarget,
): Promise<readonly ResourceRef[]> {
	return (await expandSqliteLineageRead(context, tx, tenantId, principals, inspect)).principals;
}

/**
 * `principals` is the row selection; `decision` is the actor's qualification and carries only the
 * directory lineage. `inspect` is what the caller's membership read covers besides the actor's own
 * selection (ROLEBOOK-111): a member joins the row selection alone (see `mergeExpandedPrincipals`),
 * and `"all"` is an unprojected read. The decision attests it as `inspected`, so Sharing can tell a
 * read that selected the changed member from one whose read mark was lost.
 */
export async function expandSqliteLineageRead(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	principals: readonly ResourceRef[],
	inspect?: MembershipReadTarget,
): Promise<{
	readonly principals: readonly ResourceRef[];
	readonly decision?: GraphSnapshotDecision;
}> {
	const gate = await admission(context, tx, tenantId, "none");
	if (gate.kind === "flat") return { principals };
	noteGraphAdapterRead();
	const subject = principals[0];
	if (
		!subject ||
		context.groupSubjectTypes.has(subject.type) ||
		subject.type === gate.option.teamType
	)
		throw new HierarchyUnavailableError("lineage_invalid");
	const { profile, row, option } = gate;
	const store = sqliteGroupGraphStore(
		tx,
		context.writerBarrier as NonNullable<typeof context.writerBarrier>,
		profile,
	);
	const direct = await option.directory.readDirectTeams({
		executor: tx,
		tenantId,
		subject,
		lock: "none",
	});
	const resolution = await resolveSqliteLineage(context, tenantId, direct, () =>
		resolveStoredLineage(
			profile,
			store,
			{
				readEndpoint: (group) =>
					option.directory.readEndpoint({ executor: tx, tenantId, group, lock: "none" }),
			},
			row ? "active" : "absent",
			direct,
		),
	);
	if (!resolution.ok) {
		const error = new HierarchyUnavailableError(
			resolution.cause === "profile_unbound" ? "profile_unbound" : resolution.cause,
		);
		if (resolution.cause === "graph_corrupt") tagGraphCorruption(context, error, tenantId, direct);
		throw error;
	}
	const groups = lineageGroupPrincipals(resolution);
	const facts = factsForLineage({
		tenantId,
		subject,
		profileId: profile.profileId,
		groupType: profile.groupType,
		graphToken: row ? row.lifecycleGeneration : "absent",
		resolution,
	});
	return {
		principals: mergeExpandedPrincipals(
			subject,
			principals,
			groups,
			option.teamType,
			inspect === undefined || inspect === "all" ? [] : [inspect],
		),
		decision: Object.freeze({
			teamType: option.teamType,
			groups,
			facts,
			...(inspect === undefined
				? {}
				: {
						inspected:
							inspect === "all"
								? ("all" as const)
								: Object.freeze({ type: inspect.type, id: inspect.id }),
					}),
		}),
	};
}

/** Protocol-1 principal plus this snapshot's team lineage. Group subjects are unchanged. */
export async function qualifySqliteGraphPrincipal(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	principal: TenantPrincipal,
): Promise<TenantPrincipal> {
	if (principal.eligible !== true || principal.group === true || !context.options.groupGraph)
		return principal;
	const expanded = await expandSqliteLineageRead(context, tx, tenantId, [
		principal.subject,
		...(principal.groups ?? []),
	]);
	return expanded.decision ? applyGraphSnapshotPrincipal(principal, expanded.decision) : principal;
}

/** Copy a resolver envelope so its principal carries this snapshot's team lineage. */
export async function qualifySqliteResolvedPrincipal(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	resolution: unknown,
): Promise<unknown> {
	if (!resolution || typeof resolution !== "object" || !context.options.groupGraph)
		return resolution;
	const record = resolution as { principal?: TenantPrincipal };
	if (!record.principal || record.principal.eligible !== true) return resolution;
	const principal = await qualifySqliteGraphPrincipal(context, tx, tenantId, record.principal);
	return principal === record.principal ? resolution : { ...record, principal };
}

interface GraphCorruptionTag {
	readonly options: object;
	readonly tenantId: string;
	readonly starts: readonly ResourceRef[];
}

const graphCorruptionTags = new WeakMap<object, GraphCorruptionTag>();
const graphConfirmers = new WeakMap<
	object,
	(tenantId: string, starts: readonly ResourceRef[]) => Promise<void>
>();

function tagGraphCorruption(
	context: SqliteAdapterContext,
	error: HierarchyUnavailableError,
	tenantId: string,
	starts: readonly ResourceRef[],
): void {
	graphCorruptionTags.set(
		error,
		Object.freeze({
			options: context.options,
			tenantId,
			starts: Object.freeze(starts.map((ref) => Object.freeze({ type: ref.type, id: ref.id }))),
		}),
	);
}

/** Internal: the adapter registers the fresh-transaction confirmer for its options identity. */
export function registerGraphCorruptionConfirmation(
	options: object,
	confirm: (tenantId: string, starts: readonly ResourceRef[]) => Promise<void>,
): void {
	if (!graphConfirmers.has(options)) graphConfirmers.set(options, confirm);
}

/**
 * After the detecting transaction has settled: one fresh confirmation for the tagged error.
 * A failed confirmation makes no quarantine claim.
 */
export async function confirmAfterGraphCorruption(options: object, error: unknown): Promise<void> {
	if (typeof error !== "object" || error === null) return;
	const tag = graphCorruptionTags.get(error);
	if (tag === undefined || tag.options !== options) return;
	graphCorruptionTags.delete(error);
	const confirm = graphConfirmers.get(options);
	if (confirm === undefined) return;
	try {
		await confirm(tag.tenantId, tag.starts);
	} catch {
		// A failed confirmation makes no quarantine claim; a later read re-detects.
	}
}

/** True when this transaction already holds a live Gg row, so an enrolled read point may accept protocol 2. */
export async function sqliteGraphHeld(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
): Promise<boolean> {
	const gate = await admission(context, tx, tenantId, "share");
	return gate.kind === "nested" && gate.row !== null;
}

/** Legacy initialize/delete/move refuse once a graph is admitted. */
export async function refuseSqliteGraphLifecycle(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantIds: readonly string[],
): Promise<void> {
	for (const tenantId of tenantIds) {
		// Snapshot only. The caller may already hold R; a Gg lock here would be after R.
		const gate = await admission(context, tx, tenantId, "none");
		if (gate.kind === "nested" && gate.row)
			throw new HierarchyUnavailableError(
				gate.row.state === "quarantined" ? "graph_quarantined" : "lineage_invalid",
			);
	}
}
