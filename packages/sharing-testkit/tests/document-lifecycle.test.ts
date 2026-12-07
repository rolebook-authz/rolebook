import { expect, test } from "bun:test";
import {
	auditDocumentLifecycleWorkload,
	collectDocumentLifecycleEvidence,
	type DocumentLifecycleDriver,
	type DocumentLifecycleEvidence,
} from "../src/document-lifecycle.js";
import { documentWorkload, type DocumentEvidence } from "../src/document-workload.js";
function validEvidence(): DocumentEvidence {
	return {
		observations: documentWorkload.cases.map((f) => ({
			id: f.id,
			status: f.allowed ? "committed" : "denied",
			...(f.allowed ? {} : { errorCode: "PROTECTED_WRITE_DENIED" }),
			row: { ...f.after },
			receipt: f.allowed,
			callbackCalls: f.kind === "raw" && f.allowed ? 1 : 0,
		})),
		listings: documentWorkload.listing.pageSizes.map((pageSize) => ({
			pageSize,
			ids: [...documentWorkload.listing.expectedIds],
			individuallyAllowed: [...documentWorkload.listing.expectedIds],
			exhausted: true,
		})),
		history: {
			replayStatus: "replayed",
			callbackCalls: 1,
			conflictCode: "IDEMPOTENCY_CONFLICT",
			rollbackCode: "INJECTED_CALLBACK_FAILURE",
			rollbackRow: { title: "before", visibility: "private", version: "1" },
			rollbackReceipt: false,
		},
	};
}

// An orchestration fake, never reported as SQL conformance evidence. Actual driver suites
// run the same collector against independently queried physical state.
function driver(fault = ""): DocumentLifecycleDriver {
	let deleted = false,
		recreated = false,
		stage = "pending",
		claimCalls = 0;
	const token = (generation: string) => ({
		environmentId: "lifecycle",
		eventId: "receipt",
		generation,
	});
	const receipt = { receiptId: "receipt" };
	return {
		async prepare(id) {
			return {
				resource: { type: "document", id },
				action: "delete",
				incarnationId: "original",
				idempotencyKey: id,
				expectedVersion: "1",
			};
		},
		async remove(input) {
			if (
				fault === "prerequisite" ||
				input.resource.id !== "MD-ALLOW" ||
				input.idempotencyKey === "MD-OLD-INCARNATION"
			)
				throw Object.assign(new Error("denied"), { code: "PROTECTED_WRITE_DENIED" });
			deleted = true;
			return { status: recreated ? "replayed" : "committed", receipt };
		},
		async rollback() {
			if (fault === "error-string") throw "CONSISTENCY_UNAVAILABLE";
			if (fault === "error-plain") throw new Error("CONSISTENCY_UNAVAILABLE");
			throw Object.assign(new Error("rollback"), { code: "CONSISTENCY_UNAVAILABLE" });
		},
		async lookup() {
			return receipt;
		},
		async state(input) {
			const removed = input.resource.id === "MD-ALLOW" && deleted;
			return {
				row:
					removed && !recreated
						? null
						: { title: removed ? "replacement" : "before", visibility: "private", version: "1" },
				liveRows: removed ? (recreated ? 1 : 0) : 4,
				receipts: removed ? 1 : 0,
				events: removed ? 1 : 0,
				deletionAudits: removed ? 1 : 0,
				revisionFloor: removed ? (recreated ? "8" : "7") : "0",
			};
		},
		async recreate() {
			recreated = true;
			return "replacement";
		},
		async recoveryState() {
			return { stage };
		},
		worker: {
			async claim() {
				claimCalls++;
				if (
					fault === "missing-event" ||
					(fault === "missing-recovered" && claimCalls > 2) ||
					stage === "dead" ||
					stage === "done"
				)
					return [];
				const generation = stage === "pending" ? "1" : "3";
				stage = generation === "1" ? "claimed" : "reclaimed";
				return [
					{
						eventId: "receipt",
						kind: "protected.delete.committed",
						payload: { id: 1 },
						deliveryToken: token(generation),
					},
				];
			},
			async inspectPending() {
				return [];
			},
			async quarantine(t) {
				if (stage !== "claimed" || t.generation !== "1" || fault === "missing-token")
					return undefined;
				stage = "dead";
				return token("2");
			},
			async inspectDeadLetters() {
				return stage === "dead" && fault !== "missing-letter"
					? [
							{
								eventId: "receipt",
								reason: "conformance sink rejection",
								quarantineToken: token("2"),
							},
						]
					: [];
			},
			async requeue(t) {
				if (t.generation !== "2" || stage !== "dead") return false;
				stage = "requeued";
				return true;
			},
			async acknowledge(t) {
				if (t.generation !== "3" || stage !== "reclaimed") return false;
				stage = "done";
				return true;
			},
			async retry() {
				return false;
			},
		},
	};
}
const collect = (fault = "") => collectDocumentLifecycleEvidence(driver(fault), validEvidence());
test("shared lifecycle collector admits exact effects and all nine stale no-ops", async () => {
	for (const fault of ["", "error-string", "error-plain"])
		expect(auditDocumentLifecycleWorkload(await collect(fault))).toEqual([]);
});
test.each([
	"prerequisite",
	"missing-event",
	"missing-token",
	"missing-letter",
	"missing-recovered",
])("missing prerequisite fails collection: %s", async (fault) => {
	await expect(collect(fault)).rejects.toThrow();
});
test("rejects each missing, duplicate, unknown deletion and wrong outcomes/setup/effects", async () => {
	const e = await collect();
	const first = e.deletions[0];
	if (!first) throw new Error("Missing fixture");
	for (const deletions of [
		e.deletions.slice(1),
		[...e.deletions, first],
		[...e.deletions, { ...first, id: "unknown" }],
		e.deletions.map((o) => ({
			...o,
			status: "committed",
			before: { ...o.before, liveRows: 0 },
			after: { ...o.after, events: 9 },
		})),
	])
		expect(auditDocumentLifecycleWorkload({ ...e, deletions }).length).toBeGreaterThan(0);
});
test("rejects false-return stale mutations, missing snapshots, receipt and recreation corruption", async () => {
	const e = await collect();
	const mutations: Partial<DocumentLifecycleEvidence["recovery"]>[] = [
		{ staleAccepted: {} },
		{ staleAccepted: { ...e.recovery.staleAccepted, ackOldAfterRequeue: true } },
		{ staleEffects: {} },
		{
			staleEffects: {
				...e.recovery.staleEffects,
				ackOldAfterRequeue: { before: { generation: "3" }, after: { generation: "4" } },
			},
		},
		{ receiptSame: false },
		{ replayStatus: "committed" },
		{ incarnationChanged: false },
		{ replacement: { ...e.recovery.replacement, revisionFloor: "00" } },
		{ replacement: { ...e.recovery.replacement, revisionFloor: "6" } },
		{ firstIds: [] },
		{ payloadSame: false },
		{ deadReason: "wrong" },
		{ deadAfterRequeue: 1 },
		{ firstGeneration: "bad" },
		{ recoveredGeneration: "0" },
		{ acknowledged: false },
	];
	for (const r of mutations)
		expect(
			auditDocumentLifecycleWorkload({ ...e, recovery: { ...e.recovery, ...r } }).length,
		).toBeGreaterThan(0);
	for (const floor of [null, "", "01", "-1", "NaN", "0"])
		expect(
			auditDocumentLifecycleWorkload({
				...e,
				deletions: e.deletions.map((o) =>
					o.id === "MD-ALLOW" ? { ...o, after: { ...o.after, revisionFloor: floor } } : o,
				),
			}),
		).toContain("DELETE_EFFECT:MD-ALLOW");
});
test("v2 admission still requires every v1 observation", async () => {
	const e = await collect();
	expect(
		auditDocumentLifecycleWorkload({ ...e, prior: { ...e.prior, observations: [] } }).length,
	).toBeGreaterThan(0);
});
