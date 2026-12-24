/**
 * ROLEBOOK-74 public governance façade.
 *
 * Direct `Sharing.execute` is refused inside the adapter transaction by
 * `refuseGovernedDirectMutation` (memory, PostgreSQL and SQLite), after idempotency
 * replay and before any effect or idempotency write. A governing rule, or an
 * unreadable rule, yields `governance_required`. Invitations are not governed: issue, accept and
 * revoke never ask the gate, so an accepted invitation adds a member without a quorum. That trust
 * boundary is documented in docs/SECURITY_MODEL.md ("Governed sharing").
 *
 * `GovernedSharing` performs request, approval, cancellation, apply and resolve
 * inside `GovernanceAttachment.run`. Staged request rows and `commitEffect` commit
 * only when the work returns `commit: true`; otherwise they are discarded. Apply
 * reports `APPLIED` only after the effect is staged and the foundation receipt is
 * recorded for that same commit. Seal evidence comes from the session. This module
 * never substitutes an allow.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import type { GovernanceRequestCursorScope, GovernanceRequestCursorSealer } from "./cursors.js";
import { validEpochMs } from "./epoch.js";
import { governanceMembershipExpiryLive } from "./governance-effect.js";
import { governanceEvidenceUnconfirmed } from "./governance-evidence.js";
import {
	captureGovernanceFoundationPayload,
	governanceFoundationOpaqueId,
} from "./governance-foundation-capture.js";
import {
	admitGovernanceFoundationRestore,
	applyGovernanceFoundationReacquisition,
	applyGovernanceFoundationSealDecision,
	cancelGovernanceFoundationRequest,
	createGovernanceFoundationRequest,
	EMPTY_GOVERNANCE_FOUNDATION_LEDGER,
	evaluateGovernanceFoundationSeal,
	governanceFoundationAttemptObservation,
	governanceFoundationCallerRelation,
	governanceFoundationDecisionAdmission,
	governanceFoundationConsentStanding,
	governanceFoundationDeadlineDecision,
	governanceFoundationExecutionKey,
	governanceFoundationPublicStatus,
	invalidateGovernanceFoundationOwnerConsent,
	lookupGovernanceFoundationOutcome,
	readGovernanceFoundationClock,
	reacquireGovernanceFoundationSealedAttempt,
	recordGovernanceFoundationDecision,
	recordGovernanceFoundationReceipt,
	refuseGovernanceFoundationOpenRequest,
	resolveGovernanceFoundationRequest,
	type GovernanceFoundationClockReading,
	type GovernanceFoundationOutcomeLedger,
	type GovernanceFoundationRequest,
	type GovernanceFoundationSealEvidence,
} from "./governance-foundation-state.js";
import {
	GOVERNANCE_FOUNDATION_COMMAND_KINDS,
	GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
	GOVERNANCE_FOUNDATION_PUBLIC_STATUSES,
	type GovernanceFoundationCommandKind,
	type GovernanceFoundationPublicStatus,
	type GovernanceFoundationRef,
} from "./governance-foundation-types.js";
import {
	governanceAdmitInheritance,
	governanceRecoveryOwner,
} from "./governance-inheritance-proof.js";
import { inheritedInvitationOptIn, inheritedInvitationsSafe } from "./governance-invitations.js";
import {
	governanceCommandFactProof,
	type GovernanceFactSourceAttachment,
	type GovernanceFactSourceQuery,
} from "./governance-session-facts.js";
import { bindingOf, hierarchyReadRuntime, type HierarchyReadRuntime } from "./hierarchy-runtime.js";
import { type VersionedTransactionRuntime } from "./transaction-runtime-registry.js";
import type { ApplyMutationResult, SharingResourceConfigurations, TenantContext } from "./types.js";

/** Fixed public statuses. A governance result is exactly `{ status }` and one of these. */
export const GOVERNANCE_PUBLIC_STATUSES = GOVERNANCE_FOUNDATION_PUBLIC_STATUSES;
export type GovernancePublicStatus = GovernanceFoundationPublicStatus;

export interface GovernancePublicResult {
	readonly status: GovernancePublicStatus;
}

export interface GovernanceSubject {
	readonly type: string;
	readonly id: string;
}

export interface GovernanceResource extends GovernanceSubject {
	readonly incarnation: string;
}

export interface GovernanceMembershipPrior {
	readonly kind: "membership";
	readonly membershipId: string;
	readonly role: string;
	readonly expiresAt: number | null;
}

/** One governed command. The caller keeps the handle from `createGovernanceRequestId`; results do not echo it. */
export type GovernanceCommand = {
	readonly requestId: string;
	readonly resource: GovernanceResource;
	readonly target: GovernanceSubject;
} & (
	| {
			readonly kind: "grantRole";
			readonly role: string;
			readonly expiresAt: number | null;
			readonly prior: { readonly kind: "absent" };
	  }
	| {
			readonly kind: "changeRole";
			readonly role: string;
			readonly expiresAt: number | null;
			readonly prior: GovernanceMembershipPrior;
	  }
	| { readonly kind: "revokeMember"; readonly prior: GovernanceMembershipPrior }
	| {
			readonly kind: "transferOwnership";
			readonly formerOwner:
				| { readonly mode: "none" }
				| { readonly mode: "role"; readonly role: string };
			readonly prior: {
				readonly kind: "ownership";
				readonly owner: GovernanceSubject;
				readonly ownershipRevision: string;
			};
	  }
);

/**
 * Objects the governance store and every sharing adapter must share. Compared by
 * object identity: a different executor, policy fence or identity does not expose
 * the façade and must not fall through to plain execute.
 */
export interface GovernanceBinding {
	/** Permit ancestor roles to issue invitations on governed descendants without approval. Defaults to false. */
	readonly allowInheritedUngovernedInvitations?: boolean | undefined;
	readonly executor: object;
	readonly policyFence?: object;
	readonly identity: object;
}

export function sameGovernanceBinding(left: GovernanceBinding, right: GovernanceBinding): boolean {
	return (
		inheritedInvitationOptIn(left) === inheritedInvitationOptIn(right) &&
		left.executor === right.executor &&
		left.policyFence === right.policyFence &&
		left.identity === right.identity
	);
}

/** Answer of the in-transaction direct-execute gate. Anything other than `clear` refuses. */
export type GovernanceDirectAnswer = "clear" | "required" | "unavailable";

export interface GovernanceDirectCommand {
	readonly tenantId: string;
	readonly resourceId: string;
	readonly kind: string;
}

/**
 * Called by the adapter inside the mutation transaction. `transaction` is that
 * transaction (or the memory adapter's state). The gate reads whether a governing
 * rule applies; it must not apply the effect itself.
 */
export interface GovernanceDirectGate {
	beforeMutation(
		transaction: unknown,
		command: GovernanceDirectCommand,
	): GovernanceDirectAnswer | Promise<GovernanceDirectAnswer>;
}

/** Governing rule captured on the request. Threshold is not part of pair identity. */
export interface GovernanceRuleSnapshot {
	readonly policyRevision: string;
	readonly tenantRoleRevision: string;
	readonly governanceRuleId: string;
	readonly governanceRuleRevision: string;
	readonly threshold: number;
}

/**
 * One governance transaction. `save` and `commitEffect` are staged. The runner
 * commits both when work returns `commit: true` and discards both otherwise,
 * including when work throws.
 */
export interface GovernanceSession {
	/** The admitted hierarchy rules out fresh transfers on this attachment’s resource type. */
	readonly ownershipTransferRefused?: boolean;
	now(): Promise<number | "unavailable">;
	/** External restore epoch. `"pending"` is unavailable and precedes any outcome read. */
	restoreEpoch(): Promise<string | "pending" | "unavailable">;
	governingRule(
		tenantId: string,
		resourceId: string,
		command: GovernanceFoundationCommandKind,
		resourceType?: string,
		sharingRoles?: readonly string[],
		fieldSharingRoles?: readonly string[],
	): Promise<GovernanceRuleSnapshot | "clear" | "unavailable">;
	callerEligibility(): Promise<"eligible" | "ineligible" | "unavailable">;
	/** Acting caller's complete principal closure, caller first. */
	callerClosure(): Promise<readonly GovernanceFoundationRef[] | "unavailable">;
	/**
	 * Locked direct-owner transfer guards for the acting caller. Used only when
	 * that caller is the witnessed current owner of a transfer.
	 */
	ownerTransferGuards(): Promise<
		| {
				readonly eligibility: "eligible" | "ineligible" | "unavailable";
				readonly guards: Readonly<Record<string, unknown>>;
		  }
		| "unavailable"
	>;
	/**
	 * Read described on GovernanceFactSourceQuery. "unavailable" if any source is missing.
	 * Not an allow. Do not read a live session.
	 */
	factSources(
		query: GovernanceFactSourceQuery,
	): Promise<GovernanceFactSourceAttachment | "unavailable">;
	load(requestId: string): Promise<
		| {
				readonly request: GovernanceFoundationRequest;
				readonly ledger: GovernanceFoundationOutcomeLedger;
				/** The stored creation instant, when the store keeps one (epoch milliseconds). */
				readonly createdAt?: number;
		  }
		| "absent"
		| "unreadable"
	>;
	save(
		request: GovernanceFoundationRequest,
		ledger: GovernanceFoundationOutcomeLedger,
	): Promise<"ok" | "conflict" | "unavailable">;
	/**
	 * Stage the sharing effect for this sealed request. `"applied"` is the only
	 * answer that may be followed by a receipt. The stage is part of the runner's
	 * commit, not a commit of its own.
	 */
	commitEffect(
		request: GovernanceFoundationRequest,
		countedApprovers: readonly GovernanceFoundationRef[],
		reliedAuthorityExpiries?: readonly number[],
		recoveryOwner?: GovernanceFoundationRef,
	): Promise<"applied" | "unavailable" | "conflict">;
	/** Locked policy and current witness used only to classify terminal fences. */
	terminalEvidence?(
		request: GovernanceFoundationRequest,
	): Promise<GovernanceFoundationSealEvidence | "unavailable">;
	/**
	 * Seal evidence from the locked view of this transaction. `"unavailable"` when any
	 * required projection cannot be read. Never an allow-by-default.
	 *
	 * Accepts a provisional recorded request that has not been saved, including a
	 * one-decision qualification probe while the stored row is already at the
	 * decision cap. Party rows, closures and guards come from the locked view of
	 * the decisions on the supplied request. Readonly: it must not persist.
	 * Missing party authority is `"unavailable"` (fail closed), not an allow.
	 */
	sealEvidence(
		request: GovernanceFoundationRequest,
	): Promise<GovernanceFoundationSealEvidence | "unavailable">;
	/**
	 * Bounded, deterministic scan of this tenant's request IDs for `governance.listRequests()`: at
	 * most `limit` IDs strictly after `after`, ascending by code-unit order of the ID, optionally only
	 * those whose resource is `resource`. `exhausted` is true when no ID follows the last one
	 * returned. Reads IDs only; the façade loads, authorizes and filters each request itself, so
	 * nothing here decides visibility. `"unavailable"` when the scan cannot be read. A session
	 * without it answers every listing `UNAVAILABLE`.
	 */
	scanRequestIds?(query: {
		readonly after?: string;
		readonly limit: number;
		readonly resource?: GovernanceSubject;
	}): Promise<
		{ readonly requestIds: readonly string[]; readonly exhausted: boolean } | "unavailable"
	>;
	/**
	 * Core's decision, in this transaction's snapshot, on whether the bound actor holds `permission`
	 * (the resource type's explicit `management.governanceInspect`) on `resource`. `"denied"` and
	 * `"unavailable"` both grant nothing. A session without it grants nothing through this rule.
	 */
	governanceInspect?(
		resource: GovernanceSubject,
		permission: string,
	): Promise<"allowed" | "denied" | "unavailable">;
}

export interface GovernanceWork<T> {
	readonly commit: boolean;
	readonly result: T;
}

/**
 * Store and gate bound to one sharing instance. `requestTtlMs` is the request
 * lifetime added to the authority clock; the contract requires a deadline and
 * does not fix the window, so the attachment must name one.
 */
export interface GovernanceAttachment {
	readonly binding: GovernanceBinding;
	readonly gate: GovernanceDirectGate;
	readonly requestTtlMs: number;
	/**
	 * `readOnly` promises that `work` never answers `commit: true`. An adapter may then skip the
	 * locks that only protect a write, and must refuse a commit in that run. An adapter that ignores
	 * it is still correct.
	 */
	run<T>(
		context: TenantContext,
		work: (session: GovernanceSession) => Promise<GovernanceWork<T>>,
		options?: { readonly readOnly?: boolean },
	): Promise<T>;
}

/** One request of a `governance.listRequests()` page. A closed shape: nothing else is disclosed. */
export interface GovernanceRequestSummary {
	readonly requestId: string;
	readonly commandKind: GovernanceFoundationCommandKind;
	readonly resource: ResourceRef;
	/** Caller-relative status, computed in the listing's snapshot. */
	readonly status: GovernancePublicStatus;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly requester: ResourceRef;
	readonly approvalCount: number;
	readonly threshold: number;
}

export type GovernanceRequestPageResult =
	| {
			readonly status: "OK";
			readonly items: readonly GovernanceRequestSummary[];
			readonly nextCursor: string | null;
			readonly exhausted: boolean;
	  }
	| { readonly status: "UNAVAILABLE" };

export interface GovernanceRequestListQuery {
	/** A `nextCursor` from an earlier page of this same tenant, actor and filters. */
	readonly cursor?: string;
	/** 1 to `MAX_GOVERNANCE_REQUEST_PAGE`; `DEFAULT_GOVERNANCE_REQUEST_PAGE` when omitted. */
	readonly limit?: number;
	/** Only requests whose caller-relative status is one of these. */
	readonly status?: readonly GovernancePublicStatus[];
	/** Only requests on this resource. */
	readonly resource?: ResourceRef;
}

/** The default and largest page of `governance.listRequests()`. */
export const DEFAULT_GOVERNANCE_REQUEST_PAGE = 25;
export const MAX_GOVERNANCE_REQUEST_PAGE = 100;
/** The most request IDs one `listRequests()` call examines before it returns a partial page. */
const MAX_GOVERNANCE_REQUEST_SCAN = 500;
const GOVERNANCE_REQUEST_SCAN_BATCH = 100;

export interface GovernedSharing {
	/**
	 * Page through the requests the bound actor may see, in one read snapshot. Restore and
	 * hierarchy admission come first, before any request row is read (`UNAVAILABLE`). An actor that
	 * is not a current eligible tenant member gets an empty, exhausted page whatever its history.
	 * An eligible actor sees a request only as its requester, as an approver of record, or when Core
	 * grants it the resource type's explicit `management.governanceInspect`; without that
	 * permission configured, the third rule grants nothing. Each request is authorized and given its
	 * caller-relative status before the `status` filter and `limit` apply. `nextCursor` is sealed
	 * (AES-256-GCM) and bound to tenant, actor and filters; a tampered, foreign or expired cursor
	 * throws `InvalidCursorError`.
	 */
	listRequests(query?: GovernanceRequestListQuery): Promise<GovernanceRequestPageResult>;
	request(command: GovernanceCommand): Promise<GovernancePublicResult>;
	approve(requestId: string): Promise<GovernancePublicResult>;
	reject(requestId: string): Promise<GovernancePublicResult>;
	cancel(requestId: string): Promise<GovernancePublicResult>;
	apply(requestId: string): Promise<GovernancePublicResult>;
	resolve(requestId: string): Promise<GovernancePublicResult>;
}

const GOVERNED_KINDS: ReadonlySet<string> = new Set(GOVERNANCE_FOUNDATION_COMMAND_KINDS);
const PUBLIC_STATUSES: ReadonlySet<string> = new Set(GOVERNANCE_PUBLIC_STATUSES);

function publicResult(status: GovernancePublicStatus): GovernancePublicResult {
	if (!PUBLIC_STATUSES.has(status)) return Object.freeze({ status: "UNAVAILABLE" });
	return Object.freeze({ status });
}

/** Explicit boolean only. A missing or malformed fence answer stays retryable unavailable. */
export function classifyGovernanceEligibility(
	value: unknown,
): "eligible" | "ineligible" | "unavailable" {
	if (value === true) return "eligible";
	if (value === false) return "ineligible";
	return "unavailable";
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

/**
 * Direct-execute decision for one mutation, invoked inside the adapter transaction.
 * A synchronous gate stays synchronous so the memory adapter does not yield before
 * it writes. `clear` (and every non-governed command) returns `undefined`. Every
 * other answer, including a throw, refuses with `governance_required` and writes
 * nothing. The owning adapter may pass its own retry predicate. Only an error that
 * predicate accepts is rethrown; with no predicate every failure is refused.
 */
export function refuseGovernedDirectMutation(
	gate: GovernanceDirectGate | undefined,
	transaction: unknown,
	input: {
		readonly tenantId: string;
		readonly resourceId: string;
		readonly mutation: { readonly kind: string };
	},
	retryable?: (error: unknown) => boolean,
): ApplyMutationResult | Promise<ApplyMutationResult | undefined> | undefined {
	if (!gate || !GOVERNED_KINDS.has(input.mutation.kind)) return undefined;
	const refused: ApplyMutationResult = Object.freeze({
		status: "invalid",
		reason: "governance_required",
	});
	const propagate = (error: unknown): ApplyMutationResult => {
		let recognized = false;
		if (typeof retryable === "function") {
			try {
				recognized = retryable(error) === true;
			} catch {
				recognized = false;
			}
		}
		if (recognized) throw error;
		return refused;
	};
	let answer: GovernanceDirectAnswer | Promise<GovernanceDirectAnswer>;
	try {
		answer = gate.beforeMutation(transaction, {
			tenantId: input.tenantId,
			resourceId: input.resourceId,
			kind: input.mutation.kind,
		});
	} catch (error) {
		return propagate(error);
	}
	const decide = (value: unknown): ApplyMutationResult | undefined =>
		value === "clear" ? undefined : refused;
	if (isPromise(answer)) return answer.then(decide, propagate);
	return decide(answer);
}

/**
 * The frozen factory bridge for the duration of one `attachment.run`. Not retained on the
 * attachment. `forTenant` passes the bridge `createVersionedSharing` already registered.
 */
const factoryTransactionRuntime = new AsyncLocalStorage<VersionedTransactionRuntime | undefined>();

export function governanceRuntimeBinding(store: object | undefined) {
	const runtime = factoryTransactionRuntime.getStore();
	return runtime && runtime.policyStore === store
		? bindingOf(runtime.definitionResources)
		: undefined;
}

export type TransactionPolicyState = Pick<
	Parameters<VersionedTransactionRuntime["buildFromStoredState"]>[0],
	"pointer" | "version" | "tenantRoles"
>;

export function transactionGovernanceAccess(
	policyStore: object,
	tenantId: string,
	read: TransactionPolicyState,
	evaluatedAt: string,
) {
	const bridge = factoryTransactionRuntime.getStore();
	if (!bridge || bridge.policyStore !== policyStore) return undefined;
	const access = bridge.buildFromStoredState({
		tenantId,
		pointer: read.pointer,
		version: read.version,
		tenantRoles: read.tenantRoles,
		evaluatedAt,
	}).runtime.access;
	if (!inheritedInvitationsSafe(access.policy, access.resources, "tenant"))
		throw new TypeError("Inherited invitation authority conflicts with governance");
	return access;
}

export function transactionHierarchyRuntime(
	policyStore: object,
	tenantId: string,
	read: TransactionPolicyState,
	evaluatedAt: string,
): HierarchyReadRuntime | undefined {
	const access = transactionGovernanceAccess(policyStore, tenantId, read, evaluatedAt);
	return access && hierarchyReadRuntime(access);
}

/** Construction fails closed when the façade would not be the adapters' own store. */
export function assertGovernanceAttachment(
	resources: SharingResourceConfigurations,
	identity: object,
	attachment: GovernanceAttachment,
): void {
	if (!Number.isSafeInteger(attachment.requestTtlMs) || attachment.requestTtlMs < 1)
		throw new TypeError("governance requestTtlMs must be a positive safe integer");
	if (attachment.binding.identity !== identity)
		throw new TypeError("governance binding identity does not match the sharing identity");
	if (typeof attachment.run !== "function" || typeof attachment.gate?.beforeMutation !== "function")
		throw new TypeError("governance attachment is incomplete");
	const gates = new Set<GovernanceDirectGate>();
	let target = false;
	for (const configuration of Object.values(resources)) {
		const adapter = configuration.adapter;
		const gate = adapter.governanceGate;
		const binding = adapter.governanceBinding;
		if (
			binding === undefined ||
			!sameGovernanceBinding(binding, attachment.binding) ||
			gate === undefined ||
			typeof gate.beforeMutation !== "function"
		)
			throw new TypeError("governance attachment does not match the sharing adapter");
		if (gates.has(gate))
			throw new TypeError("governance attachment does not match the sharing adapter");
		gates.add(gate);
		if (gate === attachment.gate) target = true;
	}
	if (!target) throw new TypeError("governance attachment does not match the sharing adapter");
}

interface Work {
	readonly commit: boolean;
	readonly status: GovernancePublicStatus;
}

const keep = (status: GovernancePublicStatus): Work => ({ commit: true, status });
const drop = (status: GovernancePublicStatus): Work => ({ commit: false, status });

async function authorityNow(
	session: GovernanceSession,
	previous?: number,
): Promise<GovernanceFoundationClockReading> {
	const millis = await session.now();
	if (millis === "unavailable") return readGovernanceFoundationClock(() => undefined, previous);
	return readGovernanceFoundationClock(() => millis, previous);
}

function deadlineAt(now: number, ttl: number): number | undefined {
	if (!Number.isSafeInteger(now) || !Number.isSafeInteger(ttl) || ttl < 1) return undefined;
	const deadline = now + ttl;
	if (!validEpochMs(deadline) || deadline <= now) return undefined;
	return deadline;
}

function governancePayload(tenantId: string, command: GovernanceCommand): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		version: GOVERNANCE_FOUNDATION_PAYLOAD_VERSION,
		command: command.kind,
		tenantId,
		resource: command.resource,
		target: command.target,
		prior: command.prior,
	};
	if (command.kind === "grantRole" || command.kind === "changeRole") {
		payload.role = command.role;
		payload.expiresAt = command.expiresAt;
	} else if (command.kind === "transferOwnership") payload.formerOwner = command.formerOwner;
	return payload;
}

function isCommandKind(value: string): value is GovernanceFoundationCommandKind {
	return GOVERNED_KINDS.has(value);
}

/**
 * Canonical public request selector: gov1. + 32 lowercase hex chars of nonce +
 * . + 64 lowercase hex chars of namespace digest. 102 ASCII characters, inside
 * the 128-character opaque-id bound. The digest is a namespace over the nonce,
 * tenant and requester. It is not authorization and it is not an entropy check
 * when the handle is later presented.
 */
const GOVERNANCE_REQUEST_ID = /^gov1\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

function governanceRequestNamespaceDigest(
	nonce: string,
	tenantId: string,
	requester: { readonly type: string; readonly id: string },
): string {
	const field = (value: string) => `${value.length}:${value}`;
	const body = [nonce, tenantId, requester.type, requester.id].map(field).join("/");
	return createHash("sha256")
		.update(`rolebook.governance.request-id/1/${body}`, "utf8")
		.digest("hex");
}

function authenticatedNamespace(
	context: TenantContext,
): { readonly tenantId: string; readonly type: string; readonly id: string } | undefined {
	if (context === null || typeof context !== "object") return undefined;
	const tenantId = context.tenantId;
	const actor = context.actor;
	if (actor === null || typeof actor !== "object") return undefined;
	const type = actor.type;
	const id = actor.id;
	if (
		!governanceFoundationOpaqueId(tenantId) ||
		!governanceFoundationOpaqueId(type) ||
		!governanceFoundationOpaqueId(id)
	)
		return undefined;
	return { tenantId, type, id };
}

/** Syntactic public selector. A namespace digest is not checked and is not authority. */
function governanceRequestIdShape(value: unknown): value is string {
	return typeof value === "string" && GOVERNANCE_REQUEST_ID.test(value);
}

function sameNamespaceDigest(left: string, right: string): boolean {
	if (left.length !== right.length) return false;
	let mismatch = 0;
	for (let index = 0; index < left.length; index += 1)
		mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
	return mismatch === 0;
}

/**
 * malformed: not the canonical selector.
 * foreign: canonical, but not the namespace of this authenticated tenant and requester.
 * match: canonical and namespaced to this context. Not proof the caller may decide.
 */
function classifyGovernanceRequestId(
	value: unknown,
	context: TenantContext,
): "malformed" | "foreign" | "match" {
	if (!governanceRequestIdShape(value)) return "malformed";
	const parsed = GOVERNANCE_REQUEST_ID.exec(value);
	const namespace = authenticatedNamespace(context);
	const nonce = parsed?.[1];
	const bound = parsed?.[2];
	if (!nonce || !bound || !namespace) return "malformed";
	const digest = governanceRequestNamespaceDigest(nonce, namespace.tenantId, {
		type: namespace.type,
		id: namespace.id,
	});
	return sameNamespaceDigest(digest, bound) ? "match" : "foreign";
}

/**
 * Mint the opaque handle the caller keeps for request, retry, approve, reject,
 * cancel, apply and resolve. A 128-bit nonce plus a domain-separated SHA-256 over
 * that nonce, the authenticated tenant and the requester. The text does not contain
 * the principal. Shape and namespace are checked before the handle is returned.
 */
export function createGovernanceRequestId(context: TenantContext): string {
	const namespace = authenticatedNamespace(context);
	if (!namespace)
		throw new TypeError("governance request id requires an authenticated tenant context");
	const nonce = randomBytes(16).toString("hex");
	const digest = governanceRequestNamespaceDigest(nonce, namespace.tenantId, {
		type: namespace.type,
		id: namespace.id,
	});
	const requestId = `gov1.${nonce}.${digest}`;
	if (
		classifyGovernanceRequestId(requestId, context) !== "match" ||
		!governanceFoundationOpaqueId(requestId)
	)
		throw new TypeError("governance request id namespace check failed");
	return requestId;
}

/** Malformed commands are terminal. Missing resource or prior, or a wrong resource shape, is REFUSED. */
function capturedCommand(
	tenantId: string,
	command: GovernanceCommand,
):
	| {
			readonly payload: Record<string, unknown>;
			readonly captured: GovernanceFoundationRequest["payload"];
			readonly digest: string;
			readonly resourceId: string;
			readonly priorOwner: { readonly type: string; readonly id: string } | undefined;
	  }
	| undefined {
	try {
		if (command === null || typeof command !== "object") return undefined;
		const kind = command.kind;
		if (typeof kind !== "string" || !isCommandKind(kind)) return undefined;
		if (!governanceFoundationOpaqueId(command.requestId)) return undefined;
		const payload = governancePayload(tenantId, command);
		const captured = captureGovernanceFoundationPayload(payload);
		if (!captured.ok) return undefined;
		const resource = captured.payload.resource;
		if (resource.type.length === 0 || resource.id.length === 0 || resource.incarnation.length === 0)
			return undefined;
		const priorOwner =
			captured.payload.command === "transferOwnership" ? captured.payload.prior.owner : undefined;
		return {
			payload,
			captured: captured.payload,
			digest: captured.digest,
			resourceId: resource.id,
			priorOwner,
		};
	} catch {
		return undefined;
	}
}

async function disclosed(
	session: GovernanceSession,
	context: TenantContext,
	request: GovernanceFoundationRequest | undefined,
): Promise<GovernancePublicStatus | "open"> {
	const eligibility = await session.callerEligibility();
	if (eligibility === "unavailable") return "UNAVAILABLE";
	const relation = request
		? governanceFoundationCallerRelation(request, context.actor, context.tenantId)
		: "outsider";
	if (!request || relation === "outsider" || eligibility !== "eligible") return "UNKNOWN_REQUEST";
	return "open";
}

function shown(
	request: GovernanceFoundationRequest,
	context: TenantContext,
	eligibility: "eligible" | "ineligible" | "unavailable",
): GovernancePublicStatus {
	return governanceFoundationPublicStatus(
		request,
		governanceFoundationCallerRelation(request, context.actor, context.tenantId),
		eligibility,
	);
}

function sharingRolesFromCommand(command: GovernanceCommand): readonly string[] {
	if (command.kind === "grantRole") return [command.role];
	if (command.kind === "changeRole") return [command.role];
	if (command.kind === "revokeMember") return [];
	if (command.kind === "transferOwnership" && command.formerOwner.mode === "role")
		return [command.formerOwner.role];
	return [];
}

function sharingRolesFromPayload(
	payload: GovernanceFoundationRequest["payload"],
): readonly string[] {
	if (payload.command === "grantRole") return [payload.role];
	if (payload.command === "changeRole") return [payload.role];
	if (payload.command === "revokeMember") return [];
	if (payload.command === "transferOwnership" && payload.formerOwner.mode === "role")
		return [payload.formerOwner.role];
	return [];
}

function closedSharingRolesFromCommand(command: GovernanceCommand): readonly string[] {
	if (command.kind === "changeRole") return [command.role, command.prior.role];
	if (command.kind === "revokeMember") return [command.prior.role];
	return sharingRolesFromCommand(command);
}

function closedSharingRolesFromPayload(
	payload: GovernanceFoundationRequest["payload"],
): readonly string[] {
	if (payload.command === "changeRole") return [payload.role, payload.prior.role];
	if (payload.command === "revokeMember") return [payload.prior.role];
	return sharingRolesFromPayload(payload);
}

async function proveGovernanceFacts(
	session: GovernanceSession,
	query: GovernanceFactSourceQuery,
): Promise<"ok" | "unavailable"> {
	if (typeof session.factSources !== "function") return "unavailable";
	const sources = await session.factSources(query);
	if (sources === "unavailable") return "unavailable";
	return governanceCommandFactProof(sources, query.phase);
}

/** What `governance.listRequests()` needs beyond the attachment. Both parts are mandatory. */
export interface GovernedSharingListing {
	/** Seals `nextCursor`; from the instance's `listingCursorKey`. */
	readonly cursors: GovernanceRequestCursorSealer;
	/**
	 * The resource type's explicit `management.governanceInspect` permission, or undefined when the
	 * definition names none (then rule (c) grants nothing; `management.inspect` is never reused).
	 */
	readonly governanceInspect: (resourceType: string) => string | undefined;
	/** Wall clock for cursor expiry only; never for request state. Defaults to `Date.now`. */
	readonly clock?: () => number;
}

const LIST_STATUSES: ReadonlySet<string> = new Set(GOVERNANCE_FOUNDATION_PUBLIC_STATUSES);

interface CapturedListQuery {
	readonly cursor: string | undefined;
	readonly limit: number;
	readonly status: readonly GovernancePublicStatus[] | undefined;
	readonly resource: ResourceRef | undefined;
}

/** Copy the caller's query once. A malformed query throws `TypeError`; nothing is read. */
function captureListQuery(query: unknown): CapturedListQuery {
	if (query === undefined)
		return {
			cursor: undefined,
			limit: DEFAULT_GOVERNANCE_REQUEST_PAGE,
			status: undefined,
			resource: undefined,
		};
	if (query === null || typeof query !== "object" || Array.isArray(query))
		throw new TypeError("listRequests query must be an object");
	const source = query as Record<string, unknown>;
	for (const key of Object.keys(source))
		if (!["cursor", "limit", "status", "resource"].includes(key))
			throw new TypeError(`Unknown listRequests option: ${key}`);
	const cursor = source.cursor;
	if (cursor !== undefined && typeof cursor !== "string")
		throw new TypeError("listRequests cursor must be a string");
	const limit = source.limit ?? DEFAULT_GOVERNANCE_REQUEST_PAGE;
	if (
		typeof limit !== "number" ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_GOVERNANCE_REQUEST_PAGE
	)
		throw new TypeError(
			`listRequests limit must be an integer from 1 to ${MAX_GOVERNANCE_REQUEST_PAGE}`,
		);
	let status: GovernancePublicStatus[] | undefined;
	if (source.status !== undefined) {
		if (!Array.isArray(source.status) || source.status.length === 0)
			throw new TypeError("listRequests status must be a non-empty array of public statuses");
		status = [];
		for (const value of source.status as unknown[]) {
			if (typeof value !== "string" || !LIST_STATUSES.has(value))
				throw new TypeError("listRequests status must be a non-empty array of public statuses");
			if (!status.includes(value as GovernancePublicStatus))
				status.push(value as GovernancePublicStatus);
		}
	}
	let resource: ResourceRef | undefined;
	if (source.resource !== undefined) {
		const ref = source.resource as Record<string, unknown> | null;
		if (
			ref === null ||
			typeof ref !== "object" ||
			!governanceFoundationOpaqueId(ref.type) ||
			!governanceFoundationOpaqueId(ref.id)
		)
			throw new TypeError("listRequests resource must be a { type, id } reference");
		resource = Object.freeze({ type: ref.type as string, id: ref.id as string });
	}
	return { cursor, limit, status, resource };
}

function summaryOf(
	request: GovernanceFoundationRequest,
	status: GovernancePublicStatus,
	createdAt: number,
): GovernanceRequestSummary {
	return Object.freeze({
		requestId: request.requestId,
		commandKind: request.payload.command,
		resource: Object.freeze({
			type: request.payload.resource.type,
			id: request.payload.resource.id,
		}),
		status,
		createdAt,
		expiresAt: request.deadline,
		requester: Object.freeze({ type: request.requester.type, id: request.requester.id }),
		approvalCount: request.decisions.filter((decision) => decision.decision === "approve").length,
		threshold: request.threshold,
	});
}

export function createGovernedSharing(
	context: TenantContext,
	attachment: GovernanceAttachment,
	factoryRuntime: VersionedTransactionRuntime | undefined,
	listing: GovernedSharingListing,
): GovernedSharing {
	if (
		listing === null ||
		typeof listing !== "object" ||
		typeof listing.cursors?.seal !== "function" ||
		typeof listing.cursors.unseal !== "function" ||
		typeof listing.governanceInspect !== "function"
	)
		throw new TypeError("governed sharing requires a request cursor sealer");
	const wallClock = listing.clock ?? Date.now;
	const run = (work: (session: GovernanceSession) => Promise<Work>) => {
		const attempt = () =>
			attachment.run(context, async (session) => {
				const outcome = await work(session);
				return { commit: outcome.commit, result: outcome.status };
			});
		return factoryTransactionRuntime.run(factoryRuntime, attempt);
	};

	const answer = async (
		work: (session: GovernanceSession) => Promise<Work>,
	): Promise<GovernancePublicResult> => {
		try {
			return publicResult(await run(work));
		} catch {
			return publicResult("UNAVAILABLE");
		}
	};

	const request = (command: GovernanceCommand) =>
		answer(async (session) => {
			const eligibility = await session.callerEligibility();
			if (eligibility === "unavailable") return drop("UNAVAILABLE");
			if (eligibility !== "eligible") return drop("UNKNOWN_REQUEST");
			let selector: "malformed" | "foreign" | "match" = "malformed";
			try {
				const requestId =
					command === null || typeof command !== "object" ? undefined : command.requestId;
				selector = classifyGovernanceRequestId(requestId, context);
			} catch {
				return drop("REFUSED");
			}
			// Malformed selectors are REFUSED. A well-formed selector from another
			// requester or tenant is UNKNOWN_REQUEST and creates nothing, even when
			// no row exists yet. Ineligible callers already returned above.
			if (selector === "foreign") return drop("UNKNOWN_REQUEST");
			if (selector !== "match") return drop("REFUSED");
			const captured = capturedCommand(context.tenantId, command);
			if (!captured) return drop("REFUSED");
			const epoch = await session.restoreEpoch();
			if (epoch === "pending" || epoch === "unavailable") return drop("UNAVAILABLE");
			const existing = await session.load(command.requestId);
			if (existing === "unreadable") return drop("UNAVAILABLE");
			if (existing !== "absent") {
				const relation = governanceFoundationCallerRelation(
					existing.request,
					context.actor,
					context.tenantId,
				);
				if (relation === "outsider" || existing.request.tenantId !== context.tenantId)
					return drop("UNKNOWN_REQUEST");
				if (existing.request.payloadDigest !== captured.digest) return drop("REFUSED");
				return drop(shown(existing.request, context, eligibility));
			}
			if (command.kind === "transferOwnership" && session.ownershipTransferRefused)
				return drop("REFUSED");
			const rule = await session.governingRule(
				context.tenantId,
				captured.resourceId,
				command.kind,
				command.resource.type,
				closedSharingRolesFromCommand(command),
				sharingRolesFromCommand(command),
			);
			if (rule === "unavailable") return drop("UNAVAILABLE");
			if (rule === "clear") return drop("REFUSED");
			const now = await authorityNow(session);
			if (!now.ok) return drop("UNAVAILABLE");
			// A membership expiry must lie in the future, as on the direct path
			// (`MEMBERSHIP_EXPIRY_INVALID`). Judged from the caller's own command and the clock only,
			// so the answer says nothing about the resource.
			if (!governanceMembershipExpiryLive(captured.captured, now.now)) return drop("REFUSED");
			const deadline = deadlineAt(now.now, attachment.requestTtlMs);
			if (deadline === undefined) return drop("UNAVAILABLE");
			const executionKey = governanceFoundationExecutionKey(context.tenantId, command.requestId);
			if (executionKey === command.requestId) return drop("REFUSED");
			const proved = await proveGovernanceFacts(session, {
				tenantId: context.tenantId,
				resourceType: command.resource.type,
				resourceId: captured.resourceId,
				command: command.kind,
				sharingRoles: closedSharingRolesFromCommand(command),
				fieldSharingRoles: sharingRolesFromCommand(command),
				phase: "request",
			});
			if (proved !== "ok") return drop("UNAVAILABLE");
			const fields: {
				tenantId: string;
				requestId: string;
				executionKey: string;
				requester: GovernanceFoundationRef;
				payload: Record<string, unknown>;
				policyRolePair: {
					policyRevision: string;
					tenantRoleRevision: string;
					governanceRuleId: string;
					governanceRuleRevision: string;
				};
				threshold: number;
				deadline: number;
				restoreEpoch: string;
				ownerAuthorization?: {
					now: GovernanceFoundationClockReading;
					eligibility: "eligible" | "ineligible" | "unavailable";
					guards: Readonly<Record<string, unknown>>;
				};
			} = {
				tenantId: context.tenantId,
				requestId: command.requestId,
				executionKey,
				requester: { type: context.actor.type, id: context.actor.id },
				payload: captured.payload,
				policyRolePair: {
					policyRevision: rule.policyRevision,
					tenantRoleRevision: rule.tenantRoleRevision,
					governanceRuleId: rule.governanceRuleId,
					governanceRuleRevision: rule.governanceRuleRevision,
				},
				threshold: rule.threshold,
				deadline,
				restoreEpoch: epoch,
			};
			if (
				command.kind === "transferOwnership" &&
				captured.priorOwner?.type === context.actor.type &&
				captured.priorOwner.id === context.actor.id
			) {
				const guards = await session.ownerTransferGuards();
				if (guards === "unavailable") return drop("UNAVAILABLE");
				fields.ownerAuthorization = { now, eligibility: guards.eligibility, guards: guards.guards };
			}
			const created = createGovernanceFoundationRequest(fields);
			if (!created.ok)
				return drop(created.disposition === "unavailable" ? "UNAVAILABLE" : "REFUSED");
			const saved = await session.save(created.request, EMPTY_GOVERNANCE_FOUNDATION_LEDGER);
			if (saved !== "ok") return drop("UNAVAILABLE");
			return keep("PENDING");
		});

	const admitRecorded = async (
		session: GovernanceSession,
		provisional: GovernanceFoundationRequest,
	): Promise<"qualified" | "unqualified" | "unconfirmed" | "unavailable"> => {
		const proved = await proveGovernanceFacts(session, {
			tenantId: provisional.tenantId,
			resourceType: provisional.payload.resource.type,
			resourceId: provisional.payload.resource.id,
			command: provisional.payload.command,
			sharingRoles: closedSharingRolesFromPayload(provisional.payload),
			fieldSharingRoles: sharingRolesFromPayload(provisional.payload),
		});
		if (proved !== "ok") return "unavailable";
		const evidence = await session.sealEvidence(provisional);
		if (evidence === "unavailable") return "unavailable";
		const standing = governanceFoundationDecisionAdmission(provisional, evidence, context.actor);
		// A caller whose standing subject-only evidence cannot confirm, because it cannot see the
		// caller's teams: it is not counted, and answering it differently from an unknown request
		// would reveal the request.
		if (standing === "unavailable" && governanceEvidenceUnconfirmed(evidence, context.actor))
			return "unconfirmed";
		return standing;
	};

	/**
	 * Unavailable admission for a decider, unless the locked view reads no live incarnation or a
	 * different incarnation of the resource. Nobody has standing on a missing or stale incarnation,
	 * so such a decider is answered exactly as one without standing on an existing resource: as for
	 * an unknown request.
	 */
	const unadmitted = async (
		session: GovernanceSession,
		request: GovernanceFoundationRequest,
	): Promise<Work> => {
		if (typeof session.terminalEvidence !== "function") return drop("UNAVAILABLE");
		const terminal = await session.terminalEvidence(request);
		if (terminal === "unavailable") return drop("UNAVAILABLE");
		if (terminal.current === "absent") return drop("UNKNOWN_REQUEST");
		if (
			terminal.current !== "unavailable" &&
			terminal.current !== null &&
			typeof terminal.current === "object" &&
			!Array.isArray(terminal.current) &&
			Object.hasOwn(terminal.current, "incarnation") &&
			typeof terminal.current.incarnation === "string" &&
			terminal.current.incarnation !== request.payload.resource.incarnation
		)
			return drop("UNKNOWN_REQUEST");
		return drop("UNAVAILABLE");
	};

	const decide = (requestId: string, decision: "approve" | "reject") =>
		answer(async (session) => {
			// Shape only. The handle is namespaced to the requester who minted it, so an
			// approver is not required to match that namespace. A non-selector records nothing.
			if (!governanceRequestIdShape(requestId)) return drop("UNKNOWN_REQUEST");
			const eligibility = await session.callerEligibility();
			if (eligibility === "unavailable") return drop("UNAVAILABLE");
			const loaded = await session.load(requestId);
			if (loaded === "unreadable") return drop("UNAVAILABLE");
			if (loaded === "absent" || eligibility !== "eligible") return drop("UNKNOWN_REQUEST");
			const request = loaded.request;
			if (request.tenantId !== context.tenantId || request.requestId !== requestId)
				return drop("UNKNOWN_REQUEST");
			if (request.state !== "open") return drop(shown(request, context, eligibility));
			const closure = await session.callerClosure();
			if (closure === "unavailable") return drop("UNAVAILABLE");
			const now = await authorityNow(session, governanceFoundationAttemptObservation(request));
			if (!now.ok) return drop("UNAVAILABLE");
			const recorded = recordGovernanceFoundationDecision(request, {
				expectedRevision: request.revision,
				approver: context.actor,
				decision,
				payloadDigest: request.payloadDigest,
				policyRolePair: request.policyRolePair,
				principalClosure: closure,
				now,
			});
			if (!recorded.ok) {
				if (recorded.reason === "revision_conflict" || recorded.reason === "unavailable")
					return drop("UNAVAILABLE");
				if (
					recorded.reason === "duplicate_approver" ||
					recorded.reason === "not_open" ||
					recorded.reason === "requester_cannot_decide"
				) {
					const eligibility = await session.callerEligibility();
					return drop(shown(request, context, eligibility));
				}
				if (recorded.reason !== "decision_limit") return drop("REFUSED");
				// Full record list. Qualify before a distinct refusal so an outsider cannot
				// tell a full request from an unknown selector. The probe is not saved.
				const probe = recordGovernanceFoundationDecision(
					Object.freeze({ ...request, decisions: Object.freeze([]) }),
					{
						expectedRevision: request.revision,
						approver: context.actor,
						decision,
						payloadDigest: request.payloadDigest,
						policyRolePair: request.policyRolePair,
						principalClosure: closure,
						now,
					},
				);
				if (!probe.ok) return drop("UNAVAILABLE");
				const limited = await admitRecorded(session, probe.request);
				if (limited === "unavailable") return unadmitted(session, request);
				if (limited !== "qualified") return drop("UNKNOWN_REQUEST");
				return drop("REFUSED");
			}
			const admitted = await admitRecorded(session, recorded.request);
			if (admitted === "unavailable") return unadmitted(session, request);
			if (admitted !== "qualified") return drop("UNKNOWN_REQUEST");
			const saved = await session.save(recorded.request, loaded.ledger);
			if (saved !== "ok") return drop("UNAVAILABLE");
			return keep(shown(recorded.request, context, eligibility));
		});

	const settle = async (
		session: GovernanceSession,
		loaded: {
			readonly request: GovernanceFoundationRequest;
			readonly ledger: GovernanceFoundationOutcomeLedger;
		},
	): Promise<Work> => {
		const epoch = await session.restoreEpoch();
		const now = await authorityNow(session, governanceFoundationAttemptObservation(loaded.request));
		if (!now.ok) return drop("UNAVAILABLE");
		const eligibility = await session.callerEligibility();
		const resolved = resolveGovernanceFoundationRequest({
			externalEpoch: epoch,
			request: loaded.request,
			ledger: loaded.ledger,
			caller: context.actor,
			callerTenantId: context.tenantId,
			callerEligibility: eligibility,
			now,
		});
		if (resolved.request === loaded.request && resolved.ledger === loaded.ledger)
			return drop(resolved.status);
		if (!resolved.request) return drop(resolved.status);
		const saved = await session.save(resolved.request, resolved.ledger);
		if (saved !== "ok") return drop("UNAVAILABLE");
		return keep(resolved.status);
	};

	const finishEffect = async (
		session: GovernanceSession,
		loaded: {
			readonly request: GovernanceFoundationRequest;
			readonly ledger: GovernanceFoundationOutcomeLedger;
		},
		sealed: GovernanceFoundationRequest,
		epoch: string,
		countedApprovers: readonly GovernanceFoundationRef[],
		reliedAuthorityExpiries?: readonly number[],
	): Promise<Work> => {
		if (sealed.state !== "sealed" || !sealed.execution) return drop("UNAVAILABLE");
		if (sealed.execution.executionKey === sealed.requestId) return drop("UNAVAILABLE");
		const standing = governanceFoundationConsentStanding(sealed);
		const refuseConsent = async (): Promise<Work> => {
			const invalidated = invalidateGovernanceFoundationOwnerConsent(
				sealed,
				"OWNER_CONSENT_MISMATCH",
			);
			const refused =
				invalidated.status === "invalidated"
					? invalidated.request
					: invalidated.status === "already_invalidated"
						? Object.freeze({
								...sealed,
								state: "refused" as const,
								refusal: "OWNER_CONSENT_MISMATCH" as const,
								revision: sealed.revision + 1,
							})
						: undefined;
			if (refused === undefined) return drop("UNAVAILABLE");
			const saved = await session.save(refused, loaded.ledger);
			if (saved !== "ok") return drop("UNAVAILABLE");
			return keep("REFUSED");
		};
		if (standing === "mismatch") return refuseConsent();
		if (standing === "missing_or_stray") return drop("UNAVAILABLE");
		// A grant or change whose membership expiry has passed can never apply: it is refused
		// terminally rather than committing an already-expired membership.
		const refuseLapsed = async (): Promise<Work> => {
			const refused = Object.freeze({
				...sealed,
				state: "refused" as const,
				refusal: "INVALID_REQUEST" as const,
				revision: sealed.revision + 1,
			});
			const saved = await session.save(refused, loaded.ledger);
			if (saved !== "ok") return drop("UNAVAILABLE");
			return keep("REFUSED");
		};
		const now = await authorityNow(session, governanceFoundationAttemptObservation(sealed));
		if (!now.ok) return drop("UNAVAILABLE");
		if (governanceFoundationDeadlineDecision(sealed.deadline, now.now) === "expired")
			return settle(session, { request: sealed, ledger: loaded.ledger });
		const admitted = admitGovernanceFoundationRestore({
			tenantId: context.tenantId,
			externalEpoch: epoch,
		});
		if (!admitted.ok) return drop("UNAVAILABLE");
		const found = lookupGovernanceFoundationOutcome(admitted.admission, sealed, loaded.ledger);
		if (!found.ok) return drop("UNAVAILABLE");
		if (found.outcome) {
			if (
				found.outcome.requestId !== sealed.requestId ||
				found.outcome.payloadDigest !== sealed.payloadDigest
			)
				return drop("UNAVAILABLE");
			const state: "applied" | "void" = found.outcome.kind === "receipt" ? "applied" : "void";
			const status = state === "applied" ? "APPLIED" : "VOID";
			const synced = Object.freeze({ ...sealed, state, revision: sealed.revision + 1 });
			const saved = await session.save(synced, loaded.ledger);
			if (saved !== "ok") return drop("UNAVAILABLE");
			return keep(status);
		}
		// After the stored-outcome replay, so an attempt that already applied stays APPLIED.
		if (!governanceMembershipExpiryLive(sealed.payload, now.now)) return refuseLapsed();
		const recoveryOwner = governanceRecoveryOwner(loaded.request);
		const effect = await session.commitEffect(
			sealed,
			countedApprovers,
			reliedAuthorityExpiries,
			recoveryOwner,
		);
		if (effect !== "applied") return drop("UNAVAILABLE");
		// The pre-effect reading must not authorize the receipt: the seal clock is read again
		// after the effect is staged. A miss, regression, or deadline that is no longer strictly
		// ahead drops the whole transaction, including any staged effect. Invalid consent is
		// refused only before that stage.
		const sealedAt = await authorityNow(session, now.now);
		if (!sealedAt.ok) return drop("UNAVAILABLE");
		// The membership must still be live at the receipt instant too; otherwise the whole
		// transaction, staged effect included, is dropped.
		if (!governanceMembershipExpiryLive(sealed.payload, sealedAt.now)) return drop("UNAVAILABLE");
		if (
			reliedAuthorityExpiries?.some(
				(expiry) => !validEpochMs(expiry) || expiry < 0 || sealedAt.now >= expiry,
			)
		)
			return drop("UNAVAILABLE");
		const receipt = recordGovernanceFoundationReceipt({
			admission: admitted.admission,
			request: sealed,
			ledger: loaded.ledger,
			now: sealedAt,
		});
		if (!receipt.ok) return drop("UNAVAILABLE");
		const saved = await session.save(receipt.request, receipt.ledger);
		if (saved !== "ok") return drop("UNAVAILABLE");
		return keep("APPLIED");
	};

	const listRequests = async (
		query?: GovernanceRequestListQuery,
	): Promise<GovernanceRequestPageResult> => {
		const captured = captureListQuery(query);
		const namespace = authenticatedNamespace(context);
		if (!namespace) return Object.freeze({ status: "UNAVAILABLE" });
		const scope: GovernanceRequestCursorScope = {
			tenantId: namespace.tenantId,
			actor: { type: namespace.type, id: namespace.id },
			...(captured.status ? { status: captured.status } : {}),
			...(captured.resource ? { resource: captured.resource } : {}),
		};
		// The cursor is opened before any transaction: a tampered, foreign or expired one throws
		// `InvalidCursorError` and reads nothing.
		const after =
			captured.cursor === undefined
				? undefined
				: listing.cursors.unseal(captured.cursor, scope, wallClock());
		const unavailable: GovernanceRequestPageResult = Object.freeze({ status: "UNAVAILABLE" });
		const empty: GovernanceRequestPageResult = Object.freeze({
			status: "OK",
			items: Object.freeze([]),
			nextCursor: null,
			exhausted: true,
		});
		try {
			return await factoryTransactionRuntime.run(factoryRuntime, () =>
				attachment.run<GovernanceRequestPageResult>(
					context,
					async (session) => {
						// 1. Admission. Hierarchy admission ran when the attachment opened this transaction;
						// restore admission is next. Both precede every governance row read.
						const epoch = await session.restoreEpoch();
						if (epoch === "pending" || epoch === "unavailable")
							return { commit: false, result: unavailable };
						if (typeof session.scanRequestIds !== "function")
							return { commit: false, result: unavailable };
						// 2. Current tenant eligibility in this snapshot. History never bypasses it.
						const eligibility = await session.callerEligibility();
						if (eligibility === "unavailable") return { commit: false, result: unavailable };
						if (eligibility !== "eligible") return { commit: false, result: empty };
						// 3. Authorize each request before the status filter and the limit.
						const inspect = new Map<string, "allowed" | "denied" | "unavailable">();
						const inspectable = async (request: GovernanceFoundationRequest) => {
							const resource = request.payload.resource;
							const permission = listing.governanceInspect(resource.type);
							if (permission === undefined || typeof session.governanceInspect !== "function")
								return false;
							const key = JSON.stringify([resource.type, resource.id, permission]);
							let decision = inspect.get(key);
							if (decision === undefined) {
								decision = await session.governanceInspect(
									{ type: resource.type, id: resource.id },
									permission,
								);
								inspect.set(key, decision);
							}
							return decision === "allowed";
						};
						const items: GovernanceRequestSummary[] = [];
						let position = after;
						let scanned = 0;
						let exhausted = false;
						while (items.length < captured.limit && scanned < MAX_GOVERNANCE_REQUEST_SCAN) {
							const batch = await session.scanRequestIds({
								...(position === undefined ? {} : { after: position }),
								limit: Math.min(
									GOVERNANCE_REQUEST_SCAN_BATCH,
									MAX_GOVERNANCE_REQUEST_SCAN - scanned,
								),
								...(captured.resource ? { resource: captured.resource } : {}),
							});
							if (batch === "unavailable") return { commit: false, result: unavailable };
							let stopped = false;
							for (const requestId of batch.requestIds) {
								if (
									!governanceFoundationOpaqueId(requestId) ||
									(position !== undefined && !(requestId > position))
								)
									return { commit: false, result: unavailable };
								position = requestId;
								scanned += 1;
								const loaded = await session.load(requestId);
								if (loaded === "unreadable") return { commit: false, result: unavailable };
								if (loaded !== "absent") {
									const request = loaded.request;
									if (
										request.tenantId === context.tenantId &&
										request.requestId === requestId &&
										(captured.resource === undefined ||
											(request.payload.resource.type === captured.resource.type &&
												request.payload.resource.id === captured.resource.id))
									) {
										const relation = governanceFoundationCallerRelation(
											request,
											context.actor,
											context.tenantId,
										);
										const visible = relation !== "outsider" || (await inspectable(request));
										if (visible) {
											const status = governanceFoundationPublicStatus(
												request,
												relation === "outsider" ? "approver_of_record" : relation,
												eligibility,
											);
											if (captured.status === undefined || captured.status.includes(status))
												items.push(
													summaryOf(
														request,
														status,
														// A store that keeps no creation instant: the deadline less this
														// attachment's request lifetime, the instant it was computed from.
														loaded.createdAt ??
															Math.max(0, request.deadline - attachment.requestTtlMs),
													),
												);
										}
									}
								}
								if (items.length >= captured.limit) {
									stopped = true;
									break;
								}
							}
							if (stopped) {
								// More may follow the last returned request; only the next scan can say.
								exhausted = false;
								break;
							}
							if (batch.exhausted) {
								exhausted = true;
								break;
							}
							if (batch.requestIds.length === 0) return { commit: false, result: unavailable };
						}
						const nextCursor =
							exhausted || position === undefined
								? null
								: listing.cursors.seal(position, scope, wallClock());
						return {
							commit: false,
							result: Object.freeze({
								status: "OK" as const,
								items: Object.freeze(items),
								nextCursor,
								exhausted,
							}),
						};
					},
					{ readOnly: true },
				),
			);
		} catch {
			return unavailable;
		}
	};

	return Object.freeze({
		listRequests,
		request,
		approve: (requestId: string) => decide(requestId, "approve"),
		reject: (requestId: string) => decide(requestId, "reject"),
		cancel: (requestId: string) =>
			answer(async (session) => {
				if (!governanceRequestIdShape(requestId)) return drop("UNKNOWN_REQUEST");
				const loaded = await session.load(requestId);
				if (loaded === "unreadable") return drop("UNAVAILABLE");
				const request = loaded === "absent" ? undefined : loaded.request;
				const gate = await disclosed(session, context, request);
				if (
					gate !== "open" ||
					!request ||
					loaded === "absent" ||
					request.tenantId !== context.tenantId ||
					request.requestId !== requestId
				)
					return drop(gate === "open" ? "UNKNOWN_REQUEST" : gate);
				const relation = governanceFoundationCallerRelation(
					request,
					context.actor,
					context.tenantId,
				);
				if (relation !== "requester") return drop("UNKNOWN_REQUEST");
				const cancelled = cancelGovernanceFoundationRequest(request, {
					expectedRevision: request.revision,
					caller: context.actor,
				});
				if (!cancelled.ok) {
					const eligibility = await session.callerEligibility();
					if (cancelled.reason === "revision_conflict" || cancelled.reason === "unavailable")
						return drop("UNAVAILABLE");
					return drop(shown(request, context, eligibility));
				}
				const saved = await session.save(cancelled.request, loaded.ledger);
				if (saved !== "ok") return drop("UNAVAILABLE");
				return keep("REFUSED");
			}),
		resolve: (requestId: string) =>
			answer(async (session) => {
				if (!governanceRequestIdShape(requestId)) return drop("UNKNOWN_REQUEST");
				const eligibility = await session.callerEligibility();
				if (eligibility === "unavailable") return drop("UNAVAILABLE");
				const loaded = await session.load(requestId);
				if (loaded === "unreadable") return drop("UNAVAILABLE");
				if (
					loaded === "absent" ||
					loaded.request.requestId !== requestId ||
					loaded.request.tenantId !== context.tenantId
				)
					return drop("UNKNOWN_REQUEST");
				return settle(session, loaded);
			}),
		apply: (requestId: string) =>
			answer(async (session) => {
				if (!governanceRequestIdShape(requestId)) return drop("UNKNOWN_REQUEST");
				const epoch = await session.restoreEpoch();
				if (epoch === "pending" || epoch === "unavailable") return drop("UNAVAILABLE");
				const loaded = await session.load(requestId);
				if (loaded === "unreadable") return drop("UNAVAILABLE");
				const request = loaded === "absent" ? undefined : loaded.request;
				const gate = await disclosed(session, context, request);
				if (
					gate !== "open" ||
					!request ||
					loaded === "absent" ||
					request.tenantId !== context.tenantId ||
					request.requestId !== requestId
				)
					return drop(gate === "open" ? "UNKNOWN_REQUEST" : gate);
				if (request.state === "applied") return drop("APPLIED");
				if (
					(request.state === "open" || request.state === "sealed") &&
					request.payload.command === "transferOwnership" &&
					session.ownershipTransferRefused
				) {
					const restored = admitGovernanceFoundationRestore({
						tenantId: context.tenantId,
						externalEpoch: epoch,
					});
					if (!restored.ok) return drop("UNAVAILABLE");
					const prior = lookupGovernanceFoundationOutcome(
						restored.admission,
						request,
						loaded.ledger,
					);
					if (!prior.ok) return drop("UNAVAILABLE");
					if (prior.outcome) return settle(session, loaded);
					const now = await authorityNow(session, governanceFoundationAttemptObservation(request));
					if (!now.ok) return drop("UNAVAILABLE");
					if (governanceFoundationDeadlineDecision(request.deadline, now.now) === "expired")
						return settle(session, loaded);
					const refused = Object.freeze({
						...request,
						state: "refused" as const,
						refusal: "NOT_GRANTED" as const,
						revision: request.revision + 1,
					});
					return (await session.save(refused, loaded.ledger)) === "ok"
						? keep("REFUSED")
						: drop("UNAVAILABLE");
				}

				if ((request.state === "open" || request.state === "sealed") && session.terminalEvidence) {
					const terminal = await session.terminalEvidence(request);
					if (terminal === "unavailable") return drop("UNAVAILABLE");
					const decision =
						request.state === "open"
							? evaluateGovernanceFoundationSeal(request, terminal)
							: reacquireGovernanceFoundationSealedAttempt(request, terminal);
					if (decision.kind === "expired") return settle(session, loaded);
					if (decision.kind === "refuse") {
						const transition =
							request.state === "open"
								? applyGovernanceFoundationSealDecision(request, decision, request.revision)
								: applyGovernanceFoundationReacquisition(request, decision, request.revision);
						if (!transition.ok) return drop("UNAVAILABLE");
						const saved = await session.save(transition.request, loaded.ledger);
						return saved === "ok" ? keep("REFUSED") : drop("UNAVAILABLE");
					}
				}

				if (request.state === "sealed") {
					const proved = await proveGovernanceFacts(session, {
						tenantId: request.tenantId,
						resourceType: request.payload.resource.type,
						resourceId: request.payload.resource.id,
						command: request.payload.command,
						sharingRoles: closedSharingRolesFromPayload(request.payload),
						fieldSharingRoles: sharingRolesFromPayload(request.payload),
					});
					if (proved !== "ok") return drop("UNAVAILABLE");
					const evidence = await session.sealEvidence(request);
					if (evidence === "unavailable") return drop("UNAVAILABLE");
					const decision = reacquireGovernanceFoundationSealedAttempt(request, evidence);
					if (decision.kind === "expired") return settle(session, loaded);
					if (decision.kind === "unavailable") return drop("UNAVAILABLE");
					if (decision.kind === "pending") return drop("PENDING");
					if (decision.kind === "reject" || decision.kind === "refuse") {
						const transition = applyGovernanceFoundationReacquisition(
							request,
							decision,
							request.revision,
						);
						if (!transition.ok) return drop("UNAVAILABLE");
						const saved = await session.save(transition.request, loaded.ledger);
						if (saved !== "ok") return drop("UNAVAILABLE");
						return keep(decision.kind === "reject" ? "REJECTED" : "REFUSED");
					}
					if (decision.kind !== "seal") return drop("UNAVAILABLE");
					const confirmed = applyGovernanceFoundationReacquisition(
						request,
						decision,
						request.revision,
					);
					if (!confirmed.ok) return drop("UNAVAILABLE");
					// A stored receipt or void is the same attempt. Adopt it before inheritance
					// admission, which can refuse a fresh effect.
					const restored = admitGovernanceFoundationRestore({
						tenantId: context.tenantId,
						externalEpoch: epoch,
					});
					if (restored.ok) {
						const found = lookupGovernanceFoundationOutcome(
							restored.admission,
							request,
							loaded.ledger,
						);
						if (found.ok && found.outcome)
							return finishEffect(
								session,
								loaded,
								confirmed.request,
								epoch,
								decision.countedApprovers,
								evidence.expiries,
							);
					}
					const admission = governanceAdmitInheritance(request, decision);
					if (admission === "pending") return drop("PENDING");
					if (admission === "unavailable") return drop("UNAVAILABLE");
					if (admission !== "ok") {
						const refused = Object.freeze({
							...confirmed.request,
							state: "refused" as const,
							refusal: admission.code,
							revision: confirmed.request.revision + 1,
						});
						const saved = await session.save(refused, loaded.ledger);
						if (saved !== "ok") return drop("UNAVAILABLE");
						return keep("REFUSED");
					}
					return finishEffect(
						session,
						loaded,
						confirmed.request,
						epoch,
						decision.countedApprovers,
						evidence.expiries,
					);
				}
				if (request.state !== "open") return settle(session, loaded);
				// Classify immutable terminal fences from the locked current evidence
				// before role-bound proof gates. A stale prior or policy-pair mutation
				// must close the request, not degrade to retryable unavailable because a
				// role mapping was concurrently removed.
				const evidence = await session.sealEvidence(request);
				if (evidence === "unavailable") return drop("UNAVAILABLE");
				const decision = evaluateGovernanceFoundationSeal(request, evidence);
				if (decision.kind === "refuse" || decision.kind === "reject") {
					const transition = applyGovernanceFoundationSealDecision(
						request,
						decision,
						request.revision,
					);
					if (!transition.ok) return drop("UNAVAILABLE");
					const saved = await session.save(transition.request, loaded.ledger);
					if (saved !== "ok") return drop("UNAVAILABLE");
					return keep(decision.kind === "reject" ? "REJECTED" : "REFUSED");
				}
				const proved = await proveGovernanceFacts(session, {
					tenantId: request.tenantId,
					resourceType: request.payload.resource.type,
					resourceId: request.payload.resource.id,
					command: request.payload.command,
					sharingRoles: closedSharingRolesFromPayload(request.payload),
					fieldSharingRoles: sharingRolesFromPayload(request.payload),
				});
				if (proved !== "ok") return drop("UNAVAILABLE");
				if (decision.kind === "pending") return drop("PENDING");
				if (decision.kind === "unavailable") return drop("UNAVAILABLE");
				if (decision.kind === "expired") return settle(session, loaded);
				if (decision.kind === "seal") {
					const admission = governanceAdmitInheritance(request, decision);
					if (admission === "pending") return drop("PENDING");
					if (admission === "unavailable") return drop("UNAVAILABLE");
					if (admission !== "ok") {
						const refused = refuseGovernanceFoundationOpenRequest(
							request,
							request.revision,
							admission.code,
						);
						if (!refused.ok) return drop("UNAVAILABLE");
						const saved = await session.save(refused.request, loaded.ledger);
						if (saved !== "ok") return drop("UNAVAILABLE");
						return keep("REFUSED");
					}
				}
				const transition = applyGovernanceFoundationSealDecision(
					request,
					decision,
					request.revision,
				);
				if (!transition.ok) return drop("UNAVAILABLE");
				if (decision.kind !== "seal") return drop("UNAVAILABLE");
				return finishEffect(
					session,
					loaded,
					transition.request,
					epoch,
					decision.countedApprovers,
					evidence.expiries,
				);
			}),
	});
}
