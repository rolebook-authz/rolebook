import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import {
	auditDocumentLifecycleWorkload,
	type DocumentLifecycleEvidence,
	type DocumentLifecycleDriver,
} from "./document-lifecycle.js";

/** Frozen additive profile; expected outcomes never come from the evaluated policy. */
export const documentMoveWorkload = {
	id: "sharing-document-v3",
	evidenceRevision: 2,
	baseline: "c25bd402fd7743d90b11c851960b075aba4768b1",
	priorProfile: "sharing-document-v2",
	initialGeneration: "9007199254740992",
	boundaryGeneration: "9999999999999995",
	pageSizes: [1, 2, 3],
	cases: [
		{ id: "MV-ALLOW", roles: ["child", "source", "destination"], status: "committed", code: "" },
		{
			id: "MV-NO-CHILD",
			roles: ["source", "destination"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MV-NO-SOURCE",
			roles: ["child", "destination"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MV-NO-DESTINATION",
			roles: ["child", "source"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MV-DENY-DESTINATION",
			roles: ["child", "source", "destination", "blocked"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MV-FIELD-CHILD",
			roles: ["field_child", "source", "destination"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MV-POST-DENY",
			roles: ["child", "source", "destination", "post_blocked"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MV-ROLLBACK",
			roles: ["child", "source", "destination"],
			status: "error",
			code: "INJECTED_MOVE_FINAL_FENCE_FAILURE",
		},
	],
	policy: {
		version: "conformance-move-v3",
		resources: {
			folder: { actions: ["remove", "accept"] },
			document: { parent: "folder", actions: ["move"] },
		},
		roles: {
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:move" }] },
			child: { scope: "document", rules: [{ effect: "allow", permission: "document:move" }] },
			field_child: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:move", fields: ["title"] }],
			},
			source: { scope: "folder", rules: [{ effect: "allow", permission: "folder:remove" }] },
			destination: { scope: "folder", rules: [{ effect: "allow", permission: "folder:accept" }] },
			blocked: { scope: "folder", rules: [{ effect: "deny", permission: "folder:accept" }] },
			post_blocked: {
				scope: "document",
				rules: [
					{
						effect: "deny",
						permission: "document:move",
						where: {
							fact: "resource.parentId",
							operator: "equals",
							value: { fact: "subject.blockedParent" },
						},
					},
				],
			},
		},
	},
	unmodeled: [
		"worker-pump",
		"consistency-token-runtime",
		"concurrent-revocation",
		"expiry-races",
		"cross-tenant-moves",
		"recursive-moves",
		"remote-authority",
		"external-sink-exactly-once",
		"performance",
	],
} as const;
export interface DocumentMoveInput {
	readonly resource: { readonly type: string; readonly id: string };
	readonly action: string;
	readonly incarnationId: string;
	readonly idempotencyKey: string;
	readonly expectedVersion: string;
	readonly postVersion: string;
	readonly sourceParent: {
		readonly id: string;
		readonly incarnationId: string;
		readonly version: string;
	};
	readonly destinationParent: {
		readonly id: string;
		readonly incarnationId: string;
		readonly version: string;
	};
}
export interface DocumentMoveState {
	readonly row: {
		readonly parentId: string;
		readonly version: string;
		readonly revision: string;
		readonly title: string;
	} | null;
	readonly owners: readonly unknown[];
	readonly members: readonly unknown[];
	readonly parents: readonly unknown[];
	readonly receipts: readonly { readonly receiptId: string; readonly result: unknown }[];
	readonly events: readonly {
		readonly eventId: string;
		readonly receiptId: string;
		readonly kind: string;
		readonly payload: Readonly<Record<string, unknown>>;
	}[];
	readonly audits: number;
	readonly lifecycle: number;
}
export interface DocumentOperatorAction {
	readonly environmentId: string;
	readonly eventId: string;
	readonly actionId: string;
	readonly generation: string;
	readonly action: string;
	readonly operator: { readonly type: string; readonly id: string } | null;
	readonly reason: string | null;
	readonly recordedAt: string;
}
/** Direct SQL observations, normalized without using the history inspection API. */
export interface DocumentRecoverySnapshot {
	readonly outbox: readonly unknown[];
	readonly dead: readonly unknown[];
	readonly history: readonly DocumentOperatorAction[];
}
type Worker = DocumentLifecycleDriver["worker"] & {
	inspectOperatorActions(input: {
		eventId: string;
		limit: number;
		afterGeneration?: string;
	}): Promise<readonly DocumentOperatorAction[]>;
};
type Token = {
	readonly environmentId: string;
	readonly eventId: string;
	readonly generation: string;
};
type MoveResult = {
	readonly status: string;
	readonly receipt: { readonly receiptId: string; readonly result: unknown };
};
export interface DocumentMoveDriver {
	prepare(id: string, roles: readonly string[]): Promise<DocumentMoveInput>;
	move(input: DocumentMoveInput): Promise<MoveResult>;
	rollback(input: DocumentMoveInput): Promise<MoveResult>;
	state(input: DocumentMoveInput): Promise<DocumentMoveState>;
	lookup(input: DocumentMoveInput): Promise<MoveResult["receipt"] | undefined>;
	setGeneration(eventId: string, generation: string): Promise<void>;
	recoveryState(): Promise<DocumentRecoverySnapshot>;
	failTransition(token: Token): Promise<unknown>;
	readonly attributed: Worker;
	readonly unattributed: Worker;
}
export interface DocumentMoveRunEvidence {
	readonly initialGeneration: string;
	readonly moves: readonly {
		readonly id: string;
		readonly input: DocumentMoveInput;
		readonly status: string;
		readonly code: string;
		readonly before: DocumentMoveState;
		readonly after: DocumentMoveState;
	}[];
	readonly replay: {
		readonly status: string;
		readonly sameReceipt: boolean;
		readonly lookupSame: boolean;
		readonly conflictCode: string;
		readonly state: DocumentMoveState;
	};
	readonly history: {
		readonly eventId: string;
		readonly transitionSnapshots: readonly DocumentRecoverySnapshot[];
		readonly finalSnapshot: DocumentRecoverySnapshot;
		readonly actions: readonly DocumentOperatorAction[];
		readonly pages: readonly {
			readonly pageSize: number;
			readonly actions: readonly DocumentOperatorAction[];
			readonly exhausted: boolean;
		}[];
		readonly stale: Readonly<
			Record<
				string,
				{
					readonly accepted: boolean;
					readonly before: DocumentRecoverySnapshot;
					readonly after: DocumentRecoverySnapshot;
				}
			>
		>;
		readonly failedTransition: {
			readonly code: string;
			readonly before: DocumentRecoverySnapshot;
			readonly after: DocumentRecoverySnapshot;
		};
		readonly requeued: readonly boolean[];
		readonly acknowledged: boolean;
		readonly claimsAfterAck: number;
		readonly finalState: DocumentMoveState;
		readonly finalActions: readonly DocumentOperatorAction[];
	};
}
export interface DocumentMoveEvidence extends DocumentMoveRunEvidence {
	readonly prior: DocumentLifecycleEvidence;
	readonly boundary: DocumentMoveRunEvidence;
}
/** Collect both mandatory ranges while retaining unchanged v1/v2 admission evidence. */
export async function collectDocumentMoveEvidence(
	run: (initialGeneration: string) => Promise<DocumentMoveRunEvidence>,
	prior: DocumentLifecycleEvidence,
): Promise<DocumentMoveEvidence> {
	const initial = await run(documentMoveWorkload.initialGeneration);
	const boundary = await run(documentMoveWorkload.boundaryGeneration);
	return { ...initial, prior, boundary };
}
const same = (a: unknown, b: unknown) => canonicalValueJson(a) === canonicalValueJson(b);
const codeOf = (e: unknown) =>
	e instanceof Error && "code" in e ? String(e.code) : e instanceof Error ? e.message : String(e);
const staleNames = [
	"ack-dead-0",
	"retry-dead-0",
	"quarantine-dead-0",
	"requeue-delivery-0",
	"requeue-duplicate-0",
	"ack-dead-1",
	"retry-dead-1",
	"quarantine-dead-1",
	"requeue-delivery-1",
	"requeue-duplicate-1",
	"ack-old",
	"ack-duplicate",
];
/** Shared orchestration. Only driver-observed state is admissible as SQL evidence. */
export async function collectDocumentMoveRunEvidence(
	driver: DocumentMoveDriver,
	initialGeneration: string,
): Promise<DocumentMoveRunEvidence> {
	const moves: DocumentMoveRunEvidence["moves"][number][] = [];
	let allowed: DocumentMoveInput | undefined, committed: MoveResult | undefined;
	for (const sample of documentMoveWorkload.cases) {
		const input = await driver.prepare(sample.id, sample.roles),
			before = await driver.state(input);
		let status = "error",
			code = "";
		try {
			const result = await (sample.id === "MV-ROLLBACK"
				? driver.rollback(input)
				: driver.move(input));
			status = result.status;
			if (sample.id === "MV-ALLOW") {
				allowed = input;
				committed = result;
			}
		} catch (error) {
			code = codeOf(error);
			status = code === "PROTECTED_WRITE_DENIED" ? "denied" : "error";
		}
		moves.push({ id: sample.id, input, status, code, before, after: await driver.state(input) });
	}
	if (!allowed || !committed) throw new Error("Move recovery prerequisite did not commit");
	const replay = await driver.move(allowed);
	let conflictCode = "NO_ERROR";
	try {
		await driver.move({ ...allowed, postVersion: "3" });
	} catch (error) {
		conflictCode = codeOf(error);
	}
	const replayEvidence = {
		status: replay.status,
		sameReceipt: same(replay.receipt, committed.receipt),
		lookupSame: same(await driver.lookup(allowed), committed.receipt),
		conflictCode,
		state: await driver.state(allowed),
	};
	const eventId = committed.receipt.receiptId;
	await driver.setGeneration(eventId, initialGeneration);
	const stale: Record<
		string,
		{ accepted: boolean; before: DocumentRecoverySnapshot; after: DocumentRecoverySnapshot }
	> = {};
	async function attempt(name: string, operation: () => Promise<unknown>) {
		const before = await driver.recoveryState();
		const accepted = !!(await operation());
		stale[name] = { accepted, before, after: await driver.recoveryState() };
	}
	let firstToken: Token | undefined;
	let failedTransition: DocumentMoveRunEvidence["history"]["failedTransition"] | undefined;
	const requeued: boolean[] = [];
	const transitionSnapshots: DocumentRecoverySnapshot[] = [];
	for (const [index, worker] of [driver.attributed, driver.unattributed].entries()) {
		const claim = (await worker.claim({ limit: 100, leaseMs: 30000 }))[0];
		if (!claim || claim.eventId !== eventId) throw new Error("Move event missing or wrong");
		if (index === 0) {
			firstToken = claim.deliveryToken;
			const before = await driver.recoveryState();
			let code = "NO_ERROR";
			try {
				await driver.failTransition(claim.deliveryToken);
			} catch (error) {
				code = codeOf(error);
			}
			failedTransition = { code, before, after: await driver.recoveryState() };
		}
		const dead = await worker.quarantine(claim.deliveryToken, {
			reason: `conformance cycle ${index}`,
		});
		if (!dead) throw new Error("History quarantine token missing");
		transitionSnapshots.push(await driver.recoveryState());
		await attempt(`ack-dead-${index}`, () => worker.acknowledge(claim.deliveryToken));
		await attempt(`retry-dead-${index}`, () => worker.retry(claim.deliveryToken, { delayMs: 0 }));
		await attempt(`quarantine-dead-${index}`, () =>
			worker.quarantine(claim.deliveryToken, { reason: "stale" }),
		);
		await attempt(`requeue-delivery-${index}`, () => worker.requeue(claim.deliveryToken));
		requeued.push(await worker.requeue(dead));
		transitionSnapshots.push(await driver.recoveryState());
		await attempt(`requeue-duplicate-${index}`, () => worker.requeue(dead));
	}
	if (!firstToken || !failedTransition) throw new Error("History prerequisite missing");
	const actions = await driver.attributed.inspectOperatorActions({ eventId, limit: 100 });
	const pages: DocumentMoveRunEvidence["history"]["pages"][number][] = [];
	for (const pageSize of documentMoveWorkload.pageSizes) {
		const rows: DocumentOperatorAction[] = [];
		let cursor = "0",
			exhausted = false;
		for (let page = 0; page < 10; page++) {
			const batch = await driver.attributed.inspectOperatorActions({
				eventId,
				limit: pageSize,
				afterGeneration: cursor,
			});
			if (batch.length === 0) {
				exhausted = true;
				break;
			}
			rows.push(...batch);
			cursor = batch[batch.length - 1]?.generation ?? cursor;
		}
		pages.push({ pageSize, actions: rows, exhausted });
	}
	const recovered = (await driver.attributed.claim({ limit: 100, leaseMs: 30000 }))[0];
	if (!recovered) throw new Error("Final recovery claim missing");
	const old = firstToken;
	await attempt("ack-old", () => driver.attributed.acknowledge(old));
	const acknowledged = await driver.attributed.acknowledge(recovered.deliveryToken);
	await attempt("ack-duplicate", () => driver.attributed.acknowledge(recovered.deliveryToken));
	return {
		initialGeneration,
		moves,
		replay: replayEvidence,
		history: {
			eventId,
			transitionSnapshots,
			finalSnapshot: await driver.recoveryState(),
			actions,
			pages,
			stale,
			failedTransition,
			requeued,
			acknowledged,
			claimsAfterAck: (await driver.attributed.claim({ limit: 100, leaseMs: 30000 })).length,
			finalState: await driver.state(allowed),
			finalActions: await driver.attributed.inspectOperatorActions({ eventId, limit: 100 }),
		},
	};
}
/** Adds independent exact persisted expectations to the unchanged v1/v2 admission. */
function auditMoveRun(e: DocumentMoveRunEvidence): readonly string[] {
	const failures: string[] = [];
	for (const o of e.moves)
		if (!documentMoveWorkload.cases.some((c) => c.id === o.id))
			failures.push(`MOVE_UNKNOWN:${o.id}`);
	for (const sample of documentMoveWorkload.cases) {
		const found = e.moves.filter((o) => o.id === sample.id),
			o = found[0];
		if (found.length !== 1 || !o) {
			failures.push(`MOVE_CARDINALITY:${sample.id}`);
			continue;
		}
		const i = o.input;
		if (o.status !== sample.status || o.code !== sample.code)
			failures.push(`MOVE_OUTCOME:${sample.id}`);
		if (
			!same(o.before.row, {
				parentId: i.sourceParent.id,
				version: "1",
				revision: "0",
				title: "before",
			}) ||
			o.before.owners.length !== 1 ||
			o.before.members.length !== 1 ||
			o.before.parents.length !== 2 ||
			o.before.receipts.length ||
			o.before.events.length ||
			o.before.audits ||
			o.before.lifecycle
		)
			failures.push(`MOVE_SETUP:${sample.id}`);
		if (sample.status !== "committed") {
			if (!same(o.before, o.after)) failures.push(`MOVE_ROLLBACK:${sample.id}`);
			continue;
		}
		const receipt = o.after.receipts[0],
			event = o.after.events[0];
		if (
			!same(o.after.row, {
				parentId: i.destinationParent.id,
				version: "2",
				revision: "1",
				title: "before",
			}) ||
			!same(o.after.owners, o.before.owners) ||
			!same(o.after.members, o.before.members) ||
			!same(o.after.parents, o.before.parents)
		)
			failures.push(`MOVE_EFFECT:${sample.id}`);
		if (
			o.after.receipts.length !== 1 ||
			o.after.events.length !== 1 ||
			o.after.audits !== 1 ||
			o.after.lifecycle !== 1 ||
			!receipt ||
			!event ||
			event.eventId !== receipt.receiptId ||
			event.receiptId !== receipt.receiptId ||
			event.kind !== "protected.move.committed" ||
			!same(receipt.result, {
				resource: i.resource,
				incarnationId: i.incarnationId,
				version: "2",
				sharingRevision: "1",
				sourceParent: i.sourceParent,
				destinationParent: i.destinationParent,
			}) ||
			!same(event.payload.resource, i.resource) ||
			event.payload.incarnationId !== i.incarnationId ||
			event.payload.resourceVersion !== "2" ||
			event.payload.sharingRevision !== "1" ||
			!same(event.payload.sourceParent, i.sourceParent) ||
			!same(event.payload.destinationParent, i.destinationParent)
		)
			failures.push(`MOVE_JOURNAL:${sample.id}`);
	}
	const successful = e.moves.find((o) => o.id === "MV-ALLOW");
	if (
		!successful ||
		e.replay.status !== "replayed" ||
		!e.replay.sameReceipt ||
		!e.replay.lookupSame ||
		e.replay.conflictCode !== "IDEMPOTENCY_CONFLICT" ||
		!same(e.replay.state, successful.after)
	)
		failures.push("MOVE_REPLAY");
	const h = e.history;
	if (
		!successful ||
		h.eventId !== successful.after.receipts[0]?.receiptId ||
		!same(h.finalState, successful.after) ||
		!same(h.finalActions, h.actions) ||
		!same(h.requeued, [true, true]) ||
		!h.acknowledged ||
		h.claimsAfterAck !== 0
	)
		failures.push("MOVE_RECOVERY");
	if (h.actions.length !== 4) failures.push("HISTORY_CARDINALITY");
	const offsets = [2n, 3n, 5n, 6n];
	function validHistoryRecord(a: DocumentOperatorAction, index: number): boolean {
		const action = index % 2 === 0 ? "quarantine" : "requeue",
			generation = (BigInt(e.initialGeneration) + (offsets[index] ?? 0n)).toString();
		const expectedId = createHash("sha256")
			.update(
				canonicalValueJson({ environmentId: "move-v3", eventId: h.eventId, generation, action }),
			)
			.digest("hex");
		return !(
			a.environmentId !== "move-v3" ||
			a.eventId !== h.eventId ||
			a.action !== action ||
			a.generation !== generation ||
			a.actionId !== expectedId ||
			!same(a.operator, index < 2 ? { type: "service", id: "conformance-operator" } : null) ||
			a.reason !== (index % 2 === 0 ? `conformance cycle ${Math.floor(index / 2)}` : null) ||
			!Number.isFinite(Date.parse(a.recordedAt))
		);
	}
	for (const [index, a] of h.actions.entries())
		if (!validHistoryRecord(a, index)) failures.push(`HISTORY_RECORD:${index}`);
	function physical(state: DocumentRecoverySnapshot | undefined, count: number, phase: string) {
		const records = state?.history;
		if (!Array.isArray(records)) {
			failures.push(`PHYSICAL_HISTORY_CARDINALITY:${phase}`);
			return;
		}
		if (records.length !== count) failures.push(`PHYSICAL_HISTORY_CARDINALITY:${phase}`);
		for (const [index, record] of records.entries())
			if (!validHistoryRecord(record, index))
				failures.push(`PHYSICAL_HISTORY_RECORD:${phase}:${index}`);
		if (!same(records, h.actions.slice(0, count))) failures.push(`PHYSICAL_HISTORY_API:${phase}`);
	}
	if (h.transitionSnapshots?.length !== 4) failures.push("PHYSICAL_HISTORY_TRANSITIONS");
	for (let index = 0; index < 4; index++)
		physical(h.transitionSnapshots?.[index], index + 1, `transition-${index}`);
	physical(h.finalSnapshot, 4, "final");
	physical(h.failedTransition.before, 0, "failed-before");
	physical(h.failedTransition.after, 0, "failed-after");
	for (const name of staleNames) {
		const count =
			name === "ack-old" || name === "ack-duplicate"
				? 4
				: name.startsWith("requeue-duplicate")
					? name.endsWith("0")
						? 2
						: 4
					: name.endsWith("0")
						? 1
						: 3;
		physical(h.stale[name]?.before, count, `${name}-before`);
		physical(h.stale[name]?.after, count, `${name}-after`);
	}

	for (const size of documentMoveWorkload.pageSizes) {
		const found = h.pages.filter((p) => p.pageSize === size),
			page = found[0];
		if (found.length !== 1 || !page?.exhausted || !same(page.actions, h.actions))
			failures.push(`HISTORY_PAGE:${size}`);
	}
	if (h.pages.length !== documentMoveWorkload.pageSizes.length) failures.push("HISTORY_PAGES");
	if (
		Object.keys(h.stale).length !== staleNames.length ||
		staleNames.some((name) => {
			const s = h.stale[name];
			return !s || s.accepted || !same(s.before, s.after);
		})
	)
		failures.push("MOVE_STALE_EFFECT");
	if (
		h.failedTransition.code !== "INJECTED_HISTORY_APPEND_FAILURE" ||
		!same(h.failedTransition.before, h.failedTransition.after)
	)
		failures.push("HISTORY_ROLLBACK");
	return failures;
}

/** Neither original high counters nor the digit-length boundary may be omitted. */
export function auditDocumentMoveWorkload(e: DocumentMoveEvidence): readonly string[] {
	const failures = [...auditDocumentLifecycleWorkload(e.prior)];
	if (e.initialGeneration !== documentMoveWorkload.initialGeneration)
		failures.push("MOVE_GENERATION_PROFILE:initial");
	else failures.push(...auditMoveRun(e));
	if (!e.boundary || e.boundary.initialGeneration !== documentMoveWorkload.boundaryGeneration)
		failures.push("MOVE_GENERATION_PROFILE:boundary");
	else failures.push(...auditMoveRun(e.boundary).map((code) => `BOUNDARY:${code}`));
	return failures;
}
