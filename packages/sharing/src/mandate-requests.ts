/**
 * Mandate requests (`@rolebook/sharing/mandate-requests`): an agent whose action was refused asks
 * the owner of its run for a new mandate, and the owner decides.
 *
 * A request is untrusted data. It holds no authority, and neither its acknowledgement nor the
 * advice to file one depends on why the action was refused. Approval issues a new root grant as the
 * owner, after a check of the owner's current access, in the transaction that settles the request.
 */
import { randomUUID } from "node:crypto";
import { createAuthorizer, definePolicy, type ResourceRef } from "@rolebook/core";
import {
	captureOwner,
	captureVerifiedRun,
	closed,
	createRunCore,
	isRunOperation,
	requireRunGrant,
	RunRollback,
	sameRef,
} from "./agent-run-core.js";
import { mandateRequestKey } from "./agent-run-key.js";
import type {
	AgentRunAuthority,
	AgentRunFailureCode,
	AgentRunOperation,
	AgentRunRef,
	VerifiedRun,
} from "./agent-runs.js";
import { validOpaqueId } from "./commands.js";
import {
	subjectPartyOutcome,
	type DelegationAnchor,
	type DelegationGrantRecord,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import { captureFrozenResource, capturePartyBinding } from "./delegated-check.js";
import type { CheckFacts, IssueFacts } from "./delegated-dispatch.js";
import { expiryFailure, type DelegatedExpiryEvidence } from "./delegated-expiry.js";
import {
	agentRunRootIssuer,
	agentRunRootPreview,
	grantFactRegistry,
	type DelegationGrantSession,
} from "./delegated-grant-service.js";
import { concreteField, concretePermission } from "./delegated-grants.js";
import {
	DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES,
	durableContextHasRequiredPrefixes,
	sessionFactFree,
} from "./delegation-fact-registry.js";
import {
	captureProposal,
	decodeMandateRequestRow,
	proposalMandate,
	type CapturedProposal,
	type MandateRequestRecord,
	type MandateRequestSession,
	type MandateRequestStore,
	type ProposedMandate,
} from "./mandate-request-store.js";
import type { TenantContext } from "./types.js";

export type {
	MandateRequestPageQuery,
	MandateRequestRow,
	MandateRequestRunScope,
	MandateRequestSession,
	MandateRequestState,
	MandateRequestStore,
	ProposedMandate,
} from "./mandate-request-store.js";
export { createMemoryMandateRequestStore } from "./memory-mandate-request-store.js";

/** What an agent may do after its action did not succeed. */
export type AgentNextAction = "stop" | "request_mandate" | "retry_later";

/** The failed action as the server knows it. It has no target, so the advice cannot depend on one. */
export interface FailedAction {
	readonly code: AgentRunFailureCode | "OUTCOME_VOID";
	readonly profile: AgentRunOperation["profile"];
	readonly permission: string;
	/** The exact fields of the action. Omit it for an action on the whole resource. */
	readonly fields?: readonly string[];
	/** How many times the agent has tried this action, starting at 1. */
	readonly attempt: number;
}

/** The fixed set of mandates agents may ask for. Everything else is refused. */
export interface MandateRequestCatalog {
	/** `fields` lists the most one operation can ask for; a request may ask for less. */
	readonly operations: readonly AgentRunOperation[];
	/** `self`: exactly the requested resource. `descendants`: also everything below it. */
	readonly anchors: readonly DelegationAnchor["appliesTo"][];
	/** The longest lifetime, in milliseconds, of a run that a request can start. */
	readonly maxRunTtlMs: number;
}

/** The same answer for an existing, missing, foreign and denied target. */
export type RequestAck =
	| {
			readonly ok: true;
			/** `ALREADY_APPLIED`: this run filed the same request before, whatever became of it. */
			readonly code: "APPLIED" | "ALREADY_APPLIED";
			readonly requestId: string;
			/** When the request lapses if the owner has not decided it. */
			readonly expiresAt: number;
	  }
	| { readonly ok: false; readonly code: AgentRunFailureCode };

export type CancelRequestResult =
	| { readonly ok: true; readonly code: "APPLIED" | "ALREADY_APPLIED" }
	| { readonly ok: false; readonly code: "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE" };

/** One entry of the owner's queue. It does not name the target; `review()` checks access first. */
export interface PendingMandateRequest {
	readonly requestId: string;
	readonly agent: ResourceRef;
	readonly originRunId: string;
	readonly requestedAt: number;
	/** When the request lapses if the owner has not decided it. */
	readonly expiresAt: number;
}

export type ListRequestsResult =
	| {
			readonly ok: true;
			/** Ordered by request ID. */
			readonly requests: readonly PendingMandateRequest[];
			/** Pass it as `after` to read the next page. */
			readonly nextAfter?: string;
	  }
	| { readonly ok: false; readonly code: "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE" };

/** Exactly the mandate that `decide(owner, requestId, "issue")` would issue. */
export interface MandateReview extends PendingMandateRequest {
	readonly mandate: {
		readonly agent: ResourceRef;
		readonly anchor: DelegationAnchor;
		readonly operations: readonly AgentRunOperation[];
		/** When the new run would end. */
		readonly expiresAt: number;
	};
}

export type ReviewResult =
	| { readonly ok: true; readonly request: MandateReview }
	| { readonly ok: false; readonly code: AgentRunFailureCode };

export type RequestDecision =
	| {
			readonly ok: true;
			readonly decision: "issue";
			/** `ALREADY_APPLIED`: approved before. The run may have stopped or expired since. */
			readonly code: "APPLIED" | "ALREADY_APPLIED";
			readonly run: AgentRunRef;
			readonly agent: ResourceRef;
	  }
	| {
			readonly ok: true;
			readonly decision: "reject";
			readonly code: "APPLIED" | "ALREADY_APPLIED";
	  }
	| { readonly ok: false; readonly code: AgentRunFailureCode };

export interface MandateRequestBinding {
	readonly owner: TenantContext;
	readonly requestId: string;
	/** The run whose agent asked. It is unchanged: the approval started `run`. */
	readonly originRunId: string;
	readonly agent: ResourceRef;
	readonly run: AgentRunRef;
}

export interface MandateRequests {
	/** Advice for the agent, from the catalog and the public result code only. Reads no data. */
	nextAction(run: VerifiedRun, failed: FailedAction): AgentNextAction;
	/** Files a request to the owner of `run`. Repeating a key with the same proposal is safe. */
	submit(run: VerifiedRun, proposal: ProposedMandate, idempotencyKey: string): Promise<RequestAck>;
	/** Withdraws a pending request of `run`. */
	cancel(run: VerifiedRun, requestId: string): Promise<CancelRequestResult>;
	/** `owner` is the directly authenticated owner from trusted server context, here and below. */
	list(
		owner: TenantContext,
		page?: { readonly after?: string; readonly limit?: number },
	): Promise<ListRequestsResult>;
	/** Shows a pending request that `owner` could approve now. */
	review(owner: TenantContext, requestId: string): Promise<ReviewResult>;
	/** Repeating the same decision answers `ALREADY_APPLIED`; the opposite one is a `CONFLICT`. */
	decide(
		owner: TenantContext,
		requestId: string,
		decision: "issue" | "reject",
	): Promise<RequestDecision>;
}

export interface MandateRequestsOptions<Tx, Receipt> {
	readonly authority: AgentRunAuthority<Tx, Receipt>;
	/** Must use the same database as `authority`. */
	readonly store: MandateRequestStore<Tx>;
	readonly catalog: MandateRequestCatalog;
	/** How long, in milliseconds, an owner can decide a request. */
	readonly requestTtlMs: number;
	/** The most undecided requests one run can have. */
	readonly maxPendingPerRun: number;
	/** How many tries of an unavailable action are answered `retry_later`. Defaults to 3. */
	readonly maxRetries?: number;
	/**
	 * Records the application's binding of the new run inside the approval's transaction, for new and
	 * replayed approvals. It can run more than once. Throw `AgentRunBindingConflictError` to abort
	 * with `CONFLICT`.
	 */
	readonly recordBinding?: (tx: Tx, binding: MandateRequestBinding) => Promise<void>;
	/** Receives internal failures that the public result reports only as `UNAVAILABLE`. */
	readonly onInternalError?: (error: unknown) => void;
}

const MAX_PAGE = 100;

/** The catalog as frozen data. Anything a run could not hold is a configuration error. */
function captureCatalog(value: MandateRequestCatalog, resourceType: string) {
	const catalog = captureUntrusted(value);
	const invalid = () => new TypeError("Mandate requests require a valid catalog");
	if (!closed(catalog, ["operations", "anchors", "maxRunTtlMs"])) throw invalid();
	const { operations, anchors, maxRunTtlMs } = catalog as unknown as MandateRequestCatalog;
	if (
		!Array.isArray(operations) ||
		operations.length === 0 ||
		!Array.isArray(anchors) ||
		anchors.length === 0 ||
		!anchors.every((anchor) => anchor === "self" || anchor === "descendants") ||
		!positive(maxRunTtlMs)
	)
		throw invalid();
	const classes = new Map<
		string,
		{ readonly resourceWide: boolean; readonly exact: ReadonlySet<string> }
	>();
	for (const operation of operations as readonly unknown[]) {
		if (!closed(operation, ["profile", "permission", "fields"])) throw invalid();
		const { profile, permission, fields } = operation as unknown as AgentRunOperation;
		if (
			!concretePermission(permission) ||
			!closed(fields, ["resourceWide"], ["exact"]) ||
			typeof fields.resourceWide !== "boolean" ||
			(fields.exact !== undefined &&
				(!Array.isArray(fields.exact) || !fields.exact.every(concreteField))) ||
			(!fields.resourceWide && !fields.exact?.length) ||
			!isRunOperation({ profile, permission, fields }, resourceType) ||
			classes.has(`${profile} ${permission}`)
		)
			throw invalid();
		classes.set(`${profile} ${permission}`, {
			resourceWide: fields.resourceWide,
			exact: new Set(fields.exact),
		});
	}
	return { classes, anchors: new Set(anchors), maxRunTtlMs };
}

/** Judges one deadline at the database instant that a transaction is sealed with. */
type SealCheck = (sealedAt: number) => void;

const positive = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** Build the facade once at startup from trusted configuration. */
export function createMandateRequests<Tx, Receipt>(
	options: MandateRequestsOptions<Tx, Receipt>,
): MandateRequests {
	const { authority, store, requestTtlMs, maxPendingPerRun, maxRetries = 3 } = options;
	const { resourceType, authorityEpoch, dispatch } = authority;
	const { service } = dispatch;
	if (!validOpaqueId(resourceType) || !validOpaqueId(authorityEpoch))
		throw new TypeError("Mandate requests require a resource type and an authority epoch");
	const catalog = captureCatalog(options.catalog, resourceType);
	const { maxRunTtlMs } = catalog;
	if (!positive(requestTtlMs) || !positive(maxPendingPerRun))
		throw new TypeError(
			"Mandate requests require a positive integer requestTtlMs and maxPendingPerRun",
		);
	if (maxRetries !== 0 && !positive(maxRetries))
		throw new TypeError("Mandate requests require a non-negative integer maxRetries");
	// Capture every callback once, bound to its owner, so later mutation cannot redirect a call.
	const bound = <T extends object, K extends keyof T & string>(target: T, key: K) => {
		const method: unknown = target[key];
		if (typeof method !== "function") throw new TypeError(`Mandate requests require ${key}()`);
		return method.bind(target) as NonNullable<T[K]>;
	};
	const recordBinding =
		options.recordBinding === undefined ? undefined : bound(options, "recordBinding");
	const onInternalError =
		options.onInternalError === undefined ? undefined : bound(options, "onInternalError");
	const admitRestoreEpoch = bound(authority, "admitRestoreEpoch");
	const requestSession = bound(store, "session");
	const transaction = bound(dispatch, "transaction");
	const grantSession = bound(dispatch, "grantSession");
	const loadIssue = bound(dispatch, "loadIssue");
	const loadCheck = bound(dispatch, "loadCheck");
	const lockResource = bound(dispatch, "lockResource");
	const issueAgentRunRoot = agentRunRootIssuer(service);
	const previewAgentRunRoot = agentRunRootPreview(service);
	const registry = grantFactRegistry(service);
	if (!issueAgentRunRoot || !previewAgentRunRoot || !registry)
		throw new TypeError("Mandate requests require a service from createDelegationGrantService()");
	const { receivingAudience } = service;
	const core = createRunCore({
		admitRestoreEpoch,
		issueAgentRunRoot,
		authorityEpoch,
		receivingAudience,
		maxRunTtlMs,
		onInternalError,
	});

	const inCatalog = (operation: AgentRunOperation) => {
		const allowed = catalog.classes.get(`${operation.profile} ${operation.permission}`);
		return (
			allowed !== undefined &&
			(!operation.fields.resourceWide || allowed.resourceWide) &&
			(operation.fields.exact ?? []).every((field) => allowed.exact.has(field))
		);
	};
	const requestable = ({ anchor, operations }: CapturedProposal) =>
		anchor.resource.type === resourceType &&
		catalog.anchors.has(anchor.appliesTo) &&
		operations.every(inCatalog);

	/**
	 * Admits the tenant's restore epoch, then runs `work` in one authority transaction. Time passes
	 * between a check and the commit, so `work` adds each deadline it relied on to `seals`: all are
	 * judged again, in order, at the one instant the transaction is sealed with.
	 */
	const inTransaction = async <T>(
		tenantId: string,
		work: (
			tx: Tx,
			grants: DelegationGrantSession,
			requests: MandateRequestSession,
			seals: SealCheck[],
		) => Promise<T>,
	) => {
		const gate = await core.admit(tenantId);
		return transaction(async (tx) => {
			const seals: SealCheck[] = [];
			const grants = await grantSession(tx);
			const result = await work(tx, grants, await requestSession(tx), seals);
			const sealedAt = await core.assertAdmitted(gate, grants);
			for (const check of seals) check(sealedAt);
			return result;
		});
	};
	const requireFresh = (expiry: DelegatedExpiryEvidence | undefined, now: number) => {
		const expired = expiryFailure(expiry, now);
		if (expired) throw new RunRollback(expired);
	};
	/**
	 * The owner, and the agent of an approval, may act in the tenant now, and still may when the
	 * transaction is sealed. One call fences them all, so no identity is first locked after a grant.
	 */
	const requireEligible = async (
		tx: Tx,
		owner: TenantContext,
		grants: DelegationGrantSession,
		seals: SealCheck[],
		agents: readonly ResourceRef[] = [],
	) => {
		const facts = await loadIssue(tx, owner);
		const eligible: unknown = await facts.eligible([owner.actor, ...agents]);
		if (eligible !== true) throw new RunRollback(eligible === false ? "REFUSED" : "UNAVAILABLE");
		requireFresh(facts.expiry, await grants.sealInstant());
		seals.push((sealedAt) => requireFresh(facts.expiry, sealedAt));
	};
	/** A row of this service, tenant and resource type. Any other row is an unknown request. */
	const requireRequest = (row: unknown, tenantId: string, requestId: string) => {
		if (row === undefined) throw new RunRollback("REFUSED");
		const request = decodeMandateRequestRow(row);
		if (!request || request.tenantId !== tenantId || request.requestId !== requestId)
			throw new Error("Stored mandate request is unreadable");
		if (request.audience !== receivingAudience || request.resourceType !== resourceType)
			throw new RunRollback("REFUSED");
		return request;
	};
	const requireOwned = (row: unknown, owner: TenantContext, requestId: string) => {
		const request = requireRequest(row, owner.tenantId, requestId);
		if (!sameRef(request.owner, owner.actor)) throw new RunRollback("REFUSED");
		return request;
	};
	const isPending = (request: MandateRequestRecord, now: number) =>
		request.state === "pending" &&
		request.restoreEpoch === authorityEpoch &&
		now < request.expiresAt;
	const requireLive = (grant: DelegationGrantRecord, now: number) => {
		if (grant.revokedAt !== null || now < grant.bounds.notBefore || now >= grant.bounds.expiresAt)
			throw new RunRollback("REFUSED");
	};
	/** The run that asked is this owner's, and is active at `now`. */
	const requireOrigin = (
		grant: unknown,
		request: MandateRequestRecord,
		owner: TenantContext,
		now: number,
	) => {
		const { tenantId, audience, originRunId: runId, restoreEpoch, agent } = request;
		const run = { tenantId, audience, runId, restoreEpoch, agent };
		const origin = requireRunGrant(grant, run, resourceType);
		if (!sameRef(origin.rootSubject, owner.actor)) throw new RunRollback("REFUSED");
		requireLive(origin, now);
		return origin;
	};
	const mandateOf = (request: MandateRequestRecord, incarnationId: string) => {
		const mandate = proposalMandate(
			request.proposal,
			incarnationId,
			request.agent,
			receivingAudience,
		);
		if (!mandate) throw new Error("Stored mandate request is unreadable");
		return mandate;
	};

	/** The owner is allowed every requested operation on the target, by the policy active now. */
	const requireOwnerAccess = async (
		facts: CheckFacts,
		owner: ResourceRef,
		proposal: CapturedProposal,
	) => {
		const unavailable = (reason: string) => new Error(`Owner check is incomplete: ${reason}`);
		const policy = definePolicy(facts.policy as Parameters<typeof definePolicy>[0]);
		const resource = captureFrozenResource(facts.resource);
		if (!resource || !sameRef(resource.ref, proposal.anchor.resource))
			throw unavailable("resource");
		const tuples = proposal.operations.flatMap(({ permission: name, fields }) => {
			const permission = name as `${string}:${string}`;
			return [
				...(fields.resourceWide ? [{ permission }] : []),
				...(fields.exact ?? []).map((field) => ({ permission, field })),
			];
		});
		const gate = sessionFactFree(policy, tuples, registry);
		if (!gate.ok) throw unavailable(gate.reason);
		let context: Readonly<Record<string, unknown>> | undefined;
		if (gate.loaders.length > 0) {
			const loaded = captureUntrusted(await facts.loadDurableContext?.(gate.loaders), {
				maxNodes: DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES,
			});
			if (!durableContextHasRequiredPrefixes(registry, gate.loaders, loaded, policy, tuples))
				throw unavailable("durable context");
			context = loaded;
		}
		const binding = capturePartyBinding(
			await facts.loadPartyBinding(owner, {
				classes: gate.classes,
				loaders: gate.loaders,
				registryDigest: registry.digest,
			}),
			owner,
		);
		if (!binding) throw unavailable("binding");
		const { subject, principals, assignments } = binding;
		const authorizer = createAuthorizer(policy).bind({
			subject,
			assignments,
			...(principals !== undefined && { principals }),
			...(context !== undefined && { context }),
		});
		for (const tuple of tuples) {
			const outcome = subjectPartyOutcome(authorizer.check({ ...tuple, resource }).code);
			if (outcome !== "ALLOWED") throw new RunRollback(outcome);
		}
	};

	/**
	 * Everything besides eligibility that must hold for `owner` to approve a request at this instant,
	 * and again when the transaction is sealed. Whether the request is still pending comes first, so
	 * that its answer says nothing of the target.
	 */
	const requireApprovable = async (
		request: MandateRequestRecord,
		owner: TenantContext,
		facts: CheckFacts | undefined,
		originGrant: unknown,
		grants: DelegationGrantSession,
		seals: SealCheck[],
	) => {
		const now = await grants.sealInstant();
		if (!isPending(request, now)) throw new RunRollback("CONFLICT");
		// A missing target and one the owner may not inspect are refused alike.
		if (!facts) throw new RunRollback("REFUSED");
		const origin = requireOrigin(originGrant, request, owner, now);
		const incarnationId = request.anchorIncarnation;
		if (
			!requestable(request.proposal) ||
			incarnationId === null ||
			facts.incarnationId !== incarnationId
		)
			throw new RunRollback("REFUSED");
		await requireOwnerAccess(facts, owner.actor, request.proposal);
		const checkedAt = await grants.sealInstant();
		if (!isPending(request, checkedAt)) throw new RunRollback("CONFLICT");
		requireFresh(facts.expiry, checkedAt);
		seals.unshift((sealedAt) => {
			if (!isPending(request, sealedAt)) throw new RunRollback("CONFLICT");
			requireLive(origin, sealedAt);
			core.requireRunTtl(request.proposal.expiresAt, sealedAt);
			requireFresh(facts.expiry, sealedAt);
		});
		return { now, incarnationId, facts };
	};

	const issueFor = async (
		tx: Tx,
		session: DelegationGrantSession,
		owner: TenantContext,
		request: MandateRequestRecord,
		incarnationId: string,
		loadAuthority: () => Promise<IssueFacts>,
	) => {
		const { requestId, originRunId, agent } = request;
		try {
			return await core.issueRun({
				session,
				owner,
				mandate: mandateOf(request, incarnationId),
				receiptKey: mandateRequestKey({
					audience: receivingAudience,
					restoreEpoch: authorityEpoch,
					requestId,
				}),
				loadAuthority,
				record:
					recordBinding &&
					((run) =>
						recordBinding(tx, Object.freeze({ owner, requestId, originRunId, agent, run }))),
			});
		} catch (error) {
			// Issuance can observe an expired proposal before the final request check runs.
			if (
				request.state === "pending" &&
				error instanceof RunRollback &&
				error.outcome === "REFUSED" &&
				!isPending(request, await session.sealInstant())
			)
				throw new RunRollback("CONFLICT");
			throw error;
		}
	};
	/** The answer to a key that its run has already used. */
	const acknowledge = (
		row: unknown,
		run: VerifiedRun,
		idempotencyKey: string,
		proposal: CapturedProposal,
	): RequestAck => {
		const request = decodeMandateRequestRow(row);
		if (
			!request ||
			request.tenantId !== run.tenantId ||
			request.audience !== run.audience ||
			request.originRunId !== run.runId ||
			request.idempotencyKey !== idempotencyKey ||
			!sameRef(request.agent, run.agent)
		)
			throw new Error("Stored mandate request is unreadable");
		if (request.proposalDigest !== proposal.digest) throw new RunRollback("CONFLICT");
		const { requestId, expiresAt } = request;
		return { ok: true, code: "ALREADY_APPLIED", requestId, expiresAt };
	};
	const settleRequest = async (
		requests: MandateRequestSession,
		request: MandateRequestRecord,
		state: "issued" | "rejected" | "cancelled",
		decidedAt: number,
		grantId: string | null = null,
	) => {
		const { tenantId, requestId } = request;
		if (!(await requests.settle({ tenantId, requestId, state, grantId, decidedAt })))
			throw new Error("Locked mandate request could not be settled");
	};

	const summary = (request: MandateRequestRecord): PendingMandateRequest => ({
		requestId: request.requestId,
		agent: request.agent,
		originRunId: request.originRunId,
		requestedAt: request.createdAt,
		expiresAt: request.expiresAt,
	});

	return Object.freeze({
		nextAction(runValue: VerifiedRun, value: FailedAction): AgentNextAction {
			const run = captureVerifiedRun(runValue);
			const failed = captureUntrusted(value);
			if (
				run?.audience !== receivingAudience ||
				run.restoreEpoch !== authorityEpoch ||
				!closed(failed, ["code", "profile", "permission", "attempt"], ["fields"]) ||
				!positive(failed.attempt)
			)
				return "stop";
			const { code, profile, permission, fields, attempt } = failed as unknown as FailedAction;
			if (
				(profile !== "check" && profile !== "managed.update") ||
				!concretePermission(permission) ||
				(fields !== undefined &&
					(!Array.isArray(fields) || fields.length === 0 || !fields.every(concreteField)))
			)
				return "stop";
			if (code === "UNAVAILABLE") return attempt <= maxRetries ? "retry_later" : "stop";
			if (code !== "REFUSED") return "stop";
			return inCatalog({
				profile,
				permission,
				fields: { resourceWide: fields === undefined, exact: fields ?? [] },
			})
				? "request_mandate"
				: "stop";
		},

		async submit(
			runValue: VerifiedRun,
			value: ProposedMandate,
			idempotencyKey: string,
		): Promise<RequestAck> {
			const run = captureVerifiedRun(runValue);
			const proposal = run && captureProposal(value, run.agent, receivingAudience);
			if (!run || !proposal || !validOpaqueId(idempotencyKey))
				return { ok: false, code: "INVALID_REQUEST" };
			if (run.audience !== receivingAudience || !requestable(proposal))
				return { ok: false, code: "REFUSED" };
			if (run.restoreEpoch !== authorityEpoch) return { ok: false, code: "UNAVAILABLE" };
			const { tenantId, audience, runId, agent } = run;
			const scope = { tenantId, audience, originRunId: runId };
			return core.settle<RequestAck>(
				() =>
					inTransaction(tenantId, async (tx, grants, requests) => {
						const claimed = requireRunGrant(
							await grants.readGrant(tenantId, runId),
							run,
							resourceType,
						);
						const owner = claimed.rootSubject;
						const known = await requests.findByKey(scope, idempotencyKey);
						// A run that has ended, or a request that cannot be filed, loads no target. Both are
						// checked again below, once the run's grant is locked.
						const claimedAt = await grants.sealInstant();
						requireLive(claimed, claimedAt);
						if (known === undefined) core.requireRunTtl(proposal.expiresAt, claimedAt);
						// The target is resolved for the owner's later decision. What is found, or that
						// nothing is, stays in the row: the answer below is the same.
						const target =
							known === undefined
								? await loadCheck(tx, { tenantId, actor: owner }, proposal.anchor.resource)
								: undefined;
						const [locked] = await grants.lockGrants(tenantId, [runId], "share");
						const now = await grants.sealInstant();
						requireLive(requireRunGrant(locked, run, resourceType), now);
						if (known !== undefined) return acknowledge(known, run, idempotencyKey, proposal);
						core.requireRunTtl(proposal.expiresAt, now);
						const pending = await requests.countPending(scope, now);
						if (!(pending < maxPendingPerRun)) throw new RunRollback("REFUSED");
						const requestId = randomUUID();
						const expiresAt = Math.min(now + requestTtlMs, proposal.expiresAt);
						const inserted = await requests.insert(
							Object.freeze({
								tenantId,
								requestId,
								audience,
								restoreEpoch: authorityEpoch,
								resourceType,
								originRunId: runId,
								ownerType: owner.type,
								ownerId: owner.id,
								agentType: agent.type,
								agentId: agent.id,
								idempotencyKey,
								proposal: proposal.json,
								proposalDigest: proposal.digest,
								anchorIncarnation: target?.incarnationId ?? null,
								state: "pending",
								grantId: null,
								createdAt: now,
								expiresAt,
								decidedAt: null,
							}),
						);
						if (!inserted) {
							// The same submission arrived twice at once, and the other one was stored first.
							const winner = await requests.findByKey(scope, idempotencyKey);
							if (winner !== undefined) return acknowledge(winner, run, idempotencyKey, proposal);
							// It is outside this transaction's snapshot: start again from a new one.
							throw Object.assign(
								new Error("Concurrent mandate request outside transaction snapshot"),
								{ code: "40001" },
							);
						}
						return { ok: true, code: "APPLIED", requestId, expiresAt };
					}),
				(code) => ({ ok: false, code }),
			);
		},

		async cancel(runValue: VerifiedRun, requestId: string): Promise<CancelRequestResult> {
			const run = captureVerifiedRun(runValue);
			if (!run || !validOpaqueId(requestId)) return { ok: false, code: "INVALID_REQUEST" };
			if (run.audience !== receivingAudience) return { ok: false, code: "REFUSED" };
			if (run.restoreEpoch !== authorityEpoch) return { ok: false, code: "UNAVAILABLE" };
			const { tenantId, runId } = run;
			return core.settle<CancelRequestResult>(
				() =>
					inTransaction(tenantId, async (_tx, grants, requests) => {
						requireRunGrant(await grants.readGrant(tenantId, runId), run, resourceType);
						const row = await requests.lock(tenantId, requestId);
						const request = requireRequest(row, tenantId, requestId);
						if (request.originRunId !== runId || !sameRef(request.agent, run.agent))
							throw new RunRollback("REFUSED");
						if (request.state === "cancelled") return { ok: true, code: "ALREADY_APPLIED" };
						const now = await grants.sealInstant();
						// A decision is the owner's to announce: a decided request looks unknown.
						if (!isPending(request, now)) throw new RunRollback("REFUSED");
						await settleRequest(requests, request, "cancelled", now);
						return { ok: true, code: "APPLIED" };
					}),
				(code) => ({ ok: false, code: code === "CONFLICT" ? "UNAVAILABLE" : code }),
			);
		},

		async list(
			ownerValue: TenantContext,
			pageValue: { readonly after?: string; readonly limit?: number } = {},
		): Promise<ListRequestsResult> {
			const owner = captureOwner(ownerValue);
			const page = captureUntrusted(pageValue);
			if (!owner || !closed(page, [], ["after", "limit"]))
				return { ok: false, code: "INVALID_REQUEST" };
			const { after, limit = 50 } = page;
			if ((after !== undefined && !validOpaqueId(after)) || !positive(limit) || limit > MAX_PAGE)
				return { ok: false, code: "INVALID_REQUEST" };
			const { tenantId, actor } = owner;
			return core.settle<ListRequestsResult>(
				() =>
					inTransaction(tenantId, async (tx, grants, requests, seals) => {
						await requireEligible(tx, owner, grants, seals);
						const now = await grants.sealInstant();
						const rows = await requests.listPending({
							tenantId,
							audience: receivingAudience,
							restoreEpoch: authorityEpoch,
							resourceType,
							owner: actor,
							now,
							after: after ?? "",
							take: limit + 1,
						});
						// A store that answers with anything but the page it was asked for is faulty.
						let previous = Buffer.from(after ?? "");
						const found = rows.map((row) => {
							const request = decodeMandateRequestRow(row);
							const position = Buffer.from(request?.requestId ?? "");
							if (
								!request ||
								request.tenantId !== tenantId ||
								request.audience !== receivingAudience ||
								request.resourceType !== resourceType ||
								!sameRef(request.owner, actor) ||
								!isPending(request, now) ||
								Buffer.compare(position, previous) <= 0
							)
								throw new Error("Listed mandate request does not belong to this page");
							previous = position;
							return summary(request);
						});
						const shown = found.slice(0, limit);
						const last = shown.at(-1);
						return {
							ok: true,
							requests: shown,
							...(found.length > limit && last && { nextAfter: last.requestId }),
						};
					}),
				(code) => ({ ok: false, code: code === "CONFLICT" ? "UNAVAILABLE" : code }),
			);
		},

		async review(ownerValue: TenantContext, requestId: string): Promise<ReviewResult> {
			const owner = captureOwner(ownerValue);
			if (!owner || !validOpaqueId(requestId)) return { ok: false, code: "INVALID_REQUEST" };
			const { tenantId } = owner;
			return core.settle<ReviewResult>(
				() =>
					inTransaction(tenantId, async (tx, grants, requests, seals) => {
						const row = await requests.read(tenantId, requestId);
						const request = requireOwned(row, owner, requestId);
						await requireEligible(tx, owner, grants, seals);
						const readAt = await grants.sealInstant();
						if (!isPending(request, readAt)) throw new RunRollback("CONFLICT");
						// Once the run that asked has ended, no target is loaded.
						const origin = await grants.readGrant(tenantId, request.originRunId);
						requireOrigin(origin, request, owner, readAt);
						const { anchor, operations, expiresAt } = request.proposal;
						const { now, incarnationId, facts } = await requireApprovable(
							request,
							owner,
							await loadCheck(tx, owner, anchor.resource),
							origin,
							grants,
							seals,
						);
						// What issuing the grant would refuse, without issuing it.
						core.requireRunTtl(expiresAt, now);
						const issuable = await previewAgentRunRoot({
							...facts,
							session: grants,
							tenantId,
							trustedActor: owner.actor,
							dispatch: { mode: "direct" },
							request: mandateOf(request, incarnationId).request,
						});
						if (!issuable.ok) {
							if (issuable.code === "REFUSED" && !isPending(request, await grants.sealInstant()))
								throw new RunRollback("CONFLICT");
							throw new RunRollback(issuable.code);
						}
						return {
							ok: true,
							request: {
								...summary(request),
								mandate: {
									agent: request.agent,
									anchor: { ...anchor, incarnationId },
									operations,
									expiresAt,
								},
							},
						};
					}),
				(code) => ({ ok: false, code }),
			);
		},

		async decide(
			ownerValue: TenantContext,
			requestId: string,
			decision: "issue" | "reject",
		): Promise<RequestDecision> {
			const owner = captureOwner(ownerValue);
			if (!owner || !validOpaqueId(requestId) || (decision !== "issue" && decision !== "reject"))
				return { ok: false, code: "INVALID_REQUEST" };
			const { tenantId } = owner;
			return core.settle<RequestDecision>(
				() =>
					inTransaction(tenantId, async (tx, grants, requests, seals) => {
						const found = requireOwned(await requests.read(tenantId, requestId), owner, requestId);
						const readAt = await grants.sealInstant();
						const approves = decision === "issue" && isPending(found, readAt);
						const target = found.proposal.anchor.resource;
						if (approves) {
							// Once the run that asked has ended, no target is locked or loaded. The run is
							// checked again below, once its grant is locked.
							const asked = await grants.readGrant(tenantId, found.originRunId);
							requireOrigin(asked, found, owner, readAt);
							// The target's sharing state comes first, then the policy, then the identities of
							// both parties, then the origin run, then the request: every writer takes its locks
							// in this order.
							await lockResource(tx, owner, target);
						}
						await requireEligible(tx, owner, grants, seals, approves ? [found.agent] : []);
						const checked = approves ? await loadCheck(tx, owner, target) : undefined;
						const [origin] = approves
							? await grants.lockGrants(tenantId, [found.originRunId], "share")
							: [];
						const request = requireOwned(
							await requests.lock(tenantId, requestId),
							owner,
							requestId,
						);
						if (request.state !== found.state)
							throw new Error("Mandate request changed inside one transaction");

						if (approves) {
							const { now, incarnationId, facts } = await requireApprovable(
								request,
								owner,
								checked,
								origin,
								grants,
								seals,
							);
							// The new grant is issued under the policy and evidence that were just checked.
							const { code, run } = await issueFor(
								tx,
								grants,
								owner,
								request,
								incarnationId,
								async () => facts,
							);
							if (code !== "APPLIED")
								throw new Error("Pending mandate request already has a grant");
							await settleRequest(requests, request, "issued", now, run.runId);
							return { ok: true, decision: "issue", code, run, agent: request.agent };
						}
						if (request.restoreEpoch !== authorityEpoch) throw new RunRollback("CONFLICT");
						if (decision === "issue") {
							if (request.state !== "issued" || request.anchorIncarnation === null)
								throw new RunRollback("CONFLICT");
							const { code, run } = await issueFor(
								tx,
								grants,
								owner,
								request,
								request.anchorIncarnation,
								() => loadIssue(tx, owner),
							);
							if (code !== "ALREADY_APPLIED" || run.runId !== request.grantId)
								throw new Error("Issued mandate request does not match its grant");
							return { ok: true, decision, code, run, agent: request.agent };
						}
						if (request.state === "rejected")
							return { ok: true, decision, code: "ALREADY_APPLIED" };
						const now = await grants.sealInstant();
						if (!isPending(request, now)) throw new RunRollback("CONFLICT");
						await settleRequest(requests, request, "rejected", now);
						return { ok: true, decision, code: "APPLIED" };
					}),
				(code) => ({ ok: false, code }),
			);
		},
	});
}
