import { canonicalValueJson } from "@rolebook/core";
import {
	auditDocumentWorkload,
	documentWorkload,
	type DocumentEvidence,
} from "./document-workload.js";

/** Additive profile: v1's decision corpus remains an admission requirement. */
export const documentLifecycleWorkload = {
	id: "sharing-document-v2",
	baseline: "a2650b656ebf2c0a86304968d6244ba237a91ae9",
	priorProfile: documentWorkload.id,
	cases: [
		{ id: "MD-ALLOW", roles: ["deleter"], status: "committed", code: "" },
		{ id: "MD-NO-GRANT", roles: [], status: "denied", code: "PROTECTED_WRITE_DENIED" },
		{
			id: "MD-DENY-WINS",
			roles: ["deleter", "delete_blocked"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{
			id: "MD-FIELD-ONLY",
			roles: ["title_deleter"],
			status: "denied",
			code: "PROTECTED_WRITE_DENIED",
		},
		{ id: "MD-ROLLBACK", roles: ["deleter"], status: "error", code: "CONSISTENCY_UNAVAILABLE" },
	],
	roles: {
		deleter: { scope: "document", rules: [{ effect: "allow", permission: "document:delete" }] },
		delete_blocked: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:delete" }],
		},
		title_deleter: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:delete", fields: ["title"] }],
		},
	},
	supported: [
		"v1-decisions-and-listing",
		"managed-delete",
		"final-fence-rollback",
		"recreation-safe-replay",
		"quarantine-requeue",
		"stale-token-rejection",
		"retained-single-event",
	],
	unmodeled: [
		"same-tenant-moves",
		"operator-history",
		"creation",
		"batch-deletion",
		"concurrent-revocation",
		"expiry-races",
		"remote-identity",
		"external-sink-exactly-once",
		"performance",
	],
} as const;

export interface DocumentLifecycleState {
	readonly row: Readonly<Record<string, unknown>> | null;
	readonly liveRows: number;
	readonly receipts: number;
	readonly events: number;
	readonly deletionAudits: number;
	readonly revisionFloor: string | null;
}
export interface DocumentLifecycleEvidence {
	readonly prior: DocumentEvidence;
	readonly deletions: readonly {
		readonly id: string;
		readonly status: string;
		readonly code: string;
		readonly before: DocumentLifecycleState;
		readonly after: DocumentLifecycleState;
	}[];
	readonly recovery: {
		readonly receiptId: string;
		readonly receiptSame: boolean;
		readonly firstIds: readonly string[];
		readonly recoveredIds: readonly string[];
		readonly kind: string;
		readonly payloadSame: boolean;
		readonly firstGeneration: string;
		readonly recoveredGeneration: string;
		readonly deadEventIds: readonly string[];
		readonly deadReason: string;
		readonly deadTokenSame: boolean;
		readonly pendingWhileDead: number;
		readonly claimsWhileDead: number;
		readonly requeued: boolean;
		readonly deadAfterRequeue: number;
		readonly staleEffects: Readonly<
			Record<string, { readonly before: unknown; readonly after: unknown }>
		>;
		readonly staleAccepted: Readonly<Record<string, boolean>>;
		readonly acknowledged: boolean;
		readonly claimsAfterAck: number;
		readonly replayStatus: string;
		readonly replayReceiptSame: boolean;
		readonly incarnationChanged: boolean;
		readonly oldIncarnationCode: string;
		readonly replacement: DocumentLifecycleState;
	};
}

type DeleteInput = {
	resource: { type: string; id: string };
	action: string;
	incarnationId: string;
	idempotencyKey: string;
	expectedVersion: string;
};
type Token = {
	readonly environmentId: string;
	readonly eventId: string;
	readonly generation: string;
};
type Receipt = { readonly receiptId: string };
type Claim = {
	readonly eventId: string;
	readonly kind: string;
	readonly payload: unknown;
	readonly deliveryToken: Token;
};
/** Driver seam for the shared scenario collector; all returned values must come from actual storage. */
export interface DocumentLifecycleDriver {
	prepare(id: string, roles: readonly string[]): Promise<DeleteInput>;
	remove(input: DeleteInput): Promise<{ readonly status: string; readonly receipt: Receipt }>;
	rollback(input: DeleteInput): Promise<{ readonly status: string; readonly receipt: Receipt }>;
	lookup(input: DeleteInput): Promise<Receipt | undefined>;
	state(input: DeleteInput): Promise<DocumentLifecycleState>;
	recreate(input: DeleteInput): Promise<string>;
	recoveryState(): Promise<unknown>;
	worker: {
		claim(input: { limit: number; leaseMs: number }): Promise<readonly Claim[]>;
		inspectPending(input: { limit: number }): Promise<readonly unknown[]>;
		quarantine(token: Token, input: { reason: string }): Promise<Token | undefined>;
		inspectDeadLetters(input: {
			limit: number;
		}): Promise<readonly { eventId: string; reason: string; quarantineToken: Token }[]>;
		requeue(token: Token): Promise<boolean>;
		acknowledge(token: Token): Promise<boolean>;
		retry(token: Token, input: { delayMs: number }): Promise<boolean>;
	};
}
const codeOf = (error: unknown) =>
	error instanceof Error && "code" in error
		? String(error.code)
		: error instanceof Error
			? error.message
			: String(error);
const same = (a: unknown, b: unknown) => canonicalValueJson(a) === canonicalValueJson(b);
const decimal = (value: string | null): value is string =>
	value !== null && /^(0|[1-9][0-9]*)$/.test(value);
const staleNames = [
	"ackQuarantined",
	"retryQuarantined",
	"quarantineAgain",
	"requeueDeliveryToken",
	"duplicateRequeue",
	"ackOldAfterRequeue",
	"retryOldAfterRequeue",
	"quarantineOldAfterRequeue",
	"duplicateAck",
] as const;

/** One scenario implementation shared by PostgreSQL, Bun SQLite and file-backed libSQL. */
export async function collectDocumentLifecycleEvidence(
	driver: DocumentLifecycleDriver,
	prior: DocumentEvidence,
): Promise<DocumentLifecycleEvidence> {
	const deletions: DocumentLifecycleEvidence["deletions"][number][] = [];
	let allowed: DeleteInput | undefined, receipt: Receipt | undefined;
	for (const sample of documentLifecycleWorkload.cases) {
		const input = await driver.prepare(sample.id, sample.roles);
		const before = await driver.state(input);
		let status = "error",
			code = "";
		try {
			const result = await (sample.id === "MD-ROLLBACK"
				? driver.rollback(input)
				: driver.remove(input));
			status = result.status;
			if (sample.id === "MD-ALLOW") {
				allowed = input;
				receipt = result.receipt;
			}
		} catch (error) {
			code = codeOf(error);
			status = code === "PROTECTED_WRITE_DENIED" ? "denied" : "error";
		}
		deletions.push({ id: sample.id, status, code, before, after: await driver.state(input) });
	}
	if (!allowed || !receipt) throw new Error("Deletion recovery prerequisite did not commit");
	const worker = driver.worker;
	const first = await worker.claim({ limit: 100, leaseMs: 30000 });
	const firstClaim = first[0];
	if (!firstClaim) throw new Error("Missing deletion delivery event");
	const deadToken = await worker.quarantine(firstClaim.deliveryToken, {
		reason: "conformance sink rejection",
	});
	if (!deadToken) throw new Error("Quarantine did not retain a token");
	const letters = await worker.inspectDeadLetters({ limit: 100 });
	const dead = letters[0];
	if (!dead) throw new Error("Quarantine record missing");
	const pendingWhileDead = (await worker.inspectPending({ limit: 100 })).length;
	const claimsWhileDead = (await worker.claim({ limit: 100, leaseMs: 30000 })).length;
	const staleAccepted: Record<string, boolean> = {};
	const staleEffects: Record<string, { before: unknown; after: unknown }> = {};
	async function stale(name: string, attempt: () => Promise<unknown>) {
		const before = await driver.recoveryState();
		staleAccepted[name] = !!(await attempt());
		staleEffects[name] = { before, after: await driver.recoveryState() };
	}
	await stale("ackQuarantined", () => worker.acknowledge(firstClaim.deliveryToken));
	await stale("retryQuarantined", () => worker.retry(firstClaim.deliveryToken, { delayMs: 0 }));
	await stale("quarantineAgain", () =>
		worker.quarantine(firstClaim.deliveryToken, { reason: "stale" }),
	);
	await stale("requeueDeliveryToken", () => worker.requeue(firstClaim.deliveryToken));
	const requeued = await worker.requeue(deadToken);
	await stale("duplicateRequeue", () => worker.requeue(deadToken));
	const deadAfterRequeue = (await worker.inspectDeadLetters({ limit: 100 })).length;
	const recovered = await worker.claim({ limit: 100, leaseMs: 30000 });
	const second = recovered[0];
	if (!second) throw new Error("Requeued delivery event missing");
	await stale("ackOldAfterRequeue", () => worker.acknowledge(firstClaim.deliveryToken));
	await stale("retryOldAfterRequeue", () => worker.retry(firstClaim.deliveryToken, { delayMs: 0 }));
	await stale("quarantineOldAfterRequeue", () =>
		worker.quarantine(firstClaim.deliveryToken, { reason: "stale" }),
	);
	const acknowledged = await worker.acknowledge(second.deliveryToken);
	await stale("duplicateAck", () => worker.acknowledge(second.deliveryToken));
	const receiptSame = same(await driver.lookup(allowed), receipt);
	const incarnation = await driver.recreate(allowed);
	const replay = await driver.remove(allowed);
	let oldIncarnationCode = "NO_ERROR";
	try {
		await driver.remove({ ...allowed, idempotencyKey: "MD-OLD-INCARNATION" });
	} catch (error) {
		oldIncarnationCode = codeOf(error);
	}
	return {
		prior,
		deletions,
		recovery: {
			receiptId: receipt.receiptId,
			receiptSame,
			firstIds: first.map((c) => c.eventId),
			recoveredIds: recovered.map((c) => c.eventId),
			kind: second.kind,
			payloadSame: same(firstClaim.payload, second.payload),
			firstGeneration: firstClaim.deliveryToken.generation,
			recoveredGeneration: second.deliveryToken.generation,
			deadEventIds: letters.map((l) => l.eventId),
			deadReason: dead.reason,
			deadTokenSame: same(dead.quarantineToken, deadToken),
			pendingWhileDead,
			claimsWhileDead,
			requeued,
			deadAfterRequeue,
			staleAccepted,
			staleEffects,
			acknowledged,
			claimsAfterAck: (await worker.claim({ limit: 100, leaseMs: 30000 })).length,
			replayStatus: replay.status,
			replayReceiptSame: same(replay.receipt, receipt),
			incarnationChanged: incarnation !== allowed.incarnationId,
			oldIncarnationCode,
			replacement: await driver.state(allowed),
		},
	};
}

/** v2 adds physical effects and lease fencing; any diagnostic fails admission. */
export function auditDocumentLifecycleWorkload(e: DocumentLifecycleEvidence): readonly string[] {
	const failures = [...auditDocumentWorkload(e.prior)];
	for (const o of e.deletions)
		if (!documentLifecycleWorkload.cases.some((c) => c.id === o.id))
			failures.push(`DELETE_UNKNOWN:${o.id}`);
	for (const c of documentLifecycleWorkload.cases) {
		const found = e.deletions.filter((o) => o.id === c.id);
		const o = found[0];
		if (found.length !== 1 || !o) {
			failures.push(`DELETE_CARDINALITY:${c.id}`);
			continue;
		}
		if (o.status !== c.status || o.code !== c.code) failures.push(`DELETE_OUTCOME:${c.id}`);
		if (
			!same(o.before.row, { title: "before", visibility: "private", version: "1" }) ||
			o.before.liveRows !== 4 ||
			o.before.receipts !== 0 ||
			o.before.events !== 0 ||
			o.before.deletionAudits !== 0
		)
			failures.push(`DELETE_SETUP:${c.id}`);
		if (c.status === "committed") {
			if (
				o.after.row !== null ||
				o.after.liveRows !== 0 ||
				o.after.receipts !== 1 ||
				o.after.events !== 1 ||
				o.after.deletionAudits !== 1 ||
				!decimal(o.after.revisionFloor) ||
				!decimal(o.before.revisionFloor) ||
				BigInt(o.after.revisionFloor) <= BigInt(o.before.revisionFloor)
			)
				failures.push(`DELETE_EFFECT:${c.id}`);
		} else if (!same(o.after, o.before)) failures.push(`DELETE_ROLLBACK:${c.id}`);
	}
	const r = e.recovery;
	const deletedFloor = e.deletions.find((o) => o.id === "MD-ALLOW")?.after.revisionFloor ?? null;
	if (
		!decimal(r.replacement.revisionFloor) ||
		!decimal(deletedFloor) ||
		BigInt(r.replacement.revisionFloor) < BigInt(deletedFloor)
	)
		failures.push("DELETE_REVISION_FLOOR");
	if (
		Object.keys(r.staleEffects).length !== staleNames.length ||
		staleNames.some((name) => {
			const effect = r.staleEffects[name];
			return !effect || !same(effect.before, effect.after);
		})
	)
		failures.push("STALE_TOKEN_EFFECT");
	if (!r.receiptId || !r.receiptSame || !r.replayReceiptSame || r.replayStatus !== "replayed")
		failures.push("DELETE_RECEIPT_REPLAY");
	if (
		!r.incarnationChanged ||
		r.oldIncarnationCode !== "PROTECTED_WRITE_DENIED" ||
		!same(r.replacement.row, { title: "replacement", visibility: "private", version: "1" }) ||
		r.replacement.liveRows !== 1 ||
		r.replacement.receipts !== 1 ||
		r.replacement.events !== 1 ||
		r.replacement.deletionAudits !== 1
	)
		failures.push("DELETE_RECREATION");
	if (
		!same(r.firstIds, [r.receiptId]) ||
		!same(r.recoveredIds, [r.receiptId]) ||
		r.kind !== "protected.delete.committed" ||
		!r.payloadSame ||
		r.claimsAfterAck !== 0
	)
		failures.push("DELIVERY_EVENT");
	if (
		!same(r.deadEventIds, [r.receiptId]) ||
		r.deadReason !== "conformance sink rejection" ||
		!r.deadTokenSame ||
		r.pendingWhileDead !== 0 ||
		r.claimsWhileDead !== 0 ||
		!r.requeued ||
		r.deadAfterRequeue !== 0
	)
		failures.push("QUARANTINE_RECOVERY");
	if (
		!/^\d+$/.test(r.firstGeneration) ||
		!/^\d+$/.test(r.recoveredGeneration) ||
		BigInt(r.recoveredGeneration) <= BigInt(r.firstGeneration) ||
		!r.acknowledged
	)
		failures.push("DELIVERY_GENERATION");
	if (
		Object.keys(r.staleAccepted).length !== staleNames.length ||
		staleNames.some((name) => r.staleAccepted[name] !== false)
	)
		failures.push("STALE_TOKEN_ACCEPTED");
	return failures;
}
