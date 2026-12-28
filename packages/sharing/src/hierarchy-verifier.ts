/**
 * C1 bounded resumable hierarchy verifier / height repair (packet v4 §4), backend-neutral over a
 * `HierarchyControlSession` bound to ONE checked transaction that already holds B X, A X and H X
 * (the control facade re-established the control point and the configured bootstrap action).
 *
 * One scanner, never the path-local `recomputeHeights`. Progress is
 * `{authority_epoch, lifecycle_generation, pass 1..17, cursor, changed_in_pass, h_revision, clean}`.
 * Each batch:
 *   1. reads the saved progress; an epoch/lifecycle mismatch discards it and restarts at pass 1,
 *      while an H-revision-only mismatch refuses UNCHANGED (stale CAS);
 *   2. advances H itself (after the CAS check) and stores the resulting revision;
 *   3. scans ≤ N link rows in primary-key order, each with (1) canonical row/link-revision decode,
 *      (2) parent null/type admissibility + direct parent existence, (3) a bounded parent-chain walk
 *      (missing link / cycle / depth > 16), (4) the indexed child-height aggregate and range equality
 *      with the stored subtree height. Reads per row: the scanned start row + ≤ 16 ancestors (direct
 *      parent first; a 16th ancestor that still has a parent is corrupt without another read) + one
 *      aggregate = ≤ 18 (HW-7 ≤ 19). A `verify` batch reads a shared ancestor from the store once
 *      and follows its checked parent afterwards; every row still walks and counts its full chain;
 *   4. advances cursor/pass. `repair` updates ONLY the cached subtree height; `verify` never writes a
 *      link. An unchanged finding-free completed pass is clean. A structural finding, a changed
 *      pass 17, a stale CAS or exhausted budget is unavailable (the transaction rolls back).
 */
import type {
	HierarchyAdmissionRow,
	HierarchyControlSession,
	VerifierProgressRow,
} from "./hierarchy-engine.js";
import {
	HIERARCHY_MAX_ANCESTORS,
	HIERARCHY_MAX_HEIGHT,
	type HierarchyLinkRow,
	type HierarchyRef,
	type HierarchyTypeGraph,
	HierarchyUnavailableError,
	hierarchyEdgeAllowed,
	hierarchyRootAllowed,
	recomputedSubtreeHeight,
	sameHierarchyRef,
} from "./hierarchy-structure.js";

/** Passes of the bounded verifier: max height 16 converges within 17 repair passes. */
export const VERIFIER_PASSES = 17;
/** Rows one batch scans at most. */
export const VERIFIER_MAX_BATCH = 64;
/** Start row + 16 ancestors + one child-height aggregate. */
export const VERIFIER_MAX_READS_PER_ROW = 1 + HIERARCHY_MAX_ANCESTORS + 1;

export type VerifierMode = "verify" | "repair";

export type VerifierBatchResult =
	| { readonly status: "progress"; readonly progress: VerifierProgressRow }
	| { readonly status: "clean"; readonly progress: VerifierProgressRow };

const COUNTER = /^(0|[1-9][0-9]*)$/;

/** Checked parents of the ancestors one `verify` batch has read, by canonical `[type, id]` key. */
type AncestorParents = Map<string, HierarchyRef | null>;

const corrupt = (): never => {
	throw new HierarchyUnavailableError("corrupt");
};

/** Pass check (1): the canonical row/link-revision decode. */
function canonicalRow(row: HierarchyLinkRow): boolean {
	return (
		typeof row.type === "string" &&
		row.type.length > 0 &&
		typeof row.id === "string" &&
		row.id.length > 0 &&
		Number.isSafeInteger(row.subtreeHeight) &&
		COUNTER.test(row.linkRevision) &&
		row.linkRevision !== "0" &&
		(row.parent === null ||
			(typeof row.parent.type === "string" &&
				row.parent.type.length > 0 &&
				typeof row.parent.id === "string" &&
				row.parent.id.length > 0 &&
				!sameHierarchyRef(row.parent, row)))
	);
}

/**
 * Checks (1)–(4) for ONE scanned row. Structural findings throw `corrupt`; a height-cache mismatch
 * is returned as the recomputed height (the caller repairs or refuses by mode).
 */
async function checkRow(
	session: HierarchyControlSession,
	graph: HierarchyTypeGraph,
	admission: HierarchyAdmissionRow,
	row: HierarchyLinkRow,
	mode: VerifierMode,
	parents: AncestorParents | undefined,
	onRead?: (reads: number) => void,
): Promise<number | undefined> {
	// Per-row read accounting (defensive budget): the scanned start row counts as the first read.
	let reads = 1;
	const take = (): void => {
		reads += 1;
		if (reads > VERIFIER_MAX_READS_PER_ROW) throw new HierarchyUnavailableError("budget_exhausted");
	};
	const tenantId = admission.tenantId;
	// (1) canonical decode and enrolled, declared type.
	if (
		!canonicalRow(row) ||
		!graph.declared(row.type) ||
		!admission.enrolledTypes.includes(row.type)
	)
		corrupt();
	// (2) parent null / type admissibility and direct parent existence; (3) bounded chain walk.
	if (row.parent === null) {
		if (!hierarchyRootAllowed(graph, row.type)) corrupt();
	} else {
		if (!hierarchyEdgeAllowed(graph, row.type, row.parent.type)) corrupt();
		const seen = new Set<string>([JSON.stringify([row.type, row.id])]);
		let next: HierarchyRef | null = row.parent;
		for (let depth = 1; next !== null; depth += 1) {
			if (depth > HIERARCHY_MAX_ANCESTORS) corrupt(); // a 16th ancestor still has a parent
			const key: string = JSON.stringify([next.type, next.id]);
			if (seen.has(key)) corrupt(); // cycle
			seen.add(key);
			take();
			let parent: HierarchyRef | null | undefined = parents?.get(key);
			if (parent === undefined) {
				const ancestor: HierarchyLinkRow | undefined = await session.readLink(tenantId, next);
				if (ancestor === undefined || !canonicalRow(ancestor) || !sameHierarchyRef(ancestor, next))
					return corrupt(); // missing link (direct parent first) or undecodable ancestor
				// Copied, so a session that reuses its row objects cannot change what was checked.
				parent = ancestor.parent && { type: ancestor.parent.type, id: ancestor.parent.id };
				parents?.set(key, parent);
			}
			next = parent;
		}
	}
	// (4) indexed child-height aggregate and range.
	take();
	const highest = await session.highestChildHeight(tenantId, row);
	if (highest !== undefined && (!Number.isSafeInteger(highest) || highest < 0)) corrupt();
	const height = recomputedSubtreeHeight(highest);
	onRead?.(reads);
	if (height > HIERARCHY_MAX_HEIGHT) {
		// A verify pass never tolerates it. A repair pass reads children whose caches it has not
		// repaired yet, so an over-range aggregate may only be a stale child cache: the row scans
		// before its child whenever its key sorts first. Real depth beyond 16 is structural and is
		// found by the chain walk (3) on the deepest row, whatever the caches say. Here the row is
		// held at the maximum and reported as changed, so the pass can never end clean on it.
		if (mode === "verify") corrupt();
		return HIERARCHY_MAX_HEIGHT;
	}
	if (row.subtreeHeight === height) return undefined;
	return height;
}

/**
 * One bounded verifier/repair batch (see module comment). The caller holds B X, A X, H X and has
 * re-established the control point plus the configured `quarantineRelease` (verify) or
 * `heightRepair` (repair) Core decision on this transaction; the tenant is quarantined.
 */
export async function runVerifierBatch(
	session: HierarchyControlSession,
	input: {
		readonly admission: HierarchyAdmissionRow;
		readonly graph: HierarchyTypeGraph;
		readonly mode: VerifierMode;
		readonly batchSize?: number;
		/** Test instrumentation: reads used by each scanned row. */
		readonly onRowReads?: (reads: number) => void;
	},
): Promise<VerifierBatchResult> {
	const { admission, graph, mode } = input;
	const batchSize = input.batchSize ?? VERIFIER_MAX_BATCH;
	if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > VERIFIER_MAX_BATCH)
		throw new RangeError("Verifier batch size out of range");
	if (admission.state !== "quarantined") throw new HierarchyUnavailableError("lifecycle_mismatch");
	const tenantId = admission.tenantId;
	const current = await session.readHierarchyRevision(tenantId, "exclusive");
	if (current === undefined) return corrupt();
	const stored = await session.readVerifierProgress(tenantId);
	if (stored === "malformed") return corrupt();
	let saved: VerifierProgressRow | undefined = stored;
	if (
		saved !== undefined &&
		(saved.authorityEpoch !== admission.authorityEpoch ||
			saved.lifecycleGeneration !== admission.lifecycleGeneration)
	) {
		// Epoch/lifecycle mismatch: discard and restart at pass 1.
		await session.deleteVerifierProgress(tenantId);
		saved = undefined;
	}
	// H-revision-only mismatch: refuse UNCHANGED (stale CAS).
	if (saved !== undefined && saved.hRevision !== current)
		throw new HierarchyUnavailableError("lifecycle_mismatch");
	if (saved?.clean) return { status: "clean", progress: saved };
	// The batch's own advance, after the CAS check.
	const advanced = await session.advanceHierarchyRevision(tenantId);
	let pass = saved?.pass ?? 1;
	let changed = saved?.changedInPass ?? false;
	const page = await session.scanLinks(tenantId, saved?.cursor ?? null, batchSize);
	if (page.length > batchSize) throw new HierarchyUnavailableError("budget_exhausted");
	// Links cannot change under this batch: it holds H X, and `verify` never writes one. The map is
	// local to the batch, so no other tenant, transaction or revision can see it. `repair` reads
	// every ancestor again.
	const parents: AncestorParents | undefined = mode === "verify" ? new Map() : undefined;
	for (const row of page) {
		const repaired = await checkRow(
			session,
			graph,
			admission,
			row,
			mode,
			parents,
			input.onRowReads,
		);
		if (repaired === undefined) continue;
		// A height-cache finding: repair rewrites only the cache; verify-only never mutates.
		if (mode === "verify") corrupt();
		await session.setLinkHeight(tenantId, row, repaired);
		changed = true;
	}
	const last = page.at(-1);
	let cursor: HierarchyRef | null =
		last === undefined ? null : Object.freeze({ type: last.type, id: last.id });
	let clean = false;
	if (page.length < batchSize) {
		// Pass completed.
		cursor = null;
		if (!changed) clean = true;
		else if (pass >= VERIFIER_PASSES) throw new HierarchyUnavailableError("budget_exhausted"); // changed pass 17
		else {
			pass += 1;
			changed = false;
		}
	}
	const progress: VerifierProgressRow = Object.freeze({
		tenantId,
		authorityEpoch: admission.authorityEpoch,
		lifecycleGeneration: admission.lifecycleGeneration,
		pass,
		cursor,
		changedInPass: changed,
		hRevision: advanced,
		clean,
	});
	const written = await session.writeVerifierProgress(
		progress,
		saved === undefined
			? null
			: {
					hRevision: saved.hRevision,
					authorityEpoch: saved.authorityEpoch,
					lifecycleGeneration: saved.lifecycleGeneration,
				},
	);
	if (!written) throw new HierarchyUnavailableError("lifecycle_mismatch");
	return clean ? { status: "clean", progress } : { status: "progress", progress };
}

/**
 * Release precondition: the saved progress is clean AND current — same epoch, lifecycle and the
 * H revision read now (no batch advanced H since).
 */
export async function currentCleanVerifier(
	session: HierarchyControlSession,
	admission: HierarchyAdmissionRow,
): Promise<boolean> {
	const current = await session.readHierarchyRevision(admission.tenantId, "exclusive");
	if (current === undefined) return corrupt();
	const stored = await session.readVerifierProgress(admission.tenantId);
	if (stored === "malformed") return corrupt();
	return (
		stored !== undefined &&
		stored.clean &&
		stored.authorityEpoch === admission.authorityEpoch &&
		stored.lifecycleGeneration === admission.lifecycleGeneration &&
		stored.hRevision === current
	);
}
