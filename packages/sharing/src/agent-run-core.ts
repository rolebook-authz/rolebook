/**
 * What agent runs and mandate requests share: closed capture of untrusted input, the shape of a
 * stored run grant, restore epoch admission, and issuing the root grant of one run.
 */
import type { ResourceRef } from "@rolebook/core";
import type { AgentRunFailureCode, AgentRunRef, VerifiedRun } from "./agent-runs.js";
import { validOpaqueId } from "./commands.js";
import { profileMode, type DelegationGrantRecord } from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import type { IssueFacts } from "./delegated-dispatch.js";
import type { agentRunRootIssuer, DelegationGrantSession } from "./delegated-grant-service.js";
import {
	canonicalIssueRequest,
	decodeDelegationGrantRow,
	structuralFault,
} from "./delegated-grants.js";
import { isLeaseGate, type AdmittedRestoreEpochGate } from "./restore-epoch.js";
import { safeReport } from "./safe-report.js";
import type { TenantContext } from "./types.js";

/** Thrown by `recordBinding` when the application's own state refuses the run. */
export class AgentRunBindingConflictError extends Error {
	constructor() {
		super("Agent run binding conflict");
		this.name = "AgentRunBindingConflictError";
	}
}

/**
 * An expected outcome leaving a transaction. It carries neither `code` nor `cause`, which the
 * adapters' retry loops inspect, and it is never reported.
 */
export class RunRollback extends Error {
	constructor(readonly outcome: AgentRunFailureCode) {
		super("Agent run rolled back");
		this.name = "RunRollback";
	}
}

type Fields = Readonly<Record<string, unknown>>;

/** A captured object with exactly the required keys and any of the optional ones. */
export function closed(
	value: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): value is Fields {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const keys = Object.keys(value);
	return (
		required.every((key) => Object.hasOwn(value, key)) &&
		keys.every((key) => required.includes(key) || optional.includes(key))
	);
}

export const isRef = (value: unknown): value is ResourceRef =>
	closed(value, ["type", "id"]) && validOpaqueId(value.type) && validOpaqueId(value.id);

export const sameRef = (left: ResourceRef, right: ResourceRef) =>
	left.type === right.type && left.id === right.id;

export function captureOwner(value: unknown): TenantContext | undefined {
	const owner = captureUntrusted(value);
	return closed(owner, ["tenantId", "actor"]) && validOpaqueId(owner.tenantId) && isRef(owner.actor)
		? (owner as unknown as TenantContext)
		: undefined;
}

const RUN_KEYS = ["tenantId", "audience", "runId", "restoreEpoch"] as const;
const validRunKeys = (run: Fields) => RUN_KEYS.every((key) => validOpaqueId(run[key]));

export function captureRunRef(value: unknown): AgentRunRef | undefined {
	const run = captureUntrusted(value);
	return closed(run, RUN_KEYS) && validRunKeys(run) ? (run as unknown as AgentRunRef) : undefined;
}

export function captureVerifiedRun(value: unknown): VerifiedRun | undefined {
	const run = captureUntrusted(value);
	return closed(run, [...RUN_KEYS, "agent"]) && validRunKeys(run) && isRef(run.agent)
		? (run as unknown as VerifiedRun)
		: undefined;
}

/** The rules a run adds to a delegated operation; also applied to the stored grant at bind. */
export function isRunOperation(
	operation: {
		readonly profile: string;
		readonly permission: string;
		readonly fields: { readonly resourceWide: boolean; readonly exact?: readonly string[] };
	},
	resourceType: string,
): boolean {
	const { profile, permission, fields } = operation;
	return (
		permission.startsWith(`${resourceType}:`) &&
		(profile === "check" ||
			(profile === "managed.update" && !fields.resourceWide && (fields.exact?.length ?? 0) > 0))
	);
}

/** The mandate as a grant request, or `undefined`. Shape rules are the grant model's own. */
export function captureMandate(value: unknown, audience: string, resourceType: string) {
	const mandate = captureUntrusted(value);
	if (
		!closed(mandate, ["agent", "anchor", "operations", "expiresAt", "idempotencyKey"]) ||
		!validOpaqueId(mandate.idempotencyKey) ||
		!Array.isArray(mandate.operations)
	)
		return undefined;
	const profiles = new Set(
		mandate.operations.map((operation) => (operation as { profile?: unknown } | null)?.profile),
	);
	const canonical = canonicalIssueRequest(
		{
			delegate: mandate.agent,
			audience,
			maxOnwardHops: 0,
			bounds: {
				operations: mandate.operations,
				modes: [...new Set([...profiles].map((profile) => profileMode(profile as never)))],
				anchors: [mandate.anchor],
				notBefore: 0,
				expiresAt: mandate.expiresAt,
			},
		},
		false,
	);
	if (
		!canonical.ok ||
		!canonical.request.bounds.operations.every((operation) =>
			isRunOperation(operation, resourceType),
		)
	)
		return undefined;
	return {
		request: canonical.request,
		idempotencyKey: mandate.idempotencyKey,
		expiresAt: canonical.request.bounds.expiresAt,
	};
}

/**
 * Whether a stored grant is this run's. Another party's grant, a child grant and a grant `start()`
 * could not have issued are refused; an unreadable or structurally corrupt row throws.
 */
export function requireRunGrant(
	row: unknown,
	run: VerifiedRun,
	resourceType: string,
): DelegationGrantRecord {
	if (row === undefined) throw new RunRollback("REFUSED");
	const grant = decodeDelegationGrantRow(row);
	if (!grant) throw new Error("Agent run grant is unreadable");
	if (
		grant.tenantId !== run.tenantId ||
		grant.id !== run.runId ||
		grant.audience !== run.audience ||
		!sameRef(grant.delegate, run.agent)
	)
		throw new RunRollback("REFUSED");
	// A healthy child grant is somebody else's delegation, not corruption. Anything short of this
	// exact shape falls through to the structural check.
	const { depth, parentId, rootId, rootSubject, issuer, delegate, maxOnwardHops, bounds } = grant;
	if (
		depth === 1 &&
		parentId !== null &&
		parentId === rootId &&
		rootId !== grant.id &&
		maxOnwardHops === null &&
		!sameRef(issuer, rootSubject) &&
		!sameRef(issuer, delegate) &&
		!sameRef(rootSubject, delegate)
	)
		throw new RunRollback("REFUSED");
	const fault = structuralFault([grant], run.tenantId);
	if (fault) throw new Error(`Agent run grant is corrupt: ${fault}`);
	if (
		maxOnwardHops !== 0 ||
		bounds.anchors.length !== 1 ||
		!bounds.operations.every((operation) => isRunOperation(operation, resourceType))
	)
		throw new RunRollback("REFUSED");
	return grant;
}

type CapturedMandate = NonNullable<ReturnType<typeof captureMandate>>;

/** The transaction steps of a facade over one `AgentRunAuthority`, from its bound callbacks. */
export function createRunCore(input: {
	readonly admitRestoreEpoch: (tenantId: string) => Promise<AdmittedRestoreEpochGate | null>;
	readonly issueAgentRunRoot: NonNullable<ReturnType<typeof agentRunRootIssuer>>;
	readonly authorityEpoch: string;
	readonly receivingAudience: string;
	readonly maxRunTtlMs: number;
	readonly onInternalError: ((error: unknown) => void) | undefined;
}) {
	const { admitRestoreEpoch, issueAgentRunRoot, authorityEpoch, receivingAudience } = input;
	const { maxRunTtlMs, onInternalError } = input;
	const report = (error: unknown) => safeReport(onInternalError, error);
	/** Refuses a new run that ends too late, or has already ended, at `now`. */
	const requireRunTtl = (expiresAt: number, now: number) => {
		const ttl = expiresAt - now;
		if (!(ttl > 0 && ttl <= maxRunTtlMs)) throw new RunRollback("REFUSED");
	};
	return {
		report,
		requireRunTtl,
		/** Maps every expected outcome to its result; anything else is reported and unavailable. */
		async settle<T>(work: () => Promise<T>, failed: (code: AgentRunFailureCode) => T): Promise<T> {
			try {
				return await work();
			} catch (error) {
				if (error instanceof RunRollback) return failed(error.outcome);
				report(error);
				return failed("UNAVAILABLE");
			}
		},
		async admit(tenantId: string) {
			const gate = await admitRestoreEpoch(tenantId);
			if (!gate) throw new RunRollback("UNAVAILABLE");
			// A miswired port is a fault to report, not an epoch that is merely unavailable.
			if (!isLeaseGate(gate) || gate.lease.authority.tenant !== tenantId)
				throw new Error("Restore epoch gate does not belong to this tenant");
			if (gate.epoch !== authorityEpoch) throw new RunRollback("UNAVAILABLE");
			return gate;
		},
		/**
		 * The last statement of a transaction: the lease still holds on both clocks. Returns the
		 * database instant it was judged at, for the caller's own deadlines.
		 */
		async assertAdmitted(gate: AdmittedRestoreEpochGate, session: DelegationGrantSession) {
			const sealedAt = await session.sealInstant();
			if (!(await gate.admitted()) || !gate.validAt(sealedAt)) throw new RunRollback("UNAVAILABLE");
			return sealedAt;
		},
		/** Issues or replays the root grant of one run, then records it in the same transaction. */
		async issueRun(run: {
			readonly session: DelegationGrantSession;
			readonly owner: TenantContext;
			readonly mandate: Pick<CapturedMandate, "request" | "expiresAt">;
			readonly receiptKey: string;
			readonly loadAuthority: () => Promise<IssueFacts>;
			readonly record: ((run: AgentRunRef) => Promise<void>) | undefined;
		}) {
			const { session, owner, mandate, receiptKey, loadAuthority, record } = run;
			const startedAt = await session.sealInstant();
			let expiry: IssueFacts["expiry"];
			const issued = await issueAgentRunRoot({
				session,
				tenantId: owner.tenantId,
				trustedActor: owner.actor,
				dispatch: { mode: "direct" },
				async loadAuthority() {
					const { policy, eligible, resolveAnchor, expiry: evidence } = await loadAuthority();
					expiry = evidence;
					return { policy, eligible, resolveAnchor, ...(expiry !== undefined && { expiry }) };
				},
				request: mandate.request,
				idempotencyKey: receiptKey,
			});
			if (!issued.ok) throw new RunRollback(issued.code);
			const { code, grantId } = issued;
			// Only a new run is bounded: a replay past its lifetime still names its run.
			if (code === "APPLIED") requireRunTtl(mandate.expiresAt, startedAt);
			const ref: AgentRunRef = Object.freeze({
				tenantId: owner.tenantId,
				audience: receivingAudience,
				runId: grantId,
				restoreEpoch: authorityEpoch,
			});
			try {
				await record?.(ref);
			} catch (error) {
				// Replaced, not rethrown: a subclass may carry a retryable database `cause`.
				if (error instanceof AgentRunBindingConflictError) throw new RunRollback("CONFLICT");
				throw error;
			}
			return { code, run: ref, expiry };
		},
	};
}
