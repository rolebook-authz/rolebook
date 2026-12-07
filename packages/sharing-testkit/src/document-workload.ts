import { managedWriteDecisionFixtures } from "./managed-write-fixtures.js";
import { protectedWriteDecisionFixtures } from "./protected-write-fixtures.js";

/** Versioned expectations, independent of the implementation under test. */
export const documentWorkload = {
	id: "sharing-local-sql-v1",
	baseline: "4524c736578a9d890321a2fecd2257814ba090e0",
	cases: [
		...protectedWriteDecisionFixtures.map((f) => ({
			id: f.id,
			allowed: f.allowed,
			kind: "raw",
			before: { title: "before", visibility: "private", version: "1" },
			after: {
				title: f.allowed ? "after" : "before",
				visibility: "private",
				version: f.allowed ? "2" : "1",
			},
		})),
		...managedWriteDecisionFixtures.map((f) => ({
			id: f.id,
			allowed: f.allowed,
			kind: "managed",
			before: { ...f.before, version: "1" },
			after: { ...f.before, ...(f.allowed ? f.patch : {}), version: f.allowed ? "2" : "1" },
		})),
	],
	listing: {
		pageSizes: [1, 2, 100],
		expectedIds: protectedWriteDecisionFixtures.filter((f) => f.allowed).map((f) => f.id),
	},
	productUnsupported: ["remote-libsql", "libsql-memory-protected-writes"],
	harnessUnmodeled: [
		"local-libsql",
		"postgres",
		"http",
		"concurrent-revocation",
		"expiry-races",
		"lost-acknowledgement",
		"outbox-delivery",
	],
} as const;

export interface DocumentObservation {
	readonly id: string;
	readonly status: string;
	readonly errorCode?: string;
	readonly row: Readonly<Record<string, unknown>>;
	readonly receipt: boolean;
	readonly callbackCalls: number;
}
export interface ListingObservation {
	readonly pageSize: number;
	readonly ids: readonly string[];
	readonly individuallyAllowed: readonly string[];
	readonly exhausted: boolean;
}
export interface HistoryObservation {
	readonly replayStatus: string;
	readonly callbackCalls: number;
	readonly conflictCode: string;
	readonly rollbackCode: string;
	readonly rollbackRow: Readonly<Record<string, unknown>>;
	readonly rollbackReceipt: boolean;
}
export interface DocumentEvidence {
	readonly observations: readonly DocumentObservation[];
	readonly listings: readonly ListingObservation[];
	readonly history: HistoryObservation;
}

const sameRow = (a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>) =>
	Object.keys(a).length === Object.keys(b).length &&
	Object.entries(b).every(([k, v]) => a[k] === v);
const sameSet = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && new Set(a).size === a.length && a.every((id) => b.includes(id));

/** Fail closed: completion and effects are requirements, not only decisions. */
export function auditDocumentWorkload(evidence: DocumentEvidence): readonly string[] {
	const failures: string[] = [];
	const known = new Set<string>(documentWorkload.cases.map((f) => f.id));
	for (const o of evidence.observations) if (!known.has(o.id)) failures.push(`UNKNOWN:${o.id}`);
	for (const f of documentWorkload.cases) {
		const matches = evidence.observations.filter((o) => o.id === f.id);
		if (matches.length !== 1) {
			failures.push(`CARDINALITY:${f.id}:${matches.length}`);
			continue;
		}
		const o = matches[0];
		if (!o) throw new Error("Missing checked observation");
		if (
			!f.allowed &&
			(o.status === "committed" || o.receipt || o.callbackCalls > 0 || !sameRow(o.row, f.before))
		)
			failures.push(`FALSE_ALLOW:${f.id}`);
		if (
			o.status !== (f.allowed ? "committed" : "denied") ||
			(!f.allowed && o.errorCode !== "PROTECTED_WRITE_DENIED")
		)
			failures.push(`OUTCOME:${f.id}`);
		if (!sameRow(o.row, f.after)) failures.push(`ROW:${f.id}`);
		if (o.receipt !== f.allowed) failures.push(`RECEIPT:${f.id}`);
		if (o.callbackCalls !== (f.kind === "raw" && f.allowed ? 1 : 0))
			failures.push(`CALLBACK:${f.id}`);
	}
	for (const size of documentWorkload.listing.pageSizes) {
		const found = evidence.listings.filter((l) => l.pageSize === size);
		if (found.length !== 1) {
			failures.push(`LIST_CARDINALITY:${size}`);
			continue;
		}
		const l = found[0];
		if (!l) throw new Error("Missing checked listing");
		if (
			!l.exhausted ||
			!sameSet(l.ids, documentWorkload.listing.expectedIds) ||
			!sameSet(l.individuallyAllowed, documentWorkload.listing.expectedIds)
		)
			failures.push(`LIST_COMPLETENESS:${size}`);
	}
	if (
		evidence.listings.some((l) => !documentWorkload.listing.pageSizes.some((s) => s === l.pageSize))
	)
		failures.push("UNKNOWN_LISTING");
	const h = evidence.history;
	if (h.replayStatus !== "replayed" || h.callbackCalls !== 1) failures.push("REPLAY");
	if (h.conflictCode !== "IDEMPOTENCY_CONFLICT") failures.push("CONFLICT");
	if (
		h.rollbackCode !== "INJECTED_CALLBACK_FAILURE" ||
		h.rollbackReceipt ||
		!sameRow(h.rollbackRow, { title: "before", visibility: "private", version: "1" })
	)
		failures.push("ROLLBACK");
	return failures;
}
