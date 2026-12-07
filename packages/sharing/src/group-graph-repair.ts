import type { ResourceRef } from "@rolebook/core";
import { validOpaqueId } from "./commands.js";
import {
	type Awaitable,
	type CapturedRow,
	captureEdgeRow,
	captureGroupGraphProfile,
	captureNodeRow,
	edgeChild,
	edgeParent,
	GROUP_GRAPH_HEIGHT_ROUNDS,
	GROUP_GRAPH_MAX_DEPTH,
	GROUP_GRAPH_STRUCTURAL_KINDS,
	type GroupGraphEdgeRow,
	type GroupGraphNodeRow,
	type GroupGraphProfile,
	type GroupGraphReaderViolation,
	type GroupGraphStructuralFinding,
	isNonNegativeCounter,
} from "./group-graph-structure.js";

/**
 * Pure planning for bounded height-cache repair of a quarantined group graph (nested teams D,
 * contract v4, section 8). Internal only.
 *
 * Repair never walks a closure and never reads the application registry. It reads only primary-
 * key node and edge pages that the caller supplies, one highest-child index read per node, and
 * one child (or parent) node read per edge. Its phases are:
 *
 * 1. `reset_nodes`, `reset_edges`: set every `down` and `child_down` to 0. Reset ignores the cache
 *    value it overwrites, whatever it is (negative, fractional, beyond 2^53 - 1, non-numeric), so
 *    an arbitrary cache never makes a node or edge unrepairable. Row identity and every non-cache
 *    field are still validated. No schema constraint is assumed to keep caches in range.
 * 2. Five passes of `pass_nodes` (down := 1 + highest child_down, or 0) then `pass_edges`
 *    (child_down := child.down). From zero, pass k makes every node of height below k exact and
 *    leaves every other node at k, so heights 0..4 are exact after pass 5. A node inferred above 4
 *    is a structural finding; the run fails and the graph stays quarantined for repair-unlink.
 * 3. `verify_nodes`, `verify_edges`: non-mutating. Every node.down is within 0..4 and equals its
 *    index recompute; every edge.child_down equals child.down and parent.down >= child_down + 1.
 *    Those local inequalities alone prove no cycle and no path above 4 edges.
 *
 * Node sweeps read only edges and edge sweeps read only nodes, so the outcome does not depend on
 * how the caller pages rows (K is operational granularity, never a semantic cap).
 *
 * Progress is server state, but it is still validated on every use: an unknown phase, a pass
 * outside its phase's range, a malformed cursor, or an inconsistent finding refuses as
 * `invalid_progress` and can never become, or be read as, verified-complete state.
 *
 * A reader that breaks its contract refuses the batch as `reader_violation` and leaves progress
 * unchanged; only faithfully read structural problems move a run to `failed`.
 *
 * Every batch runs in its own transaction under caller-held B S, A S if present, Gg X, and fresh
 * height-repair authorization; the session assertions name those requirements, they are not
 * proved here. Storage of the server-owned progress row, lifecycle advancement when a new run
 * starts, and deletion of prior receipts are held for the SQL graph sessions.
 */

export interface GroupGraphRepairReader {
	readNode(group: ResourceRef): Awaitable<GroupGraphNodeRow | null>;
	/** One highest-`child_down` child edge of `parent`, with no exclusions, or `null`. */
	readHighestChildEdge(
		parent: ResourceRef,
		excludingChildren: readonly ResourceRef[],
	): Awaitable<GroupGraphEdgeRow | null>;
}

/**
 * Order of primary-key pages, and therefore of cursors.
 *
 * - `utf16_code_unit`: JavaScript string order. The default.
 * - `unicode_code_point`: the order of PostgreSQL `COLLATE "C"` on UTF-8 text and of SQLite
 *   `BINARY` on UTF-8 text.
 *
 * The two differ when IDs mix supplementary characters (U+10000 and above, stored as surrogate
 * pairs) with BMP characters U+E000..U+FFFF. A SQL page reader must declare the order its query
 * actually returns. If the declared order does not match the pages, the cursor check refuses the
 * batch as `invalid_batch`, so a mismatch fails closed but can stall a run. Never declare an order
 * the query does not guarantee.
 */
export type GroupGraphRepairCursorOrder = "utf16_code_unit" | "unicode_code_point";

/** Caller assertions for one repair batch or release check; see the module comment. */
export interface GroupGraphRepairSession {
	readonly graphLock: "exclusive";
	readonly lifecycleState: "quarantined";
	readonly authorizedAction: "height_repair" | "release";
	readonly profile: GroupGraphProfile;
	readonly reader: GroupGraphRepairReader;
	/** Page order the caller's primary-key reader guarantees. Defaults to `utf16_code_unit`. */
	readonly cursorOrder?: GroupGraphRepairCursorOrder;
}

export type GroupGraphRepairPhase =
	| "reset_nodes"
	| "reset_edges"
	| "pass_nodes"
	| "pass_edges"
	| "verify_nodes"
	| "verify_edges"
	| "complete"
	| "failed";

type ActivePhase = Exclude<GroupGraphRepairPhase, "complete" | "failed">;

const NODE_PHASES: ReadonlySet<string> = new Set(["reset_nodes", "pass_nodes", "verify_nodes"]);
const EDGE_PHASES: ReadonlySet<string> = new Set(["reset_edges", "pass_edges", "verify_edges"]);
const PASS_PHASES: ReadonlySet<string> = new Set(["pass_nodes", "pass_edges"]);

/** Primary-key cursor: `[type, id]` for nodes, `[childType, childId, parentType, parentId]` for edges. */
export type GroupGraphRepairCursor = readonly string[];

/** Server-owned progress. Binds lifecycle generation and the structural allocator. */
export interface GroupGraphRepairProgress {
	readonly profileId: string;
	readonly lifecycleGeneration: string;
	readonly structuralAllocator: string;
	readonly phase: GroupGraphRepairPhase;
	/** Current pass, 1..5, during `pass_nodes`/`pass_edges`; otherwise 0. */
	readonly pass: number;
	readonly cursor: GroupGraphRepairCursor | null;
	/** Non-null exactly when `phase` is `failed`. */
	readonly finding: GroupGraphStructuralFinding | null;
}

export interface GroupGraphRepairBinding {
	readonly profileId: string;
	readonly lifecycleGeneration: string;
	readonly structuralAllocator: string;
}

/** Fresh progress for a new run. The caller has already advanced lifecycle generation once. */
export function startGroupGraphRepair(
	binding: GroupGraphRepairBinding,
): GroupGraphRepairProgress | null {
	if (!validBinding(binding)) return null;
	return Object.freeze({
		profileId: binding.profileId,
		lifecycleGeneration: binding.lifecycleGeneration,
		structuralAllocator: binding.structuralAllocator,
		phase: "reset_nodes",
		pass: 0,
		cursor: null,
		finding: null,
	});
}

function validBinding(binding: GroupGraphRepairBinding | null | undefined): boolean {
	try {
		return (
			validOpaqueId(binding?.profileId) &&
			isNonNegativeCounter(binding?.lifecycleGeneration) &&
			isNonNegativeCounter(binding?.structuralAllocator)
		);
	} catch {
		return false;
	}
}

/** Whether progress (or a receipt) still binds the current profile, lifecycle, and allocator. */
export function groupGraphRepairBindingCurrent(
	bound: GroupGraphRepairBinding,
	current: GroupGraphRepairBinding,
): boolean {
	return (
		validBinding(bound) &&
		validBinding(current) &&
		bound.profileId === current.profileId &&
		bound.lifecycleGeneration === current.lifecycleGeneration &&
		bound.structuralAllocator === current.structuralAllocator
	);
}

function captureFinding(value: unknown): GroupGraphStructuralFinding | null {
	if (typeof value !== "object" || value === null) return null;
	const { kind, group, related } = value as Record<string, unknown>;
	if (!GROUP_GRAPH_STRUCTURAL_KINDS.includes(kind as never)) return null;
	const ref = (candidate: unknown): ResourceRef | null => {
		if (typeof candidate !== "object" || candidate === null) return null;
		const { type, id } = candidate as Record<string, unknown>;
		return validOpaqueId(type) && validOpaqueId(id) ? Object.freeze({ type, id }) : null;
	};
	const groupRef = ref(group);
	if (!groupRef) return null;
	if (related === undefined)
		return Object.freeze({ kind: kind as GroupGraphStructuralFinding["kind"], group: groupRef });
	const relatedRef = ref(related);
	if (!relatedRef) return null;
	return Object.freeze({
		kind: kind as GroupGraphStructuralFinding["kind"],
		group: groupRef,
		related: relatedRef,
	});
}

/**
 * A frozen, validated copy of stored progress, or `null`. Fails closed on `null`, non-objects,
 * throwing fields, an unknown phase, a pass outside 1..5 in pass phases or other than 0
 * elsewhere, a cursor that is not `null` or exactly 2 (node phases) / 4 (edge phases) valid IDs,
 * a cursor on a finished run, a finding outside `failed`, or a `failed` run without a valid finding.
 */
export function captureGroupGraphRepairProgress(value: unknown): GroupGraphRepairProgress | null {
	try {
		if (typeof value !== "object" || value === null) return null;
		const { profileId, lifecycleGeneration, structuralAllocator, phase, pass, cursor, finding } =
			value as Record<string, unknown>;
		const binding = { profileId, lifecycleGeneration, structuralAllocator };
		if (!validBinding(binding as GroupGraphRepairBinding)) return null;
		if (typeof phase !== "string") return null;
		const terminal = phase === "complete" || phase === "failed";
		if (!terminal && !NODE_PHASES.has(phase) && !EDGE_PHASES.has(phase)) return null;
		const passValid = PASS_PHASES.has(phase)
			? Number.isInteger(pass) &&
				(pass as number) >= 1 &&
				(pass as number) <= GROUP_GRAPH_HEIGHT_ROUNDS
			: pass === 0;
		if (!passValid) return null;
		let capturedCursor: GroupGraphRepairCursor | null = null;
		if (cursor !== null) {
			if (terminal || !Array.isArray(cursor)) return null;
			const length = NODE_PHASES.has(phase) ? 2 : 4;
			if (cursor.length !== length) return null;
			const parts: string[] = [];
			for (let index = 0; index < length; index += 1) {
				const part: unknown = cursor[index];
				if (!validOpaqueId(part)) return null;
				parts.push(part);
			}
			capturedCursor = Object.freeze(parts);
		}
		let capturedFinding: GroupGraphStructuralFinding | null = null;
		if (phase === "failed") {
			capturedFinding = captureFinding(finding);
			if (!capturedFinding) return null;
		} else if (finding !== null) return null;
		return Object.freeze({
			profileId: profileId as string,
			lifecycleGeneration: lifecycleGeneration as string,
			structuralAllocator: structuralAllocator as string,
			phase: phase as GroupGraphRepairPhase,
			pass: pass as number,
			cursor: capturedCursor,
			finding: capturedFinding,
		});
	} catch {
		return null;
	}
}

export interface GroupGraphNodeHeightUpdate {
	readonly group: ResourceRef;
	/** Stored value, or `null` when it was not a valid height (reset overwrites it by key). */
	readonly from: number | null;
	readonly to: number;
}

export interface GroupGraphEdgeHeightUpdate {
	readonly child: ResourceRef;
	readonly parent: ResourceRef;
	/** Stored value, or `null` when it was not a valid height (reset overwrites it by key). */
	readonly from: number | null;
	readonly to: number;
}

export type GroupGraphRepairRefusal =
	| "requirements_unmet"
	| "invalid_progress"
	| "stale_progress"
	| "progress_finished"
	| "invalid_batch"
	| "reader_violation";

export type GroupGraphRepairBatchResult =
	| {
			readonly ok: true;
			readonly nodeUpdates: readonly GroupGraphNodeHeightUpdate[];
			readonly edgeUpdates: readonly GroupGraphEdgeHeightUpdate[];
			readonly next: GroupGraphRepairProgress;
	  }
	| {
			readonly ok: false;
			readonly refusal: GroupGraphRepairRefusal;
			/** Present for `reader_violation`. Progress is unchanged and no finding is recorded. */
			readonly violation?: GroupGraphReaderViolation;
	  };

export interface GroupGraphRepairBatch {
	/** Rows strictly after the cursor in the session's page order: nodes in node phases, edges otherwise. */
	readonly rows: readonly unknown[];
	/** Whether this page reached the end of the table. */
	readonly lastPage: boolean;
}

/** Compare two strings by Unicode code point (UTF-8 byte order for well-formed text). */
function compareCodePoints(left: string, right: string): number {
	let i = 0;
	let j = 0;
	while (i < left.length && j < right.length) {
		const a = left.codePointAt(i) as number;
		const b = right.codePointAt(j) as number;
		if (a !== b) return a < b ? -1 : 1;
		i += a > 0xffff ? 2 : 1;
		j += b > 0xffff ? 2 : 1;
	}
	return i < left.length ? 1 : j < right.length ? -1 : 0;
}

function compareUtf16(left: string, right: string): number {
	return left === right ? 0 : left < right ? -1 : 1;
}

/** Lexicographic cursor comparison under the given page order. */
export function compareGroupGraphRepairCursors(
	left: GroupGraphRepairCursor,
	right: GroupGraphRepairCursor,
	order: GroupGraphRepairCursorOrder = "utf16_code_unit",
): number {
	const compare = order === "unicode_code_point" ? compareCodePoints : compareUtf16;
	const length = Math.min(left.length, right.length);
	for (let index = 0; index < length; index += 1) {
		const result = compare(left[index] as string, right[index] as string);
		if (result !== 0) return result;
	}
	return left.length - right.length;
}

function nodeCursor(row: GroupGraphNodeRow): GroupGraphRepairCursor {
	return Object.freeze([row.groupType, row.groupId]);
}

function edgeCursor(row: GroupGraphEdgeRow): GroupGraphRepairCursor {
	return Object.freeze([row.childType, row.childId, row.parentType, row.parentId]);
}

function nodeRef(row: GroupGraphNodeRow): ResourceRef {
	return Object.freeze({ type: row.groupType, id: row.groupId });
}

function advance(progress: GroupGraphRepairProgress, phase: ActivePhase): GroupGraphRepairProgress {
	const step = (next: GroupGraphRepairPhase, pass: number): GroupGraphRepairProgress =>
		Object.freeze({ ...progress, phase: next, pass, cursor: null });
	switch (phase) {
		case "reset_nodes":
			return step("reset_edges", 0);
		case "reset_edges":
			return step("pass_nodes", 1);
		case "pass_nodes":
			return step("pass_edges", progress.pass);
		case "pass_edges":
			return progress.pass < GROUP_GRAPH_HEIGHT_ROUNDS
				? step("pass_nodes", progress.pass + 1)
				: step("verify_nodes", 0);
		case "verify_nodes":
			return step("verify_edges", 0);
		case "verify_edges":
			return step("complete", 0);
	}
}

/** Internal early exits from one batch. */
class RepairStop extends Error {
	constructor(readonly result: GroupGraphRepairBatchResult) {
		super("repair stop");
	}
}

function refuse(refusal: GroupGraphRepairRefusal, violation?: GroupGraphReaderViolation): never {
	throw new RepairStop(
		Object.freeze(violation ? { ok: false, refusal, violation } : { ok: false, refusal }),
	);
}

function fail(progress: GroupGraphRepairProgress, finding: GroupGraphStructuralFinding): never {
	throw new RepairStop(
		Object.freeze({
			ok: true,
			nodeUpdates: Object.freeze([]),
			edgeUpdates: Object.freeze([]),
			next: Object.freeze({ ...progress, phase: "failed", pass: 0, cursor: null, finding }),
		}),
	);
}

/** Row from a page or lookup: violations refuse the batch, structural problems fail the run. */
function accept<T>(
	progress: GroupGraphRepairProgress,
	captured: CapturedRow<T>,
): { row: T; cacheValid: boolean } {
	if (captured.status === "violation") refuse("reader_violation", captured.violation);
	if (captured.status === "corrupt") fail(progress, captured.finding);
	return { row: captured.row, cacheValid: captured.cacheValid };
}

/**
 * Plan one repair batch against the current server-owned progress. The caller applies the
 * returned updates and stores `next` in the same transaction. A structural finding moves progress
 * to `failed` with no updates; the graph stays quarantined.
 */
export async function planGroupGraphRepairBatch(
	session: GroupGraphRepairSession,
	storedProgress: GroupGraphRepairProgress,
	current: GroupGraphRepairBinding,
	batch: GroupGraphRepairBatch,
): Promise<GroupGraphRepairBatchResult> {
	try {
		return await planBatch(session, storedProgress, current, batch);
	} catch (error) {
		if (error instanceof RepairStop) return error.result;
		throw error;
	}
}

async function planBatch(
	session: GroupGraphRepairSession,
	storedProgress: GroupGraphRepairProgress,
	current: GroupGraphRepairBinding,
	batch: GroupGraphRepairBatch,
): Promise<GroupGraphRepairBatchResult> {
	const profile = captureGroupGraphProfile(session?.profile);
	const order = session?.cursorOrder ?? "utf16_code_unit";
	if (
		!profile ||
		session.graphLock !== "exclusive" ||
		session.lifecycleState !== "quarantined" ||
		session.authorizedAction !== "height_repair" ||
		(order !== "utf16_code_unit" && order !== "unicode_code_point")
	)
		refuse("requirements_unmet");
	const progress = captureGroupGraphRepairProgress(storedProgress);
	if (!progress) refuse("invalid_progress");
	if (
		progress.profileId !== profile.profileId ||
		!groupGraphRepairBindingCurrent(progress, current)
	)
		refuse("stale_progress");
	if (progress.phase === "complete" || progress.phase === "failed") refuse("progress_finished");
	const phase: ActivePhase = progress.phase;
	let rows: readonly unknown[];
	let lastPage: unknown;
	try {
		rows = batch.rows;
		lastPage = batch.lastPage;
	} catch {
		refuse("invalid_batch");
	}
	if (!Array.isArray(rows) || typeof lastPage !== "boolean") refuse("invalid_batch");
	if (rows.length === 0 && !lastPage) refuse("invalid_batch");

	const nodeUpdates: GroupGraphNodeHeightUpdate[] = [];
	const edgeUpdates: GroupGraphEdgeHeightUpdate[] = [];
	let cursor = progress.cursor;
	const reader = session.reader;
	const advanceCursor = (key: GroupGraphRepairCursor): void => {
		if (cursor !== null && compareGroupGraphRepairCursors(cursor, key, order) >= 0)
			refuse("invalid_batch");
		cursor = key;
	};
	const readNode = async (group: ResourceRef): Promise<GroupGraphNodeRow> => {
		const raw = await reader.readNode(group);
		if (raw === null) fail(progress, Object.freeze({ kind: "missing_node", group }));
		return accept(progress, captureNodeRow(profile, group, raw)).row;
	};
	const recompute = async (group: ResourceRef): Promise<number> => {
		const raw = await reader.readHighestChildEdge(group, []);
		if (raw === null) return 0;
		return accept(progress, captureEdgeRow(profile, { parent: group }, raw)).row.childDown + 1;
	};

	for (const raw of rows) {
		if (NODE_PHASES.has(phase)) {
			const ref = rowRef(raw, ["groupType", "groupId"]);
			if (!ref) refuse("invalid_batch");
			const reset = phase === "reset_nodes";
			const { row, cacheValid } = accept(
				progress,
				captureNodeRow(profile, ref, raw, { ignoreCache: reset }),
			);
			advanceCursor(nodeCursor(row));
			const group = nodeRef(row);
			if (reset) {
				if (!cacheValid || row.down !== 0)
					nodeUpdates.push(Object.freeze({ group, from: cacheValid ? row.down : null, to: 0 }));
				continue;
			}
			const expected = await recompute(group);
			if (phase === "pass_nodes") {
				if (expected > GROUP_GRAPH_MAX_DEPTH)
					fail(progress, Object.freeze({ kind: "depth_exceeded", group }));
				if (expected !== row.down)
					nodeUpdates.push(Object.freeze({ group, from: row.down, to: expected }));
				continue;
			}
			if (row.down > GROUP_GRAPH_MAX_DEPTH || row.down !== expected)
				fail(progress, Object.freeze({ kind: "height_inconsistent", group }));
			continue;
		}
		const childRef = rowRef(raw, ["childType", "childId"]);
		if (!childRef) refuse("invalid_batch");
		const reset = phase === "reset_edges";
		const { row: edge, cacheValid } = accept(
			progress,
			captureEdgeRow(profile, { child: childRef }, raw, { ignoreCache: reset }),
		);
		advanceCursor(edgeCursor(edge));
		const child = edgeChild(edge);
		const parent = edgeParent(edge);
		if (reset) {
			if (!cacheValid || edge.childDown !== 0)
				edgeUpdates.push(
					Object.freeze({ child, parent, from: cacheValid ? edge.childDown : null, to: 0 }),
				);
			continue;
		}
		const childRow = await readNode(child);
		if (phase === "pass_edges") {
			if (childRow.down !== edge.childDown)
				edgeUpdates.push(Object.freeze({ child, parent, from: edge.childDown, to: childRow.down }));
			continue;
		}
		const parentRow = await readNode(parent);
		if (edge.childDown !== childRow.down || parentRow.down < edge.childDown + 1)
			fail(progress, Object.freeze({ kind: "height_inconsistent", group: child, related: parent }));
	}

	const next = lastPage ? advance(progress, phase) : Object.freeze({ ...progress, cursor });
	return Object.freeze({
		ok: true,
		nodeUpdates: Object.freeze(nodeUpdates),
		edgeUpdates: Object.freeze(edgeUpdates),
		next,
	});
}

function rowRef(
	value: unknown,
	[typeField, idField]: readonly [string, string],
): ResourceRef | null {
	try {
		if (typeof value !== "object" || value === null) return null;
		const record = value as Record<string, unknown>;
		const type = record[typeField];
		const id = record[idField];
		if (typeof type !== "string" || typeof id !== "string") return null;
		return Object.freeze({ type, id });
	} catch {
		return null;
	}
}

/** Completed-run receipt, available only from validated `complete` progress. */
export function groupGraphRepairReceipt(progress: unknown): GroupGraphRepairBinding | null {
	const captured = captureGroupGraphRepairProgress(progress);
	if (captured?.phase !== "complete") return null;
	return Object.freeze({
		profileId: captured.profileId,
		lifecycleGeneration: captured.lifecycleGeneration,
		structuralAllocator: captured.structuralAllocator,
	});
}

/**
 * Release precondition: the current server-owned progress row is validated, verified complete,
 * and still binds the current profile, lifecycle generation, and structural allocator. A
 * caller-held receipt is never accepted in place of server state. No scan is performed.
 */
export function checkGroupGraphRelease(
	session: Pick<
		GroupGraphRepairSession,
		"graphLock" | "lifecycleState" | "authorizedAction" | "profile"
	>,
	serverProgress: unknown,
	current: GroupGraphRepairBinding,
):
	| { readonly ok: true }
	| { readonly ok: false; readonly refusal: "requirements_unmet" | "not_verified" } {
	const profile = captureGroupGraphProfile(session?.profile);
	if (
		!profile ||
		session.graphLock !== "exclusive" ||
		session.lifecycleState !== "quarantined" ||
		session.authorizedAction !== "release"
	)
		return { ok: false, refusal: "requirements_unmet" };
	const receipt = groupGraphRepairReceipt(serverProgress);
	if (
		!receipt ||
		receipt.profileId !== profile.profileId ||
		!groupGraphRepairBindingCurrent(receipt, current)
	)
		return { ok: false, refusal: "not_verified" };
	return { ok: true };
}

/** Sort helper for callers and tests building primary-key node pages. */
export function compareGroupGraphNodeRows(
	left: GroupGraphNodeRow,
	right: GroupGraphNodeRow,
	order: GroupGraphRepairCursorOrder = "utf16_code_unit",
): number {
	return compareGroupGraphRepairCursors(nodeCursor(left), nodeCursor(right), order);
}

/** Sort helper for edge primary-key pages. */
export function compareGroupGraphEdgeRows(
	left: GroupGraphEdgeRow,
	right: GroupGraphEdgeRow,
	order: GroupGraphRepairCursorOrder = "utf16_code_unit",
): number {
	return compareGroupGraphRepairCursors(edgeCursor(left), edgeCursor(right), order);
}
