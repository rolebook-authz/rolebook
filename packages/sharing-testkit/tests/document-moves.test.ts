import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import {
	collectDocumentLifecycleEvidence,
	type DocumentLifecycleDriver,
} from "../src/document-lifecycle.js";
import {
	collectDocumentMoveEvidence,
	collectDocumentMoveRunEvidence,
	auditDocumentMoveWorkload,
	type DocumentMoveDriver,
	type DocumentMoveEvidence,
	type DocumentMoveInput,
	type DocumentMoveState,
	type DocumentOperatorAction,
} from "../src/document-moves.js";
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
function lifecycleDriver(fault = ""): DocumentLifecycleDriver {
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

// Orchestration fake only. SQL admission reports are collected independently by all three real drivers.
function moveDriver(fault = ""): DocumentMoveDriver {
	const states = new Map<string, DocumentMoveState>();
	let generation = 0n,
		stage = "ready",
		claims = 0;
	const actions: DocumentOperatorAction[] = [];
	const token = () => ({
		environmentId: "move-v3",
		eventId: "receipt",
		generation: generation.toString(),
	});
	const worker = (
		operator: DocumentOperatorAction["operator"],
	): DocumentMoveDriver["attributed"] => ({
		async claim() {
			claims++;
			if (
				fault === "missingclaim" ||
				(fault === "missingfinal" && claims === 3) ||
				stage === "dead" ||
				stage === "done"
			)
				return [];
			generation++;
			stage = "claimed";
			return [
				{
					eventId: "receipt",
					kind: "protected.move.committed",
					payload: {},
					deliveryToken: token(),
				},
			];
		},
		async inspectPending() {
			return [];
		},
		async quarantine(t, { reason }) {
			if (fault === "missingdead" || stage !== "claimed" || t.generation !== generation.toString())
				return undefined;
			generation++;
			stage = "dead";
			append("quarantine", operator, reason);
			return token();
		},
		async inspectDeadLetters() {
			return [];
		},
		async requeue(t) {
			if (stage !== "dead" || t.generation !== generation.toString()) return false;
			generation++;
			stage = "ready";
			append("requeue", operator, null);
			return true;
		},
		async acknowledge(t) {
			if (stage !== "claimed" || t.generation !== generation.toString()) return false;
			stage = "done";
			return true;
		},
		async retry() {
			return false;
		},
		async inspectOperatorActions({ limit, afterGeneration = "0" }) {
			return fault === "loop-pages" && limit < 100
				? actions.slice(0, 1)
				: actions.filter((a) => BigInt(a.generation) > BigInt(afterGeneration)).slice(0, limit);
		},
	});
	function append(
		action: string,
		operator: DocumentOperatorAction["operator"],
		reason: string | null,
	) {
		const t = token();
		actions.push({
			...t,
			action,
			operator,
			reason,
			actionId: createHash("sha256")
				.update(canonicalValueJson({ ...t, action }))
				.digest("hex"),
			recordedAt: "2026-11-09T00:00:00.000Z",
		});
	}
	function state(input: DocumentMoveInput) {
		const value = states.get(input.resource.id);
		if (!value) throw new Error("Missing fake state");
		return value;
	}
	return {
		async prepare(id) {
			const input = {
				resource: { type: "document", id },
				action: "move",
				incarnationId: "inc",
				idempotencyKey: id,
				expectedVersion: "1",
				postVersion: "2",
				sourceParent: { id: "source", incarnationId: "source-inc", version: "1" },
				destinationParent: { id: "dest", incarnationId: "dest-inc", version: "1" },
			};
			states.set(id, {
				row: { parentId: "source", version: "1", revision: "0", title: "before" },
				owners: [{ id: "owner" }],
				members: [{ id: "member" }],
				parents: [{ id: "source" }, { id: "dest" }],
				receipts: [],
				events: [],
				audits: 0,
				lifecycle: 0,
			});
			return input;
		},
		async move(input) {
			if (fault === "prerequisite" || input.resource.id !== "MV-ALLOW")
				throw Object.assign(new Error("denied"), { code: "PROTECTED_WRITE_DENIED" });
			if (input.postVersion !== "2")
				throw Object.assign(new Error("conflict"), { code: "IDEMPOTENCY_CONFLICT" });
			const before = state(input),
				existing = before.receipts[0];
			if (existing) return { status: "replayed", receipt: existing };
			const receipt = {
				receiptId: "receipt",
				result: {
					resource: input.resource,
					incarnationId: input.incarnationId,
					version: "2",
					sharingRevision: "1",
					sourceParent: input.sourceParent,
					destinationParent: input.destinationParent,
				},
			};
			states.set(input.resource.id, {
				...before,
				row: { parentId: "dest", version: "2", revision: "1", title: "before" },
				receipts: [receipt],
				events: [
					{
						eventId: "receipt",
						receiptId: "receipt",
						kind: "protected.move.committed",
						payload: { ...receipt.result, resourceVersion: "2" },
					},
				],
				audits: 1,
				lifecycle: 1,
			});
			return { status: "committed", receipt };
		},
		async rollback() {
			if (fault === "string-error") throw "INJECTED_MOVE_FINAL_FENCE_FAILURE";
			throw new Error("INJECTED_MOVE_FINAL_FENCE_FAILURE");
		},
		async state(input) {
			return structuredClone(state(input));
		},
		async lookup(input) {
			return state(input).receipts[0];
		},
		async setGeneration(_id, g) {
			generation = BigInt(g);
		},
		async recoveryState() {
			return structuredClone({
				outbox: [{ generation: generation.toString(), stage }],
				dead: [],
				history: actions,
			});
		},
		async failTransition() {
			if (fault === "transition-committed") return true;
			throw new Error("INJECTED_HISTORY_APPEND_FAILURE");
		},
		attributed: worker({ type: "service", id: "conformance-operator" }),
		unattributed: worker(null),
	};
}
async function collect(fault = "") {
	return collectDocumentMoveEvidence(
		(generation) => collectDocumentMoveRunEvidence(moveDriver(fault), generation),
		await collectDocumentLifecycleEvidence(lifecycleDriver(), validEvidence()),
	);
}
test("v3 collector admits declared move and exact high-generation history, retaining prior cases", async () => {
	for (const fault of ["", "string-error"])
		expect(auditDocumentMoveWorkload(await collect(fault))).toEqual([]);
});
test.each(["prerequisite", "missingclaim", "missingdead", "missingfinal"])(
	"missing %s never yields admission",
	async (fault) => {
		await expect(collect(fault)).rejects.toThrow();
	},
);
test.each(["loop-pages", "transition-committed"])(
	"collector captures %s for rejection",
	async (fault) => {
		expect(auditDocumentMoveWorkload(await collect(fault)).length).toBeGreaterThan(0);
	},
);
test("oracle rejects missing, extra, unknown, wrongly allowed and mutated moves", async () => {
	const e = await collect(),
		first = e.moves[0];
	if (!first) throw new Error("Missing fixture");
	for (const moves of [
		e.moves.slice(1),
		[...e.moves, first],
		[...e.moves, { ...first, id: "unknown" }],
		e.moves.map((o) => ({
			...o,
			status: "committed",
			before: { ...o.before, owners: [] },
			after: { ...o.after, lifecycle: 8 },
		})),
		e.moves.map((o) => ({
			...o,
			after: {
				...o.after,
				row: { parentId: "wrong", version: "3", revision: "0", title: "changed" },
			},
		})),
	])
		expect(auditDocumentMoveWorkload({ ...e, moves }).length).toBeGreaterThan(0);
});
test("oracle detects independent move receipt/event/payload corruption and replay effects", async () => {
	const e = await collect();
	for (const key of ["receipts", "events"] as const)
		expect(
			auditDocumentMoveWorkload({
				...e,
				moves: e.moves.map((o) =>
					o.id === "MV-ALLOW" ? { ...o, after: { ...o.after, [key]: [] } } : o,
				),
			}),
		).toContain("MOVE_JOURNAL:MV-ALLOW");
	expect(
		auditDocumentMoveWorkload({ ...e, replay: { ...e.replay, sameReceipt: false } }),
	).toContain("MOVE_REPLAY");
	expect(
		auditDocumentMoveWorkload({
			...e,
			history: { ...e.history, finalState: { ...e.history.finalState, events: [] } },
		}),
	).toContain("MOVE_RECOVERY");
	expect(
		auditDocumentMoveWorkload({ ...e, prior: { ...e.prior, deletions: [] } }).length,
	).toBeGreaterThan(0);
});
test("history oracle rejects missing/extra, attribution, exact generation, reason, identity and payload corruption", async () => {
	const e = await collect(),
		first = e.history.actions[0];
	if (!first) throw new Error("Missing fixture");
	const mutations: Partial<DocumentOperatorAction>[] = [
		{ operator: null },
		{ generation: "9007199254740992" },
		{ actionId: "wrong" },
		{ eventId: "other" },
		{ action: "retry" },
		{ reason: "wrong" },
		{ recordedAt: "invalid" },
	];
	for (const change of mutations)
		expect(
			auditDocumentMoveWorkload({
				...e,
				history: {
					...e.history,
					actions: [{ ...first, ...change }, ...e.history.actions.slice(1)],
				},
			}),
		).toContain("HISTORY_RECORD:0");
	for (const actions of [e.history.actions.slice(1), [...e.history.actions, first]])
		expect(auditDocumentMoveWorkload({ ...e, history: { ...e.history, actions } })).toContain(
			"HISTORY_CARDINALITY",
		);
	const event = e.history.finalState.events[0];
	if (!event) throw new Error("Missing event");
	expect(
		auditDocumentMoveWorkload({
			...e,
			history: {
				...e.history,
				finalState: { ...e.history.finalState, events: [{ ...event, payload: { changed: true } }] },
			},
		}),
	).toContain("MOVE_RECOVERY");
});
test("history oracle rejects pagination omission/duplicates, accepted or mutating stale tokens and failed-transition effects", async () => {
	const e = await collect();
	const changes: Partial<DocumentMoveEvidence["history"]>[] = [
		{ pages: [] },
		{ pages: [...e.history.pages, ...e.history.pages] },
		{ pages: e.history.pages.map((p) => ({ ...p, exhausted: false })) },
		{ stale: {} },
		{
			stale: {
				...e.history.stale,
				"ack-old": {
					accepted: true,
					before: e.history.finalSnapshot,
					after: e.history.finalSnapshot,
				},
			},
		},
		{
			stale: {
				...e.history.stale,
				"ack-old": {
					accepted: false,
					before: e.history.finalSnapshot,
					after: { ...e.history.finalSnapshot, outbox: [{ changed: true }] },
				},
			},
		},
		{
			failedTransition: {
				code: "INJECTED_HISTORY_APPEND_FAILURE",
				before: e.history.failedTransition.before,
				after: { ...e.history.failedTransition.before, outbox: [{ changed: true }] },
			},
		},
	];
	for (const change of changes)
		expect(
			auditDocumentMoveWorkload({ ...e, history: { ...e.history, ...change } }).length,
		).toBeGreaterThan(0);
});

test("both generation ranges are mandatory and independently audited", async () => {
	const e = await collect();
	expect(e.boundary.history.actions.map((a) => a.generation)).toEqual([
		"9999999999999997",
		"9999999999999998",
		"10000000000000000",
		"10000000000000001",
	]);
	expect(auditDocumentMoveWorkload({ ...e, initialGeneration: "0" })).toContain(
		"MOVE_GENERATION_PROFILE:initial",
	);
	expect(
		auditDocumentMoveWorkload({ ...e, boundary: { ...e.boundary, initialGeneration: "0" } }),
	).toContain("MOVE_GENERATION_PROFILE:boundary");
	expect(
		auditDocumentMoveWorkload({
			...e,
			boundary: { ...e.boundary, history: { ...e.boundary.history, actions: [] } },
		}),
	).toContain("BOUNDARY:HISTORY_CARDINALITY");
});

test("physical history has independent admission in both ranges with otherwise correct API results", async () => {
	const original = await collect();
	for (const range of ["initial", "boundary"] as const) {
		const run = range === "initial" ? original : original.boundary,
			first = run.history.finalSnapshot.history[0];
		if (!first) throw new Error("Missing physical fixture");
		const corruptions = [
			[],
			[...run.history.finalSnapshot.history, first],
			...[
				{ operator: null },
				{ generation: "1" },
				{ eventId: "wrong" },
				{ environmentId: "wrong" },
				{ action: "invented" },
				{ reason: "wrong" },
				{ actionId: "wrong" },
				{ recordedAt: "invalid" },
				{ recordedAt: "2000-01-01T00:00:00.000Z" },
			].map((change) => [{ ...first, ...change }, ...run.history.finalSnapshot.history.slice(1)]),
		];
		for (const history of corruptions) {
			const altered = {
				...run,
				history: { ...run.history, finalSnapshot: { ...run.history.finalSnapshot, history } },
			};
			const e =
				range === "initial" ? { ...original, ...altered } : { ...original, boundary: altered };
			expect(e.history.actions).toEqual(original.history.actions);
			expect(auditDocumentMoveWorkload(e).some((code) => code.includes("PHYSICAL_HISTORY"))).toBe(
				true,
			);
		}
	}
});
test("reviewer counterfeits of unchanged stale snapshots are rejected even when final/API history stays correct", async () => {
	for (const wrong of [false, true]) {
		const e = structuredClone(await collect());
		for (const run of [e, e.boundary]) {
			const rows = wrong
				? ([
						{ ...run.history.actions[0], environmentId: "WRONG", generation: "1" },
					] as typeof run.history.actions)
				: [];
			for (const pair of [...Object.values(run.history.stale), run.history.failedTransition])
				for (const side of ["before", "after"] as const)
					Object.assign(pair[side], { history: rows });
		}
		expect(auditDocumentMoveWorkload(e).some((code) => code.startsWith("PHYSICAL_HISTORY"))).toBe(
			true,
		);
		expect(
			auditDocumentMoveWorkload(e).some((code) => code.startsWith("BOUNDARY:PHYSICAL_HISTORY")),
		).toBe(true);
	}
});
test("successful transition snapshots cannot be omitted or hide corrupt physical state", async () => {
	const e = await collect();
	expect(
		auditDocumentMoveWorkload({ ...e, history: { ...e.history, transitionSnapshots: [] } }),
	).toContain("PHYSICAL_HISTORY_TRANSITIONS");
	expect(
		auditDocumentMoveWorkload({
			...e,
			history: { ...e.history, finalSnapshot: undefined as never },
		}),
	).toContain("PHYSICAL_HISTORY_CARDINALITY:final");
	for (let index = 0; index < 4; index++)
		expect(
			auditDocumentMoveWorkload({
				...e,
				history: {
					...e.history,
					transitionSnapshots: e.history.transitionSnapshots.map((state, i) =>
						i === index ? { ...state, history: [] } : state,
					),
				},
			}),
		).toContain(`PHYSICAL_HISTORY_CARDINALITY:transition-${index}`);
});
