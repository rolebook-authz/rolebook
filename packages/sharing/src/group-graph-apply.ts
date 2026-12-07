import type { ResourceRef } from "@rolebook/core";
import { GROUP_MEMBER_FACT_TYPE, GROUP_LINEAGE_FACT_TYPE } from "./group-graph-facts.js";
import {
	checkGroupGraphRelease,
	type GroupGraphRepairCursor,
	type GroupGraphRepairCursorOrder,
	type GroupGraphRepairProgress,
	groupGraphRepairReceipt,
	planGroupGraphRepairBatch,
	startGroupGraphRepair,
} from "./group-graph-repair.js";
import { resolveGroupLineage, type GroupLineageResolution } from "./group-graph-resolver.js";
import {
	captureGroupGraphProfile,
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	type GroupGraphPlannerReader,
	type GroupGraphProfile,
	type GroupRegistryReader,
	groupGraphKey,
	planGroupGraphCommand,
	walkGroupGraphClosure,
} from "./group-graph-structure.js";
import { HierarchyUnavailableError, isStructuralGraphFault } from "./hierarchy-structure.js";

/**
 * Applies the existing link, unlink, repair and release plans to a store.
 * It does not acquire locks or authorize: the SQL command runner holds B/A/Gg and calls
 * `decideGroupGraphAction` first. A session whose `held` flags do not name that work is refused.
 * Idempotent no-ops allocate nothing. Corruption is returned with `rollback` so the caller
 * throws and does not commit quarantine in the detecting transaction.
 */

const MAX_INT64 = 9223372036854775807n;

/**
 * Immutable control admission captured at graph activation from the bound bootstrap row and the
 * qualified policy identity. Later commands compare it; nothing here is taken from command input.
 */
export interface GroupGraphControlBinding {
	readonly bootstrapType: string;
	readonly bootstrapId: string;
	readonly bootstrapIncarnation: string;
	readonly policyStoreId: string;
	readonly controlBindingId: string;
	readonly normalBindingId: string;
	/**
	 * Canonical identity of the control domain admitted with this graph: action map, provider
	 * declarations, binding ids, profile and the first-party projection. Not a caller digest.
	 */
	readonly configurationId: string;
}

export interface GroupGraphAdmissionRow {
	readonly tenantId: string;
	readonly profileId: string;
	readonly teamType: string;
	readonly state: "active" | "quarantined";
	readonly lifecycleGeneration: string;
	readonly lockToken: string;
	readonly structuralAllocator: string;
	readonly bootstrapDescriptor: string;
	readonly identityStability: GroupGraphProfile["identityStability"];
	readonly control: GroupGraphControlBinding;
}

export interface GroupGraphStore extends GroupGraphPlannerReader {
	readAdmission(): Promise<GroupGraphAdmissionRow | null>;
	insertAdmission(row: GroupGraphAdmissionRow): Promise<void>;
	advanceLockToken(): Promise<string>;
	advanceLifecycle(): Promise<string>;
	setState(state: "active" | "quarantined"): Promise<void>;
	allocateRevisions(count: number): Promise<readonly string[]>;
	insertNode(row: GroupGraphNodeRow): Promise<void>;
	updateNode(
		group: ResourceRef,
		patch: {
			readonly down?: number;
			readonly parentSetRevision?: string;
			readonly registryIncarnation?: string | null;
		},
	): Promise<void>;
	insertEdge(row: GroupGraphEdgeRow): Promise<void>;
	deleteEdge(child: ResourceRef, parent: ResourceRef): Promise<boolean>;
	updateEdgeChildDown(child: ResourceRef, parent: ResourceRef, childDown: number): Promise<void>;
	readRepair(): Promise<GroupGraphRepairProgress | null>;
	writeRepair(progress: GroupGraphRepairProgress): Promise<void>;
	deleteRepair(): Promise<void>;
	readNodePage(
		cursor: GroupGraphRepairCursor | null,
		limit: number,
	): Promise<readonly GroupGraphNodeRow[]>;
	readEdgePage(
		cursor: GroupGraphRepairCursor | null,
		limit: number,
	): Promise<readonly GroupGraphEdgeRow[]>;
}

export interface GroupGraphHeldWork {
	readonly barrier: "shared" | "exclusive";
	readonly graph: "exclusive";
	readonly authorizedAction:
		| "activate"
		| "link"
		| "unlink"
		| "repairUnlink"
		| "heightRepair"
		| "release"
		| "confirm";
}

export interface GroupGraphApplySession {
	readonly store: GroupGraphStore;
	readonly profile: GroupGraphProfile;
	readonly held: GroupGraphHeldWork;
	readonly registry?: GroupRegistryReader;
	readonly cursorOrder?: GroupGraphRepairCursorOrder;
}

export type GroupGraphApplyResult =
	| {
			readonly status: "applied";
			readonly effect: "change" | "noop" | "activated" | "released" | "quarantined" | "unchanged";
	  }
	| { readonly status: "refused"; readonly refusal: string }
	| {
			readonly status: "unavailable";
			readonly reason: "graph_corrupt" | "lineage_invalid" | "profile_unbound" | "budget";
			readonly rollback: true;
	  };

function held(
	session: GroupGraphApplySession,
	action: GroupGraphHeldWork["authorizedAction"],
	barrier: GroupGraphHeldWork["barrier"],
): boolean {
	return (
		captureGroupGraphProfile(session.profile) !== null &&
		session.held?.graph === "exclusive" &&
		session.held.barrier === barrier &&
		session.held.authorizedAction === action
	);
}

function profileOf(row: GroupGraphAdmissionRow): GroupGraphProfile | null {
	return captureGroupGraphProfile({
		tenantId: row.tenantId,
		profileId: row.profileId,
		groupType: row.teamType,
		identityStability: row.identityStability,
	});
}

async function requireActive(session: GroupGraphApplySession): Promise<GroupGraphAdmissionRow> {
	const row = await session.store.readAdmission();
	if (!row) throw new HierarchyUnavailableError("profile_unbound");
	const profile = profileOf(row);
	if (!profile || profile.profileId !== session.profile.profileId)
		throw new HierarchyUnavailableError("profile_mismatch");
	if (row.state === "quarantined") throw new HierarchyUnavailableError("graph_quarantined");
	if (row.state !== "active") throw new HierarchyUnavailableError("graph_corrupt");
	return row;
}

async function requireQuarantine(session: GroupGraphApplySession): Promise<GroupGraphAdmissionRow> {
	const row = await session.store.readAdmission();
	if (!row) throw new HierarchyUnavailableError("profile_unbound");
	if (row.state !== "quarantined") throw new HierarchyUnavailableError("lifecycle_mismatch");
	if (row.profileId !== session.profile.profileId)
		throw new HierarchyUnavailableError("profile_mismatch");
	return row;
}

/** Insert an active admission. Caller holds B X and has already authorized. Gg must be absent. */
export async function applyGroupGraphActivation(
	session: GroupGraphApplySession,
	input: {
		readonly bootstrapDescriptor: string;
		readonly control: GroupGraphControlBinding;
		readonly raiseProtocolFloor?: () => Promise<void>;
	},
): Promise<GroupGraphApplyResult> {
	if (!held(session, "activate", "exclusive"))
		return { status: "unavailable", reason: "profile_unbound", rollback: true };
	const existing = await session.store.readAdmission();
	if (existing) throw new HierarchyUnavailableError("profile_mismatch");
	await input.raiseProtocolFloor?.();
	await session.store.insertAdmission({
		tenantId: session.profile.tenantId,
		profileId: session.profile.profileId,
		teamType: session.profile.groupType,
		state: "active",
		lifecycleGeneration: "0",
		lockToken: "1",
		structuralAllocator: "0",
		bootstrapDescriptor: input.bootstrapDescriptor,
		identityStability: session.profile.identityStability,
		control: input.control,
	});
	return { status: "applied", effect: "activated" };
}

async function applyPlan(
	session: GroupGraphApplySession,
	command: "link" | "unlink",
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphApplyResult> {
	if (!held(session, command, "shared"))
		return { status: "unavailable", reason: "profile_unbound", rollback: true };
	await requireActive(session);
	const planned = await planGroupGraphCommand(
		{
			graphLock: "exclusive",
			lifecycleState: "active",
			authorizedAction: command,
			profile: session.profile,
			reader: session.store,
			...(session.registry ? { registry: session.registry } : {}),
		},
		{ kind: command, child, parent },
	);
	if (planned.outcome === "refused") {
		if (planned.refusal === "graph_corrupt")
			return { status: "unavailable", reason: "graph_corrupt", rollback: true };
		return { status: "refused", refusal: planned.refusal };
	}
	if (planned.outcome === "noop") return { status: "applied", effect: "noop" };
	const revisions = await session.store.allocateRevisions(planned.parentSetAdvances.length);
	if (revisions.length !== planned.parentSetAdvances.length)
		return { status: "unavailable", reason: "budget", rollback: true };
	const revisionOf = new Map<string, string>();
	planned.parentSetAdvances.forEach((group, index) => {
		revisionOf.set(groupGraphKey(group), revisions[index] as string);
	});
	const created = new Set(planned.nodeCreates.map((entry) => groupGraphKey(entry.group)));
	const restamped = new Set(planned.nodeRestamps.map((entry) => groupGraphKey(entry.group)));
	for (const entry of planned.nodeCreates) {
		await session.store.insertNode({
			tenantId: session.profile.tenantId,
			profileId: session.profile.profileId,
			groupType: entry.group.type,
			groupId: entry.group.id,
			down: 0,
			parentSetRevision: revisionOf.get(groupGraphKey(entry.group)) as string,
			registryIncarnation: entry.registryIncarnation,
		});
	}
	for (const entry of planned.nodeRestamps) {
		const revision = revisionOf.get(groupGraphKey(entry.group));
		if (!revision) return { status: "unavailable", reason: "budget", rollback: true };
		await session.store.updateNode(entry.group, {
			registryIncarnation: entry.registryIncarnation,
			parentSetRevision: revision,
		});
	}
	if (planned.edgeInsert) {
		await session.store.insertEdge({
			tenantId: session.profile.tenantId,
			profileId: session.profile.profileId,
			childType: planned.edgeInsert.child.type,
			childId: planned.edgeInsert.child.id,
			parentType: planned.edgeInsert.parent.type,
			parentId: planned.edgeInsert.parent.id,
			childDown: planned.edgeInsert.childDown,
		});
	}
	if (planned.edgeDelete)
		await session.store.deleteEdge(planned.edgeDelete.child, planned.edgeDelete.parent);
	for (const group of planned.parentSetAdvances) {
		const key = groupGraphKey(group);
		if (created.has(key) || restamped.has(key)) continue;
		const revision = revisionOf.get(key);
		if (!revision) return { status: "unavailable", reason: "budget", rollback: true };
		await session.store.updateNode(group, { parentSetRevision: revision });
	}
	for (const update of planned.nodeDownUpdates)
		await session.store.updateNode(update.group, { down: update.to });
	for (const update of planned.edgeChildDownUpdates)
		await session.store.updateEdgeChildDown(update.child, update.parent, update.to);
	return { status: "applied", effect: "change" };
}

export function applyGroupGraphLink(
	session: GroupGraphApplySession,
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphApplyResult> {
	return applyPlan(session, "link", child, parent);
}

export function applyGroupGraphUnlink(
	session: GroupGraphApplySession,
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphApplyResult> {
	return applyPlan(session, "unlink", child, parent);
}

/** Quarantine-only edge removal. Does not walk a closure or claim heights are repaired. */
export async function applyGroupGraphRepairUnlink(
	session: GroupGraphApplySession,
	child: ResourceRef,
	parent: ResourceRef,
): Promise<GroupGraphApplyResult> {
	if (!held(session, "repairUnlink", "shared"))
		return { status: "unavailable", reason: "profile_unbound", rollback: true };
	await requireQuarantine(session);
	const removed = await session.store.deleteEdge(child, parent);
	if (!removed) return { status: "applied", effect: "noop" };
	const revisions = await session.store.allocateRevisions(1);
	const revision = revisions[0];
	if (!revision) return { status: "unavailable", reason: "budget", rollback: true };
	const node = await session.store.readNode(child);
	if (node) await session.store.updateNode(child, { parentSetRevision: revision });
	await session.store.advanceLifecycle();
	await session.store.deleteRepair();
	return { status: "applied", effect: "change" };
}

/** Maximum rows processed in one group-graph height-repair batch (matches hierarchy verifier). */
const MAX_GROUP_GRAPH_REPAIR_BATCH_LIMIT = 64;

/**
 * One height-repair batch. `start` advances lifecycle once and deletes the prior progress
 * (the verification receipt) before the first reset page. Later batches resume.
 */
export async function applyGroupGraphRepairBatch(
	session: GroupGraphApplySession,
	input: { readonly start: boolean; readonly limit: number },
): Promise<GroupGraphApplyResult & { readonly progress?: GroupGraphRepairProgress }> {
	if (!held(session, "heightRepair", "shared"))
		return { status: "unavailable", reason: "profile_unbound", rollback: true };
	if (
		!Number.isInteger(input.limit) ||
		input.limit < 1 ||
		input.limit > MAX_GROUP_GRAPH_REPAIR_BATCH_LIMIT
	)
		return { status: "refused", refusal: "invalid_batch" };
	const admission = await requireQuarantine(session);
	let lifecycle = admission.lifecycleGeneration;
	let progress = await session.store.readRepair();
	if (input.start) {
		lifecycle = await session.store.advanceLifecycle();
		await session.store.deleteRepair();
		const started = startGroupGraphRepair({
			profileId: session.profile.profileId,
			lifecycleGeneration: lifecycle,
			structuralAllocator: admission.structuralAllocator,
		});
		if (!started) return { status: "unavailable", reason: "profile_unbound", rollback: true };
		progress = started;
		await session.store.writeRepair(progress);
	}
	if (!progress) return { status: "refused", refusal: "invalid_progress" };
	const phase = progress.phase;
	const nodePhase = phase === "reset_nodes" || phase === "pass_nodes" || phase === "verify_nodes";
	const page = nodePhase
		? await session.store.readNodePage(progress.cursor, input.limit + 1)
		: await session.store.readEdgePage(progress.cursor, input.limit + 1);
	const lastPage = page.length <= input.limit;
	const rows = lastPage ? page : page.slice(0, input.limit);
	const planned = await planGroupGraphRepairBatch(
		{
			graphLock: "exclusive",
			lifecycleState: "quarantined",
			authorizedAction: "height_repair",
			profile: session.profile,
			reader: session.store,
			...(session.cursorOrder ? { cursorOrder: session.cursorOrder } : {}),
		},
		progress,
		{
			profileId: session.profile.profileId,
			lifecycleGeneration: lifecycle,
			structuralAllocator: admission.structuralAllocator,
		},
		{ rows, lastPage },
	);
	if (!planned.ok) {
		// A new run already advanced lifecycle. Roll that back rather than commit a generation
		// that did not apply its first batch.
		if (input.start) throw new HierarchyUnavailableError("lineage_invalid");
		return { status: "refused", refusal: planned.refusal };
	}
	for (const update of planned.nodeUpdates)
		await session.store.updateNode(update.group, { down: update.to });
	for (const update of planned.edgeUpdates)
		await session.store.updateEdgeChildDown(update.child, update.parent, update.to);
	await session.store.writeRepair(planned.next);
	return {
		status: "applied",
		effect: planned.next.phase === "failed" ? "unchanged" : "change",
		progress: planned.next,
	};
}

/** Release from the server-owned complete progress. No scan. A caller-held receipt is not enough. */
export async function applyGroupGraphRelease(
	session: GroupGraphApplySession,
): Promise<GroupGraphApplyResult> {
	if (!held(session, "release", "shared"))
		return { status: "unavailable", reason: "profile_unbound", rollback: true };
	const admission = await requireQuarantine(session);
	const progress = await session.store.readRepair();
	const checked = checkGroupGraphRelease(
		{
			graphLock: "exclusive",
			lifecycleState: "quarantined",
			authorizedAction: "release",
			profile: session.profile,
		},
		progress,
		{
			profileId: session.profile.profileId,
			lifecycleGeneration: admission.lifecycleGeneration,
			structuralAllocator: admission.structuralAllocator,
		},
	);
	if (!checked.ok) return { status: "refused", refusal: checked.refusal };
	if (!groupGraphRepairReceipt(progress)) return { status: "refused", refusal: "not_verified" };
	await session.store.setState("active");
	return { status: "applied", effect: "released" };
}

/**
 * Repeat a bounded structural walk and, only when it is still corrupt, commit state-only
 * quarantine. Overflow is not corruption. A clean walk makes no quarantine claim.
 */
export async function applyGroupGraphConfirmation(
	session: GroupGraphApplySession,
	starts: readonly ResourceRef[],
): Promise<GroupGraphApplyResult> {
	if (!held(session, "confirm", "shared"))
		return { status: "unavailable", reason: "profile_unbound", rollback: true };
	const row = await session.store.readAdmission();
	if (!row) throw new HierarchyUnavailableError("profile_unbound");
	if (row.state === "quarantined") return { status: "applied", effect: "unchanged" };
	let walked: Awaited<ReturnType<typeof walkGroupGraphClosure>>;
	try {
		walked = await walkGroupGraphClosure(session.profile, session.store, starts);
	} catch (error) {
		// The store decoder throws before the walk can return a finding. This fresh transaction
		// re-observed that structural fault. Any other error is not quarantine evidence.
		if (!isStructuralGraphFault(error)) throw error;
		await session.store.setState("quarantined");
		await session.store.advanceLifecycle();
		await session.store.deleteRepair();
		return { status: "applied", effect: "quarantined" };
	}
	if (walked.status === "overflow") return { status: "applied", effect: "unchanged" };
	if (walked.status === "reader_violation")
		return { status: "unavailable", reason: "lineage_invalid", rollback: true };
	if (walked.status !== "corrupt") return { status: "applied", effect: "unchanged" };
	await session.store.setState("quarantined");
	await session.store.advanceLifecycle();
	await session.store.deleteRepair();
	return { status: "applied", effect: "quarantined" };
}

/** Resolve lineage for one subject through a store reader already bound to one snapshot. */
export function resolveStoredLineage(
	profile: GroupGraphProfile,
	store: GroupGraphStore,
	registry: GroupRegistryReader,
	graph: "absent" | "active" | "quarantined",
	directGroups: readonly ResourceRef[],
): Promise<GroupLineageResolution> {
	return resolveGroupLineage({ profile, graph, reader: store, registry, directGroups });
}

/** Next int64 decimal, or null at the installed ceiling. */
export function addCounter(current: string, delta: number): string | null {
	try {
		const next = BigInt(current) + BigInt(delta);
		if (next < 0n || next > MAX_INT64) return null;
		return next.toString();
	} catch {
		return null;
	}
}

export const GRAPH_LINEAGE_FACT_TYPES = Object.freeze([
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
]);
