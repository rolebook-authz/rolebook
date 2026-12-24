import type { ResourceRef } from "@rolebook/core";
import {
	ConsistencyUnavailableError,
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
	type GroupGraphProfile,
	type GroupRegistryReader,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	lockPostgresGroupGraph,
	postgresGroupGraphPresent,
	postgresGroupGraphProfile,
	postgresGroupGraphStore,
} from "./group-graph-sql.js";
import type { PostgresBootstrapIntegrity } from "./hierarchy-bootstrap.js";
import { sqlStateOf } from "./migrate.js";
import type { ParameterizedSqlExecutor } from "./sql.js";
import type { PostgresAdapterContext } from "./statements.js";

/**
 * Built-in nested-team fence. The adapter, not an application callback, recomputes lineage in the
 * current transaction and byte-compares it. A late `revalidateAuthorizationFacts` callback must
 * not be what acquires Gg.
 */

export interface PostgresGroupDirectory {
	/**
	 * Lock the team-membership rows against every concurrent insert, update and delete until the
	 * transaction ends, normally `LOCK TABLE ... IN SHARE MODE`. The adapter calls it as the first
	 * statement of each SERIALIZABLE transaction that can write, so a team change the lock waited for
	 * is in the snapshot the actor is authorized from. It must not run a query: a `SELECT` before or
	 * in it takes the snapshot, and the adapter then refuses the transaction. Without this method, a
	 * team change that commits after the snapshot and before `readDirectTeams` locks is not seen.
	 */
	lockMembership?(input: { readonly executor: ParameterizedSqlExecutor }): Promise<void>;
	readDirectTeams(input: {
		readonly executor: ParameterizedSqlExecutor;
		readonly tenantId: string;
		readonly subject: ResourceRef;
		/** `share` is the rank-E membership fence. `none` is the read-only snapshot. */
		readonly lock?: "share" | "none";
	}): Promise<readonly ResourceRef[]>;
	readEndpoint(input: {
		readonly executor: ParameterizedSqlExecutor;
		readonly tenantId: string;
		readonly group: ResourceRef;
		readonly lock?: "share" | "none";
	}): Promise<
		{ readonly present: false } | { readonly present: true; readonly incarnation: string | null }
	>;
}

export interface PostgresGroupGraphOption {
	readonly teamType: string;
	readonly identityStability: "registry_incarnation" | "ids_never_reused";
	readonly directory: PostgresGroupDirectory;
	/** When set, a failed outer read confirms structural corruption without the detecting actor. */
	readonly integrity?: PostgresBootstrapIntegrity;
}

const WARNED_DIRECTORIES = new WeakSet<PostgresGroupDirectory>();

/** Say once per directory that it cannot lock membership; it keeps working as it did without. */
function warnMissingMembershipLock(directory: PostgresGroupDirectory): void {
	if (WARNED_DIRECTORIES.has(directory)) return;
	WARNED_DIRECTORIES.add(directory);
	try {
		console.warn(
			"PostgreSQL sharing adapter: groupGraph.directory has no lockMembership(), so a team change that commits after a write's first read is not seen by that write. Upgrade @rolebook/teams, or add lockMembership() to a custom directory.",
		);
	} catch {
		// A diagnostic must not fail the write.
	}
}

/**
 * The team-membership locks, before the transaction's first snapshot. Every transaction that later
 * authorizes an actor through team lineage must call this first. `governanceDirectTable` is the
 * quoted table governance reads direct teams from; the sharing directory may read another one, or
 * be absent. The order is fixed: the sharing directory's table, then the governance direct table.
 * An application transaction that changes both must take them in that order too.
 *
 * PostgreSQL takes a SERIALIZABLE snapshot at the first query and `LOCK TABLE` after it waits
 * without refreshing it. `SET TRANSACTION` fails (25001) once a query has run, so an executor that
 * read something after `BEGIN` is refused instead of deciding from a stale membership.
 */
export async function lockPostgresGraphMembership(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	governanceDirectTable?: string,
): Promise<void> {
	const directory = context.options.groupGraph?.directory;
	if (directory?.lockMembership) await directory.lockMembership({ executor: tx });
	else if (directory) warnMissingMembershipLock(directory);
	if (governanceDirectTable !== undefined)
		await tx.query(`LOCK TABLE ${governanceDirectTable} IN SHARE MODE`);
	else if (!directory?.lockMembership) return;
	try {
		await tx.query("SET TRANSACTION NOT DEFERRABLE");
	} catch (error) {
		if (sqlStateOf(error) !== "25001") throw error;
		throw new ConsistencyUnavailableError("unsupported_isolation");
	}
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
	context: PostgresAdapterContext,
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

export type PostgresGraphAdmission =
	| { readonly kind: "flat" }
	| {
			readonly kind: "nested";
			readonly profile: GroupGraphProfile;
			readonly row: GroupGraphAdmissionRow | null;
			readonly option: PostgresGroupGraphOption;
	  };

async function admission(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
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
		if (await postgresGroupGraphPresent(tx, tables, tenantId))
			throw new HierarchyUnavailableError("profile_mismatch");
		return { kind: "flat" as const };
	}
	const profile: GroupGraphProfile | null = postgresGroupGraphProfile(
		tables,
		tenantId,
		option.teamType,
		option.identityStability,
	);
	if (!profile) throw new HierarchyUnavailableError("profile_unbound");
	const row =
		lock === "share"
			? await lockPostgresGroupGraph(tx, tables, profile, "share")
			: await postgresGroupGraphStore(tx, tables, profile).readAdmission();
	if (row?.state === "quarantined") throw new HierarchyUnavailableError("graph_quarantined");
	return { kind: "nested" as const, profile, row, option };
}

/**
 * Gg share and graph state only. No registry or membership read: those are rank E, after R.
 */
export async function admitPostgresGroupGraph(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<PostgresGraphAdmission> {
	return admission(context, tx, tenantId, "share");
}

/**
 * Current Gg state in this snapshot. No row lock: a read-only receipt or preliminary lookup uses
 * this before the journal, and a caller-owned lifecycle refusal uses it so Gg is not locked after R.
 */
export async function observePostgresGroupGraph(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<PostgresGraphAdmission> {
	const gate = await admission(context, tx, tenantId, "none");
	if (gate.kind === "nested") noteGraphAdapterRead();
	return gate;
}

/**
 * A decoder throw is the same structural fault as a returned corrupt walk. Tag the original error
 * with the directory's direct starts so the fresh confirmer rechecks those roots.
 */
async function resolvePostgresLineage(
	context: PostgresAdapterContext,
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
 * Complete membership and registry checks under a Gg share already held in this transaction.
 * Directory locks are `share` (FOR SHARE, and the membership table lock). Parent-set witnesses
 * are plain reads through the store. A different valid snapshot is `conflict`.
 */
export async function comparePostgresGroupLineage(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	gate: Extract<PostgresGraphAdmission, { kind: "nested" }>,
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
	const store = postgresGroupGraphStore(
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
		const resolution = await resolvePostgresLineage(context, input.tenantId, direct, () =>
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
 * Rank E, after the caller's eligible-subject fence: share-lock each subject's direct membership,
 * then the registry endpoints the closure visits. Membership and eligibility stay rank E; G and T
 * remain the policy catalog and tenant ranks. This fence does not take a table lock itself.
 * A directory whose direct read is DISTINCT cannot use `FOR SHARE` on that statement. The supplied
 * Teams directory locks the membership table instead, and `FOR SHARE` on the team endpoint row.
 * That table lock must already be held from before this transaction's snapshot
 * (`lockPostgresGraphMembership`): taken only here, it would wait for a concurrent change and then
 * read the membership from before it. Absence is that directory's own empty read under the fence.
 */
export async function lockPostgresGraphSubjects(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	gate: Extract<PostgresGraphAdmission, { kind: "nested" }>,
	input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly subjects: readonly ResourceRef[];
	},
): Promise<void> {
	const { profile, row, option } = gate;
	const subjects = subjectsOf(context, input.actor, input.subjects, option.teamType);
	const graph = row ? "active" : "absent";
	const store = postgresGroupGraphStore(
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
		const resolution = await resolvePostgresLineage(context, input.tenantId, direct, () =>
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

/**
 * Admit Gg, then compare. Callers that already hold Gg should compare after the resource lock
 * instead of using this combined entry.
 */
export async function fencePostgresGroupLineage(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	input: {
		readonly tenantId: string;
		readonly actor: ResourceRef;
		readonly subjects: readonly ResourceRef[];
		readonly facts: readonly TransactionalAuthorizationFact[];
	},
): Promise<"ok" | "conflict"> {
	const gate = await admitPostgresGroupGraph(context, tx, input.tenantId);
	if (gate.kind === "flat") return "ok";
	return comparePostgresGroupLineage(context, tx, gate, input);
}

/** Read-only snapshot expansion. No Gg row lock. Replaces only the configured team groups. */
export async function expandPostgresLineagePrincipals(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	principals: readonly ResourceRef[],
	inspect?: MembershipReadTarget,
): Promise<readonly ResourceRef[]> {
	return (await expandPostgresLineageRead(context, tx, tenantId, principals, inspect)).principals;
}

/**
 * `principals` is the row selection; `decision` is the actor's qualification and carries only the
 * directory lineage. `inspect` is what the caller's membership read covers besides the actor's own
 * selection (ROLEBOOK-111): a member joins the row selection alone (see `mergeExpandedPrincipals`),
 * and `"all"` is an unprojected read. The decision attests it as `inspected`, so Sharing can tell a
 * read that selected the changed member from one whose read mark was lost.
 */
export async function expandPostgresLineageRead(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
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
	const store = postgresGroupGraphStore(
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
	const resolution = await resolvePostgresLineage(context, tenantId, direct, () =>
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
export async function qualifyPostgresGraphPrincipal(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	principal: TenantPrincipal,
): Promise<TenantPrincipal> {
	if (principal.eligible !== true || principal.group === true || !context.options.groupGraph)
		return principal;
	const expanded = await expandPostgresLineageRead(context, tx, tenantId, [
		principal.subject,
		...(principal.groups ?? []),
	]);
	return expanded.decision ? applyGraphSnapshotPrincipal(principal, expanded.decision) : principal;
}

/** Copy a resolver envelope so its principal carries this snapshot's team lineage. */
export async function qualifyPostgresResolvedPrincipal(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resolution: unknown,
): Promise<unknown> {
	if (!resolution || typeof resolution !== "object" || !context.options.groupGraph)
		return resolution;
	const record = resolution as { principal?: TenantPrincipal };
	if (!record.principal || record.principal.eligible !== true) return resolution;
	const principal = await qualifyPostgresGraphPrincipal(context, tx, tenantId, record.principal);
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
	context: PostgresAdapterContext,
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

/** After the detecting transaction has settled. A failed confirmation makes no quarantine claim. */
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
export async function postgresGraphHeld(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<boolean> {
	const gate = await admission(context, tx, tenantId, "share");
	return gate.kind === "nested" && gate.row !== null;
}

/** Legacy initialize/delete/move refuse once a graph is admitted. */
export async function refusePostgresGraphLifecycle(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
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
