/**
 * Agent runs (`@rolebook/sharing/agent-runs`): one owner delegates one task to one agent.
 *
 * A run is an ordinary delegated root grant with one anchor and no onward hops, issued under a
 * derived idempotency key that no generic path accepts. The facade adds no authority of its own:
 * every check and write goes through the adapter's delegated authority transaction, which locks
 * and re-evaluates the grant.
 */
import type { ResourceRef } from "@rolebook/core";
import type { AgentRunAttemptScope } from "./agent-run-attempt.js";
import { startKey } from "./agent-run-key.js";
import { validOpaqueId } from "./commands.js";
import type { DelegatedAttemptHandle } from "./delegated-attempt.js";
import {
	profileMode,
	type DelegationAnchor,
	type DelegationGrantRecord,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import { delegatedCheckLoader } from "./delegated-check-load.js";
import type { DelegatedDispatchOptions } from "./delegated-dispatch.js";
import { agentRunRootIssuer, type DelegationGrantSession } from "./delegated-grant-service.js";
import {
	canonicalIssueRequest,
	concreteField,
	concretePermission,
	decodeDelegationGrantRow,
	structuralFault,
} from "./delegated-grants.js";
import type { ResolvedOutcome } from "./delegated-outcome.js";
import { DelegatedWriteError } from "./delegated-write.js";
import { isLeaseGate, type AdmittedRestoreEpochGate } from "./restore-epoch.js";
import { safeReport } from "./safe-report.js";
import { isStrictDelegatedCheck } from "./strict-delegated-check.js";
import type { TenantContext } from "./types.js";

export type { AgentRunAttemptScope } from "./agent-run-attempt.js";

/** One operation the agent may perform on the authority's resource type. */
export interface AgentRunOperation {
	readonly profile: "check" | "managed.update";
	/** An exact `type:action` permission on the authority's resource type. */
	readonly permission: string;
	/** `managed.update` requires `resourceWide: false` and at least one exact field. */
	readonly fields: {
		readonly resourceWide: boolean;
		readonly exact?: readonly string[];
	};
}

/** What the owner delegates. The same `idempotencyKey` must always carry the same mandate. */
export interface TaskMandate {
	readonly agent: ResourceRef;
	readonly anchor: DelegationAnchor;
	readonly operations: readonly AgentRunOperation[];
	/** Epoch milliseconds, at most `maxRunTtlMs` after the run first starts. */
	readonly expiresAt: number;
	readonly idempotencyKey: string;
}

/** Names one run. It is not a credential: possession proves nothing. */
export interface AgentRunRef {
	readonly tenantId: string;
	readonly audience: string;
	readonly runId: string;
	/** The restore epoch the run was issued in. */
	readonly restoreEpoch: string;
}

/** Run provenance the application established from a credential it issued itself. */
export interface VerifiedRun extends AgentRunRef {
	readonly agent: ResourceRef;
}

declare const runAttempt: unique symbol;
/** Sealed evidence of one invocation's attempt, for `recover()` with the same invocation ID. */
export type RunAttemptHandle = string & { readonly [runAttempt]: true };

export type AgentRunFailureCode = "INVALID_REQUEST" | "REFUSED" | "CONFLICT" | "UNAVAILABLE";

export type StartRunResult =
	| {
			readonly ok: true;
			/** `ALREADY_APPLIED`: this mandate started the same run before, possibly stopped since. */
			readonly code: "APPLIED" | "ALREADY_APPLIED";
			readonly run: AgentRunRef;
	  }
	| { readonly ok: false; readonly code: AgentRunFailureCode };

export type BindRunResult<Receipt> =
	| { readonly ok: true; readonly run: BoundRun<Receipt> }
	| { readonly ok: false; readonly code: "REFUSED" | "UNAVAILABLE" };

export type StopRunResult =
	/** The run is stopped, by this call or an earlier one. */
	| { readonly ok: true; readonly code: "APPLIED" }
	| { readonly ok: false; readonly code: "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE" };

export type RunDecision =
	| { readonly allowed: true; readonly code: "ALLOWED" }
	| { readonly allowed: false; readonly code: "REFUSED" | "UNAVAILABLE" };

export interface RunCheck {
	readonly resource: ResourceRef;
	readonly permission: string;
	readonly field?: string;
}

/** A managed update without an idempotency key: the invocation ID supplies it. */
export interface RunUpdate {
	readonly resource: ResourceRef;
	readonly action: string;
	readonly incarnationId: string;
	readonly expectedVersion: string;
	readonly postVersion: string;
	readonly patch: Readonly<Record<string, string | boolean | number | null>>;
}

export type RunUpdateResult<Receipt> =
	| {
			readonly ok: true;
			readonly status: "committed" | "replayed";
			readonly receipt: Receipt;
			readonly attemptHandle?: RunAttemptHandle;
	  }
	| {
			readonly ok: false;
			readonly code: AgentRunFailureCode | "OUTCOME_VOID";
			readonly attemptHandle?: RunAttemptHandle;
	  };

export type RunRecovery<Receipt> =
	| { readonly status: "receipt"; readonly receipt: Receipt }
	| { readonly status: "void" | "conflict" | "unknown" | "unavailable" };

/**
 * A run bound to its verified agent. It holds no authority: every call resolves the grant again,
 * so a cached instance is refused as soon as the run stops or expires.
 */
export interface BoundRun<Receipt> {
	readonly run: VerifiedRun;
	check(request: RunCheck): Promise<RunDecision>;
	/** Repeating one invocation ID with the same update replays its receipt. */
	update(invocationId: string, input: RunUpdate): Promise<RunUpdateResult<Receipt>>;
	/** Settles an uncertain `update()`: its receipt, or a terminal void when it never committed. */
	recover(
		invocationId: string,
		original: RunUpdate,
		handle: RunAttemptHandle,
	): Promise<RunRecovery<Receipt>>;
}

export interface AgentRuns<Credential, Receipt> {
	/** `owner` is the authenticated owner from trusted server context. */
	start(owner: TenantContext, mandate: TaskMandate): Promise<StartRunResult>;
	bind(credential: Credential): Promise<BindRunResult<Receipt>>;
	/** Revokes the run. Stopping a stopped run succeeds. A run of an earlier epoch can be stopped. */
	stop(owner: TenantContext, run: AgentRunRef): Promise<StopRunResult>;
}

/** The storage port. First-party adapters return it from `agentRunAuthority()`. */
export interface AgentRunAuthority<Tx, Receipt> {
	readonly dispatch: DelegatedDispatchOptions<Tx>;
	readonly resourceType: string;
	readonly authorityEpoch: string;
	admitRestoreEpoch(tenantId: string): Promise<AdmittedRestoreEpochGate | null>;
	/**
	 * `onInternalError` never throws. It receives the original error behind an `UNAVAILABLE` that the
	 * writer itself answers, and never an error that carries an attempt token.
	 */
	writer(
		scope: AgentRunAttemptScope,
		onInternalError?: (error: unknown) => void,
	): {
		/** Throws `TypeError` synchronously for a malformed update, before any database access. */
		withManagedUpdate(update: RunUpdate): Promise<{
			readonly status: "committed" | "replayed";
			readonly receipt: Receipt;
			readonly attemptHandle?: DelegatedAttemptHandle;
		}>;
		/** `undefined` stands for a malformed original: it conflicts after every fence and read. */
		resolveOutcomeForIntent(
			token: DelegatedAttemptHandle,
			update: RunUpdate | undefined,
		): Promise<ResolvedOutcome>;
	};
	sealAttempt(scope: AgentRunAttemptScope, token: DelegatedAttemptHandle): string | undefined;
	openAttempt(scope: AgentRunAttemptScope, handle: string): DelegatedAttemptHandle | undefined;
}

export interface AgentRunBinding {
	readonly owner: TenantContext;
	readonly idempotencyKey: string;
	readonly run: AgentRunRef;
}

export interface AgentRunsOptions<Tx, Credential, Receipt> {
	readonly authority: AgentRunAuthority<Tx, Receipt>;
	/**
	 * Authenticates a credential and returns the provenance recorded when it was issued, or
	 * `undefined` to refuse it. Never derive any part from other request input.
	 */
	readonly verifyRun: (
		credential: Credential,
	) => VerifiedRun | undefined | Promise<VerifiedRun | undefined>;
	/** The longest lifetime, in milliseconds, of a newly started run. */
	readonly maxRunTtlMs: number;
	/**
	 * Records the application's binding inside the start transaction, for new and replayed runs. It
	 * can run more than once. Throw `AgentRunBindingConflictError` to abort with `CONFLICT`.
	 */
	readonly recordBinding?: (tx: Tx, binding: AgentRunBinding) => Promise<void>;
	/** Receives internal failures that the public result reports only as `UNAVAILABLE`. */
	readonly onInternalError?: (error: unknown) => void;
}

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
class RunRollback extends Error {
	constructor(readonly outcome: AgentRunFailureCode) {
		super("Agent run rolled back");
		this.name = "RunRollback";
	}
}

type Fields = Readonly<Record<string, unknown>>;

/** A captured object with exactly the required keys and any of the optional ones. */
function closed(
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

const isRef = (value: unknown): value is ResourceRef =>
	closed(value, ["type", "id"]) && validOpaqueId(value.type) && validOpaqueId(value.id);

const sameRef = (left: ResourceRef, right: ResourceRef) =>
	left.type === right.type && left.id === right.id;

function captureOwner(value: unknown): TenantContext | undefined {
	const owner = captureUntrusted(value);
	return closed(owner, ["tenantId", "actor"]) && validOpaqueId(owner.tenantId) && isRef(owner.actor)
		? (owner as unknown as TenantContext)
		: undefined;
}

const RUN_KEYS = ["tenantId", "audience", "runId", "restoreEpoch"] as const;
const validRunKeys = (run: Fields) => RUN_KEYS.every((key) => validOpaqueId(run[key]));

function captureRunRef(value: unknown): AgentRunRef | undefined {
	const run = captureUntrusted(value);
	return closed(run, RUN_KEYS) && validRunKeys(run) ? (run as unknown as AgentRunRef) : undefined;
}

function captureVerifiedRun(value: unknown): VerifiedRun | undefined {
	const run = captureUntrusted(value);
	return closed(run, [...RUN_KEYS, "agent"]) && validRunKeys(run) && isRef(run.agent)
		? (run as unknown as VerifiedRun)
		: undefined;
}

/** The rules a run adds to a delegated operation; also applied to the stored grant at bind. */
function isRunOperation(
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
function captureMandate(value: unknown, audience: string, resourceType: string) {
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

function captureCheck(value: unknown, resourceType: string): RunCheck | undefined {
	const request = captureUntrusted(value);
	return closed(request, ["resource", "permission"], ["field"]) &&
		isRef(request.resource) &&
		request.resource.type === resourceType &&
		concretePermission(request.permission) &&
		request.permission.startsWith(`${resourceType}:`) &&
		(!Object.hasOwn(request, "field") || concreteField(request.field))
		? (request as unknown as RunCheck)
		: undefined;
}

const UPDATE_IDS = ["action", "incarnationId", "expectedVersion", "postVersion"] as const;
const UPDATE_KEYS = [...UPDATE_IDS, "resource", "patch"];

function captureUpdate(value: unknown, resourceType: string): RunUpdate | undefined {
	const update = captureUntrusted(value);
	return closed(update, UPDATE_KEYS) &&
		UPDATE_IDS.every((key) => validOpaqueId(update[key])) &&
		isRef(update.resource) &&
		update.resource.type === resourceType &&
		update.patch !== null &&
		typeof update.patch === "object" &&
		!Array.isArray(update.patch) &&
		Object.values(update.patch).every((item) => item === null || typeof item !== "object")
		? (update as unknown as RunUpdate)
		: undefined;
}

/**
 * Whether a stored grant is this run's. Another party's grant, a child grant and a grant `start()`
 * could not have issued are refused; an unreadable or structurally corrupt row throws.
 */
function requireRunGrant(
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

/** Build the facade once at startup from trusted configuration. */
export function createAgentRuns<Tx, Credential, Receipt>(
	options: AgentRunsOptions<Tx, Credential, Receipt>,
): AgentRuns<Credential, Receipt> {
	const { authority, maxRunTtlMs } = options;
	const { resourceType, authorityEpoch, dispatch } = authority;
	const { service, adapter } = dispatch;
	if (!Number.isSafeInteger(maxRunTtlMs) || maxRunTtlMs < 1)
		throw new TypeError("Agent runs require a positive integer maxRunTtlMs");
	if (!validOpaqueId(resourceType) || !validOpaqueId(authorityEpoch))
		throw new TypeError("Agent runs require a resource type and an authority epoch");
	// Capture every callback once, bound to its owner, so later mutation cannot redirect a call.
	const bound = <T extends object, K extends keyof T & string>(owner: T, key: K) => {
		const method: unknown = owner[key];
		if (typeof method !== "function") throw new TypeError(`Agent runs require ${key}()`);
		return method.bind(owner) as NonNullable<T[K]>;
	};
	const verifyRun = bound(options, "verifyRun");
	const recordBinding =
		options.recordBinding === undefined ? undefined : bound(options, "recordBinding");
	const onInternalError =
		options.onInternalError === undefined ? undefined : bound(options, "onInternalError");
	const admitRestoreEpoch = bound(authority, "admitRestoreEpoch");
	const writer = bound(authority, "writer");
	const sealAttempt = bound(authority, "sealAttempt");
	const openAttempt = bound(authority, "openAttempt");
	const transaction = bound(dispatch, "transaction");
	const grantSession = bound(dispatch, "grantSession");
	const loadIssue = bound(dispatch, "loadIssue");
	const checkSource = {
		service,
		loadCheck: bound(dispatch, "loadCheck"),
		loadPolicy: bound(dispatch, "loadPolicy"),
	};
	const issueAgentRunRoot = agentRunRootIssuer(service);
	if (!issueAgentRunRoot)
		throw new TypeError("Agent runs require a service from createDelegationGrantService()");
	const checkDelegatedStrict = adapter?.checkDelegatedStrict;
	if (!isStrictDelegatedCheck(checkDelegatedStrict))
		throw new TypeError("Agent runs require this package's strict delegated check");
	const { receivingAudience } = service;

	const report = (error: unknown) => safeReport(onInternalError, error);
	/** Maps every expected outcome to its result; anything else is reported and unavailable. */
	const settle = async <T>(
		work: () => Promise<T>,
		failed: (code: AgentRunFailureCode) => T,
	): Promise<T> => {
		try {
			return await work();
		} catch (error) {
			if (error instanceof RunRollback) return failed(error.outcome);
			report(error);
			return failed("UNAVAILABLE");
		}
	};
	const admit = async (tenantId: string) => {
		const gate = await admitRestoreEpoch(tenantId);
		if (!gate) throw new RunRollback("UNAVAILABLE");
		// A miswired port is a fault to report, not an epoch that is merely unavailable.
		if (!isLeaseGate(gate) || gate.lease.authority.tenant !== tenantId)
			throw new Error("Restore epoch gate does not belong to this tenant");
		if (gate.epoch !== authorityEpoch) throw new RunRollback("UNAVAILABLE");
		return gate;
	};
	/** The last statement of a transaction: the lease still holds on both clocks. */
	const assertAdmitted = async (
		gate: AdmittedRestoreEpochGate,
		session: DelegationGrantSession,
	) => {
		const sealedAt = await session.sealInstant();
		if (!(await gate.admitted()) || !gate.validAt(sealedAt)) throw new RunRollback("UNAVAILABLE");
	};

	const bindRun = (run: VerifiedRun, representedSubject: ResourceRef): BoundRun<Receipt> => {
		const { tenantId, audience, runId, restoreEpoch, agent } = run;
		const context: TenantContext = Object.freeze({ tenantId, actor: agent });
		const scopeOf = (invocationId: string): AgentRunAttemptScope =>
			Object.freeze({
				tenantId,
				actor: agent,
				representedSubject,
				audience,
				runId,
				restoreEpoch,
				invocationId,
			});
		/** A lost handle never changes the outcome, and the server-side token never replaces it. */
		const sealed = (scope: AgentRunAttemptScope, token: DelegatedAttemptHandle | undefined) => {
			if (token === undefined) return {};
			let handle: unknown;
			try {
				handle = sealAttempt(scope, token);
			} catch {
				// Never forwarded: the thrown value may carry the token.
			}
			if (typeof handle === "string" && handle !== token)
				return { attemptHandle: handle as RunAttemptHandle };
			report(new Error("Agent run attempt could not be sealed"));
			return {};
		};
		return Object.freeze({
			run,
			async check(value: RunCheck): Promise<RunDecision> {
				const request = captureCheck(value, resourceType);
				const denied = (code: AgentRunFailureCode): RunDecision => ({
					allowed: false,
					code: code === "REFUSED" ? "REFUSED" : "UNAVAILABLE",
				});
				if (!request) return denied("REFUSED");
				return settle(async () => {
					const restoreEpochGate = await admit(tenantId);
					const decision = await checkDelegatedStrict(
						delegatedCheckLoader(checkSource, context, {
							...request,
							dispatch: { grantId: runId, representedSubject, audience },
						}),
						{ restoreEpochGate, onInternalError: report },
					);
					return decision.allowed ? { allowed: true, code: "ALLOWED" } : denied(decision.code);
				}, denied);
			},
			async update(invocationId: string, input: RunUpdate): Promise<RunUpdateResult<Receipt>> {
				const update = captureUpdate(input, resourceType);
				if (!validOpaqueId(invocationId) || !update) return { ok: false, code: "INVALID_REQUEST" };
				if (restoreEpoch !== authorityEpoch) return { ok: false, code: "UNAVAILABLE" };
				const scope = scopeOf(invocationId);
				return settle<RunUpdateResult<Receipt>>(
					async () => {
						const run = writer(scope, report);
						let pending: ReturnType<typeof run.withManagedUpdate>;
						try {
							pending = run.withManagedUpdate(update);
						} catch (error) {
							if (error instanceof TypeError) throw new RunRollback("INVALID_REQUEST");
							throw error;
						}
						try {
							const { status, receipt, attemptHandle } = await pending;
							return { ok: true, status, receipt, ...sealed(scope, attemptHandle) };
						} catch (error) {
							if (!(error instanceof DelegatedWriteError)) throw error;
							return { ok: false, code: error.code, ...sealed(scope, error.attemptHandle) };
						}
					},
					(code) => ({ ok: false, code }),
				);
			},
			async recover(
				invocationId: string,
				original: RunUpdate,
				handle: RunAttemptHandle,
			): Promise<RunRecovery<Receipt>> {
				// A malformed original is not a conflict yet: the fences and journals answer first.
				const update = captureUpdate(original, resourceType);
				const captured = captureUntrusted(handle, { maxString: 22_000 });
				const unavailable = (): RunRecovery<Receipt> => ({ status: "unavailable" });
				if (
					!validOpaqueId(invocationId) ||
					typeof captured !== "string" ||
					restoreEpoch !== authorityEpoch
				)
					return unavailable();
				const scope = scopeOf(invocationId);
				return settle<RunRecovery<Receipt>>(async () => {
					const token = openAttempt(scope, captured);
					if (typeof token !== "string") return unavailable();
					const outcome = await writer(scope, report).resolveOutcomeForIntent(token, update);
					// The journals authenticated this receipt as the one `update()` returned.
					return outcome.status === "receipt"
						? { status: "receipt", receipt: outcome.receipt as Receipt }
						: { status: outcome.status };
				}, unavailable);
			},
		});
	};

	return Object.freeze({
		async start(ownerValue: TenantContext, value: TaskMandate): Promise<StartRunResult> {
			const owner = captureOwner(ownerValue);
			const mandate = captureMandate(value, receivingAudience, resourceType);
			if (!owner || !mandate) return { ok: false, code: "INVALID_REQUEST" };
			const { tenantId, actor } = owner;
			const { request, idempotencyKey, expiresAt } = mandate;
			return settle<StartRunResult>(
				async () => {
					const gate = await admit(tenantId);
					return transaction(async (tx) => {
						const session = await grantSession(tx);
						const startedAt = await session.sealInstant();
						const issued = await issueAgentRunRoot({
							session,
							tenantId,
							trustedActor: actor,
							dispatch: { mode: "direct" },
							loadAuthority: () => loadIssue(tx, owner),
							request,
							idempotencyKey: startKey({
								audience: receivingAudience,
								restoreEpoch: authorityEpoch,
								key: idempotencyKey,
							}),
						});
						if (!issued.ok) throw new RunRollback(issued.code);
						const { code, grantId } = issued;
						if (code === "APPLIED") {
							// Only a new run is bounded: a replay past its lifetime still names its run.
							const ttl = expiresAt - startedAt;
							if (!(ttl > 0 && ttl <= maxRunTtlMs)) throw new RunRollback("REFUSED");
						}
						const run: AgentRunRef = Object.freeze({
							tenantId,
							audience: receivingAudience,
							runId: grantId,
							restoreEpoch: authorityEpoch,
						});
						try {
							await recordBinding?.(tx, Object.freeze({ owner, idempotencyKey, run }));
						} catch (error) {
							// Replaced, not rethrown: a subclass may carry a retryable database `cause`.
							if (error instanceof AgentRunBindingConflictError) throw new RunRollback("CONFLICT");
							throw error;
						}
						await assertAdmitted(gate, session);
						return { ok: true, code, run };
					});
				},
				(code) => ({ ok: false, code }),
			);
		},
		async bind(credential: Credential): Promise<BindRunResult<Receipt>> {
			return settle<BindRunResult<Receipt>>(
				async () => {
					const claimed = await verifyRun(credential);
					if (claimed === undefined) throw new RunRollback("REFUSED");
					const run = captureVerifiedRun(claimed);
					if (!run) throw new TypeError("verifyRun returned a malformed run");
					// Before any epoch admission: another service's run learns nothing about this one.
					if (run.audience !== receivingAudience) throw new RunRollback("REFUSED");
					const gate = await admit(run.tenantId);
					if (run.restoreEpoch !== authorityEpoch) throw new RunRollback("UNAVAILABLE");
					const grant = await transaction(async (tx) => {
						const session = await grantSession(tx);
						const row = await session.readGrant(run.tenantId, run.runId);
						const found = requireRunGrant(row, run, resourceType);
						await assertAdmitted(gate, session);
						return found;
					});
					return { ok: true, run: bindRun(run, grant.rootSubject) };
				},
				(code) => ({ ok: false, code: code === "REFUSED" ? "REFUSED" : "UNAVAILABLE" }),
			);
		},
		async stop(ownerValue: TenantContext, value: AgentRunRef): Promise<StopRunResult> {
			const owner = captureOwner(ownerValue);
			const run = captureRunRef(value);
			if (!owner || !run) return { ok: false, code: "INVALID_REQUEST" };
			if (run.tenantId !== owner.tenantId || run.audience !== receivingAudience)
				return { ok: false, code: "REFUSED" };
			return settle<StopRunResult>(
				() =>
					transaction(async (tx) => {
						const stopped = await service.revoke({
							session: await grantSession(tx),
							tenantId: owner.tenantId,
							trustedActor: owner.actor,
							dispatch: { mode: "direct" },
							grantId: run.runId,
						});
						if (!stopped.ok) throw new RunRollback(stopped.code);
						return { ok: true, code: "APPLIED" };
					}),
				// Revocation has no conflict to report: it takes no revision and no idempotency key.
				(code) => ({ ok: false, code: code === "CONFLICT" ? "UNAVAILABLE" : code }),
			);
		},
	});
}
