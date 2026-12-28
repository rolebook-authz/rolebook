/**
 * Storage port of mandate requests, and the closed form of a stored request.
 *
 * A store only persists rows. Every decision is made by `createMandateRequests()`, which reads each
 * row through `decodeMandateRequestRow()`: a row with an unknown state, a proposal that is not in
 * canonical form or a digest that does not match is refused as a whole.
 */
import { createHash } from "node:crypto";
import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import { captureMandate, closed, isRef } from "./agent-run-core.js";
import type { AgentRunOperation } from "./agent-runs.js";
import { validOpaqueId } from "./commands.js";
import type { DelegationAnchor } from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";

export type MandateRequestState = "pending" | "issued" | "rejected" | "cancelled";

/** One stored request. Everything except `state`, `grantId` and `decidedAt` is immutable. */
export interface MandateRequestRow {
	readonly tenantId: string;
	readonly requestId: string;
	readonly audience: string;
	readonly restoreEpoch: string;
	/** The resource type of the authority the origin run belongs to. */
	readonly resourceType: string;
	readonly originRunId: string;
	readonly ownerType: string;
	readonly ownerId: string;
	readonly agentType: string;
	readonly agentId: string;
	readonly idempotencyKey: string;
	/** The canonical JSON of the proposal, and its `sha256:` digest. */
	readonly proposal: string;
	readonly proposalDigest: string;
	/** The target's incarnation at submission, or `null` when the owner could not be shown one. */
	readonly anchorIncarnation: string | null;
	readonly state: MandateRequestState;
	/** The grant of the run that approval started. Set exactly when `state` is `issued`. */
	readonly grantId: string | null;
	/** Epoch milliseconds of the database clock. */
	readonly createdAt: number;
	readonly expiresAt: number;
	/** `null` exactly while `state` is `pending`. */
	readonly decidedAt: number | null;
}

/** The requests of one origin run. */
export interface MandateRequestRunScope {
	readonly tenantId: string;
	readonly audience: string;
	readonly originRunId: string;
}

/** The pending, unexpired requests of one owner after `after`, ordered by request ID. */
export interface MandateRequestPageQuery {
	readonly tenantId: string;
	readonly audience: string;
	readonly restoreEpoch: string;
	readonly resourceType: string;
	readonly owner: ResourceRef;
	readonly now: number;
	/** An exclusive lower bound; the empty string starts at the first request. */
	readonly after: string;
	readonly take: number;
}

/** Request persistence bound to one open authority transaction. */
export interface MandateRequestSession {
	read(tenantId: string, requestId: string): Promise<MandateRequestRow | undefined>;
	/** Reads one request and holds it against every concurrent `settle` until the transaction ends. */
	lock(tenantId: string, requestId: string): Promise<MandateRequestRow | undefined>;
	findByKey(
		scope: MandateRequestRunScope,
		idempotencyKey: string,
	): Promise<MandateRequestRow | undefined>;
	/** Counts the run's pending requests that expire after `now`. */
	countPending(scope: MandateRequestRunScope, now: number): Promise<number>;
	/** `false` when the request ID, or the run's idempotency key, is already taken. */
	insert(row: MandateRequestRow): Promise<boolean>;
	/** Moves a pending request to its terminal state. `false` when it is not pending. */
	settle(change: {
		readonly tenantId: string;
		readonly requestId: string;
		readonly state: Exclude<MandateRequestState, "pending">;
		readonly grantId: string | null;
		readonly decidedAt: number;
	}): Promise<boolean>;
	listPending(query: MandateRequestPageQuery): Promise<readonly MandateRequestRow[]>;
}

/** The storage port. `Tx` is the transaction of the agent-run authority the requests belong to. */
export interface MandateRequestStore<Tx> {
	/** Must read and write through `tx`, so that a request and its grant commit together. */
	session(tx: Tx): Promise<MandateRequestSession>;
}

/** What an agent asks for. It is untrusted data and grants nothing. */
export interface ProposedMandate {
	readonly anchor: Pick<DelegationAnchor, "resource" | "appliesTo">;
	readonly operations: readonly AgentRunOperation[];
	/** When the new run should end, in epoch milliseconds. */
	readonly expiresAt: number;
}

export interface CapturedProposal extends ProposedMandate {
	readonly json: string;
	readonly digest: string;
}

/** The proposal as the mandate of a run for `agent`, or `undefined`. */
export function proposalMandate(
	proposal: { readonly [K in keyof ProposedMandate]: unknown },
	incarnationId: string,
	agent: ResourceRef,
	audience: string,
) {
	const anchor = proposal.anchor;
	if (!closed(anchor, ["resource", "appliesTo"]) || !isRef(anchor.resource)) return undefined;
	return captureMandate(
		{
			agent,
			anchor: { resource: anchor.resource, incarnationId, appliesTo: anchor.appliesTo },
			operations: proposal.operations,
			expiresAt: proposal.expiresAt,
			idempotencyKey: "mandate-request",
		},
		audience,
		anchor.resource.type,
	);
}

/** An untrusted proposal in its canonical form, or `undefined`. */
export function captureProposal(
	value: unknown,
	agent: ResourceRef,
	audience: string,
): CapturedProposal | undefined {
	const raw = captureUntrusted(value);
	if (!closed(raw, ["anchor", "operations", "expiresAt"])) return undefined;
	const mandate = proposalMandate(
		raw as { readonly [K in keyof ProposedMandate]: unknown },
		"unresolved",
		agent,
		audience,
	);
	const anchor = mandate?.request.bounds.anchors[0];
	if (!mandate || !anchor) return undefined;
	const proposal: ProposedMandate = {
		anchor: Object.freeze({ resource: anchor.resource, appliesTo: anchor.appliesTo }),
		operations: mandate.request.bounds.operations as readonly AgentRunOperation[],
		expiresAt: mandate.expiresAt,
	};
	const json = canonicalValueJson(proposal);
	const digest = `sha256:${createHash("sha256")
		.update(canonicalValueJson({ v: "rolebook/mandate-request/v1", proposal }))
		.digest("hex")}`;
	return Object.freeze({ ...proposal, json, digest });
}

export interface MandateRequestRecord extends Omit<MandateRequestRow, "proposal"> {
	readonly owner: ResourceRef;
	readonly agent: ResourceRef;
	readonly proposal: CapturedProposal;
}

const ROW_IDS = [
	"tenantId",
	"requestId",
	"audience",
	"restoreEpoch",
	"resourceType",
	"originRunId",
	"ownerType",
	"ownerId",
	"agentType",
	"agentId",
	"idempotencyKey",
] as const;
const ROW_KEYS = [
	...ROW_IDS,
	"proposal",
	"proposalDigest",
	"anchorIncarnation",
	"state",
	"grantId",
	"createdAt",
	"expiresAt",
	"decidedAt",
];
const STATES: readonly unknown[] = ["pending", "issued", "rejected", "cancelled"];
const instant = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** One stored request, or `undefined` for a row this version could not have written. */
export function decodeMandateRequestRow(value: unknown): MandateRequestRecord | undefined {
	if (!closed(value, ROW_KEYS)) return undefined;
	const row = value as unknown as MandateRequestRow;
	if (
		!ROW_IDS.every((key) => validOpaqueId(row[key])) ||
		!STATES.includes(row.state) ||
		(row.anchorIncarnation !== null && !validOpaqueId(row.anchorIncarnation)) ||
		(row.state === "issued" ? !validOpaqueId(row.grantId) : row.grantId !== null) ||
		(row.state === "pending" ? row.decidedAt !== null : !instant(row.decidedAt)) ||
		!instant(row.createdAt) ||
		!instant(row.expiresAt) ||
		row.createdAt >= row.expiresAt ||
		typeof row.proposal !== "string"
	)
		return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.proposal);
	} catch {
		return undefined;
	}
	const agent = Object.freeze({ type: row.agentType, id: row.agentId });
	const proposal = captureProposal(parsed, agent, row.audience);
	if (
		!proposal ||
		proposal.json !== row.proposal ||
		proposal.digest !== row.proposalDigest ||
		proposal.anchor.resource.type !== row.resourceType ||
		row.expiresAt > proposal.expiresAt
	)
		return undefined;
	const owner = Object.freeze({ type: row.ownerType, id: row.ownerId });
	return Object.freeze({ ...row, proposal, owner, agent });
}
