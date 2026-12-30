import { createHash, randomUUID } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import { canonicalJson, GuardrailsError } from "./define.js";
import { type Guardrails, sameRef } from "./evaluate.js";
import { mark, noteLoaded } from "./grant-clock.js";
import type {
	ApprovalGrant,
	GuardedDecision,
	GuardedOperation,
	GuardrailPolicy,
	PendingApproval,
} from "./types.js";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "cancelled" | "expired";

export interface ApprovalRequest extends GuardedOperation {
	readonly id: string;
	/** The tenant whose queue holds the request (`createApprovals({ tenant })`). */
	readonly tenant: string;
	/**
	 * The tenant, operation and approval terms this request covers, as one opaque string. A store
	 * keeps at most one `pending` request per key.
	 */
	readonly key: string;
	readonly policyId: string;
	readonly revision?: number;
	/** A digest of the policy's approval terms (revision, approvers, TTLs) the request was made under. */
	readonly terms: string;
	readonly status: ApprovalStatus;
	/** The approvers the policy named when the request was made, for display. */
	readonly approvers: readonly ResourceRef[];
	readonly reason?: string;
	readonly createdAt: string;
	/** A pending request whose deadline is not after the current time reads as `expired`. */
	readonly expiresAt: string;
	readonly grantTtlSeconds: number;
	readonly resolution?: {
		readonly by: ResourceRef;
		readonly at: string;
		readonly comment?: string;
		/** For an approval, until when the subject may repeat the operation. */
		readonly grantExpiresAt?: string;
	};
}

export interface ApprovalQuery {
	readonly status?: ApprovalStatus;
	readonly subject?: ResourceRef;
	readonly policyId?: string;
	/** At most this many rows; 100 when omitted. */
	readonly limit?: number;
}

export interface ApprovalStoreQuery extends ApprovalQuery {
	/** Only rows of this tenant. */
	readonly tenant: string;
	/**
	 * The instant `status` is judged at: a stored `pending` row whose `expiresAt` is not after it
	 * (or is not a valid time) counts as `expired`.
	 */
	readonly at: string;
	/** Only `approved` rows whose `resolution.grantExpiresAt` is after this instant. */
	readonly grantLiveAt?: string;
}

/**
 * Durable storage for approval requests. Each method is atomic: a database store takes a lock on
 * the key or row (or runs a serializable transaction) for its whole body. The store supplies the
 * time of each change, read after its lock is held, so every node judges deadlines by one clock.
 */
export interface ApprovalStore {
	/** The store's current time: the one clock every read and change is judged by. */
	now(): Promise<Date>;
	/**
	 * Get or create the open request for `key`. While holding a lock on the key, read the time
	 * `now` and consider every stored `pending` row with that key: if `isLive(row, now)` holds for
	 * one, return it and write nothing. Otherwise call `create(now)`, write each of the pending
	 * rows as `expired`, insert the created request, and return it. When `create` throws or the
	 * insert fails, write nothing.
	 */
	open(
		key: string,
		create: (now: Date) => ApprovalRequest,
		isLive: (row: ApprovalRequest, now: Date) => boolean,
	): Promise<ApprovalRequest>;
	/**
	 * Apply `open` to distinct keys in one atomic operation, returning rows in input order.
	 * Read one time after locking all the keys. A throw from either callback or a failed insert
	 * must leave every row unchanged and reject with the original error.
	 */
	openMany?(
		requests: readonly {
			readonly key: string;
			readonly create: (now: Date) => ApprovalRequest;
			readonly isLive: (row: ApprovalRequest, now: Date) => boolean;
		}[],
	): Promise<readonly ApprovalRequest[]>;
	get(id: string): Promise<ApprovalRequest | undefined>;
	/** Matching rows, newest first. Every filter, `at` and `grantLiveAt` included, applies before `limit`. */
	list(query: ApprovalStoreQuery): Promise<readonly ApprovalRequest[]>;
	/**
	 * While holding a lock on row `id`, read the time `now`, call `change(row, now)` and write what
	 * it returns. When `change` throws, write nothing and reject with its error. Resolves to the
	 * written row, or undefined when there is no row `id`.
	 */
	update(
		id: string,
		change: (current: ApprovalRequest, now: Date) => ApprovalRequest,
	): Promise<ApprovalRequest | undefined>;
}

function freezeRef(ref: ResourceRef): ResourceRef {
	return Object.freeze({ type: ref.type, id: ref.id });
}

/** A valid instant strictly after `at`. An unreadable deadline is never after anything. */
function after(deadline: string | undefined, at: number): boolean {
	const time = deadline === undefined ? Number.NaN : Date.parse(deadline);
	return Number.isFinite(time) && time > at;
}

/** The status a row has at `at`: a pending row past its deadline is expired. */
export function effectiveStatus(row: ApprovalRequest, at: number): ApprovalStatus {
	return row.status === "pending" && !after(row.expiresAt, at) ? "expired" : row.status;
}

/**
 * An in-process store for tests, demos and single-instance deployments. `clock` is the store's
 * time for changes; give it the same clock as `createApprovals`.
 */
export function createMemoryApprovalStore(
	options: { readonly clock?: () => Date } = {},
): ApprovalStore & { readonly size: number } {
	const clock = options.clock ?? (() => new Date());
	const rows = new Map<string, ApprovalRequest>();
	const openMany: NonNullable<ApprovalStore["openMany"]> = async (requests) => {
		// Stage all changes without yielding. A conflict on the last key discards even expiries.
		const now = clock();
		const keys = new Set<string>();
		const writes = new Map<string, ApprovalRequest>();
		const result = requests.map(({ key, create, isLive }) => {
			if (keys.has(key)) throw new TypeError("approval store: duplicate request key");
			keys.add(key);
			const open = [...rows.values()].filter((row) => row.key === key && row.status === "pending");
			const live = open.find((row) => isLive(row, now));
			if (live) return live;
			const request = create(now);
			if (rows.has(request.id) || writes.has(request.id))
				throw new Error(`approval ${request.id} already exists`);
			for (const row of open) writes.set(row.id, Object.freeze({ ...row, status: "expired" }));
			writes.set(request.id, request);
			return request;
		});
		for (const [id, row] of writes) rows.set(id, row);
		return result;
	};
	return {
		get size() {
			return rows.size;
		},
		async now() {
			return clock();
		},
		async open(key, create, isLive) {
			return (await openMany([{ key, create, isLive }]))[0] as ApprovalRequest;
		},
		openMany,
		async get(id) {
			return rows.get(id);
		},
		async list(query) {
			const at = Date.parse(query.at);
			const grantAt = query.grantLiveAt === undefined ? undefined : Date.parse(query.grantLiveAt);
			return [...rows.values()]
				.filter(
					(row) =>
						row.tenant === query.tenant &&
						(query.status === undefined || effectiveStatus(row, at) === query.status) &&
						(query.policyId === undefined || row.policyId === query.policyId) &&
						(query.subject === undefined || sameRef(row.subject, query.subject)) &&
						(grantAt === undefined ||
							(row.status === "approved" && after(row.resolution?.grantExpiresAt, grantAt))),
				)
				.reverse()
				.slice(0, Math.max(0, query.limit ?? 100));
		},
		async update(id, change) {
			const current = rows.get(id);
			if (!current) return undefined;
			const next = change(current, clock());
			rows.set(id, next);
			return next;
		},
	};
}

/** The caller acting on a request, with the group principals the application established. */
export interface ApprovalActor {
	readonly subject: ResourceRef;
	/** Load these from the same tenant as the queue: a same-named team elsewhere is not the approver. */
	readonly principals?: readonly ResourceRef[];
}

export interface Approvals {
	/**
	 * Open one request per approval a guarded decision is missing, for the exact operation it
	 * decided (subject, permission, field, resource and ancestry). A live pending request for the
	 * same operation under the same approval terms is reused rather than duplicated. Every missing
	 * approval is checked against the active guardrails before anything is written: a decision made
	 * under other terms (an edited policy) fails with `APPROVAL_STALE`. Pass the decision straight
	 * from your server-side check, never one a client sent.
	 */
	request(input: {
		readonly decision: GuardedDecision;
		readonly reason?: string;
	}): Promise<readonly ApprovalRequest[]>;
	/**
	 * Open all missing requests together, reusing only ones with the same reason. Returns
	 * undefined without changing the queue if another reason is pending for any key.
	 * Available on queues backed by a store with `openMany`.
	 */
	requestMatching?(input: {
		readonly decision: GuardedDecision;
		readonly reason: string;
	}): Promise<readonly ApprovalRequest[] | undefined>;
	/**
	 * Approve a pending request. The active policy must still have the terms the request was made
	 * under (`APPROVAL_STALE`), and the actor must be one of its current approvers and not the
	 * requester. The grant lasts the active policy's `grantTtlSeconds`.
	 */
	approve(input: {
		readonly requestId: string;
		readonly actor: ApprovalActor;
		readonly comment?: string;
	}): Promise<ApprovalRequest>;
	/** Reject a pending request, under the same rules as `approve()`. */
	reject(input: {
		readonly requestId: string;
		readonly actor: ApprovalActor;
		readonly comment?: string;
	}): Promise<ApprovalRequest>;
	/** Only the requester may cancel their own pending request. */
	cancel(input: {
		readonly requestId: string;
		readonly actor: ApprovalActor;
	}): Promise<ApprovalRequest>;
	get(requestId: string): Promise<ApprovalRequest | undefined>;
	list(query?: ApprovalQuery): Promise<readonly ApprovalRequest[]>;
	/**
	 * The unexpired grants of a subject, newest first and at most 500, ready to pass to a guarded
	 * check. A grant lets the subject repeat its operation until it expires; it is not consumed.
	 */
	grantsFor(subject: ResourceRef): Promise<readonly ApprovalGrant[]>;
	/** May this actor answer this request, by the approvers stored on it? */
	canApprove(request: ApprovalRequest, actor: ApprovalActor): boolean;
}

export interface ApprovalsOptions {
	readonly store: ApprovalStore;
	/** The active guardrails, or a function returning them, to check approval terms against. */
	readonly guardrails: Guardrails | (() => Guardrails);
	/**
	 * The tenant this queue serves, from your trusted session; required. Requests, lookups,
	 * answers and grants of one tenant never see another's in a shared store, even when resource
	 * IDs repeat. A deployment with one tenant passes one constant, such as "default".
	 */
	readonly tenant: string;
	readonly ids?: () => string;
}

const GRANT_LIMIT = 500;

/** One exact operation and request reason to load grants for. */
interface GrantMatch {
	readonly permission: string;
	readonly resource: ResourceRef;
	readonly reason: string;
}

/**
 * How `@rolebook/ai` loads the grants of one exact call in a single read. The table is keyed by the
 * frozen object `createApprovals()` returns, so a wrapped, copied or custom queue has no entry and
 * its own methods are used. It is shared through a registered symbol, like the grant notes, so every
 * copy of this package in one process registers its queues in the same table.
 */
const MATCHING_GRANTS = Symbol.for("@rolebook/guardrails/matching-grants.v1");
const shared = globalThis as { [MATCHING_GRANTS]?: WeakMap<object, unknown> };
if (!(shared[MATCHING_GRANTS] instanceof WeakMap)) shared[MATCHING_GRANTS] = new WeakMap();
const matchingGrants: WeakMap<object, unknown> = shared[MATCHING_GRANTS];

function digest(value: unknown): string {
	return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}

/** The approval terms of a policy or of a pending approval: what an approver agrees to. */
function termsOf(terms: {
	readonly revision?: number | undefined;
	readonly approvers: readonly ResourceRef[];
	readonly requestTtlSeconds: number;
	readonly grantTtlSeconds: number;
}): string {
	return digest({
		revision: terms.revision ?? null,
		approvers: terms.approvers.map((approver) => [approver.type, approver.id]),
		requestTtlSeconds: terms.requestTtlSeconds,
		grantTtlSeconds: terms.grantTtlSeconds,
	});
}

type ApprovalPolicy = GuardrailPolicy & {
	readonly effect: Extract<GuardrailPolicy["effect"], { type: "requireApproval" }>;
};

function policyTerms(policy: ApprovalPolicy): string {
	return termsOf({ revision: policy.revision, ...policy.effect });
}

function operationKey(
	tenant: string,
	policyId: string,
	terms: string,
	operation: GuardedOperation,
): string {
	return digest({
		tenant,
		policyId,
		terms,
		subject: [operation.subject.type, operation.subject.id],
		permission: operation.permission,
		field: operation.field ?? null,
		resource: [operation.resource.type, operation.resource.id],
		ancestors: operation.ancestors.map((ancestor) => [ancestor.type, ancestor.id]),
	});
}

function operationOf(value: GuardedOperation): GuardedOperation {
	return Object.freeze({
		subject: freezeRef(value.subject),
		permission: value.permission,
		...(value.field === undefined ? {} : { field: value.field }),
		resource: freezeRef(value.resource),
		ancestors: Object.freeze(value.ancestors.map(freezeRef)),
	});
}

/** Note a grant as loaded from the store at `storeTime`, so a check can advance that time. */
function loaded(grant: ApprovalGrant, storeTime: number, taken: number): ApprovalGrant {
	noteLoaded(grant, storeTime, taken);
	return grant;
}

/** The filters of a query, copied once. */
function copyQuery(query: ApprovalQuery): ApprovalQuery {
	const { status, subject, policyId, limit } = query;
	return Object.freeze({
		...(status === undefined ? {} : { status }),
		...(subject === undefined ? {} : { subject: freezeRef(subject) }),
		...(policyId === undefined ? {} : { policyId }),
		...(limit === undefined ? {} : { limit }),
	});
}

/** Copy an actor once, before any wait: one identity is authorized and recorded. */
function captureActor(actor: ApprovalActor): {
	readonly subject: ResourceRef;
	readonly principals: readonly ResourceRef[];
} {
	return Object.freeze({
		subject: freezeRef(actor.subject),
		principals: Object.freeze([...(actor.principals ?? [])].map(freezeRef)),
	});
}

function isApprover(
	approvers: readonly ResourceRef[],
	actor: { readonly subject: ResourceRef; readonly principals: readonly ResourceRef[] },
): boolean {
	const identities = [actor.subject, ...actor.principals];
	return approvers.some((approver) => identities.some((identity) => sameRef(identity, approver)));
}

export function createApprovals(options: ApprovalsOptions): Approvals {
	const { store } = options;
	const tenant = options.tenant;
	if (typeof tenant !== "string" || tenant.length === 0)
		throw new TypeError("createApprovals needs a non-empty tenant from your trusted session");
	const guardrails = options.guardrails;
	const active = typeof guardrails === "function" ? guardrails : () => guardrails;
	/** Reads judge expiry by the store's clock, like every change does. */
	const storeTime = async () => (await store.now()).getTime();
	const ids = options.ids ?? (() => `apr_${randomUUID()}`);

	function view(request: ApprovalRequest, now: number): ApprovalRequest {
		const status = effectiveStatus(request, now);
		return status === request.status ? request : Object.freeze({ ...request, status });
	}

	/** The active approval policy `policyId`, or undefined when it is gone or no longer one. */
	function activePolicy(policyId: string): ApprovalPolicy | undefined {
		const policy = active().set.policies.find((entry) => entry.id === policyId);
		return policy?.status === "enforced" && policy.effect.type === "requireApproval"
			? (policy as ApprovalPolicy)
			: undefined;
	}

	function canApprove(request: ApprovalRequest, actor: ApprovalActor): boolean {
		const captured = captureActor(actor);
		return !sameRef(request.subject, captured.subject) && isApprover(request.approvers, captured);
	}

	function notFound(id: string): GuardrailsError {
		return new GuardrailsError("APPROVAL_NOT_FOUND", `no approval request ${id}`);
	}

	async function change(
		id: string,
		next: (current: ApprovalRequest, now: Date) => ApprovalRequest,
	): Promise<ApprovalRequest> {
		const written = await store.update(id, (stored, now) => {
			if (stored.tenant !== tenant) throw notFound(id);
			return next(view(stored, now.getTime()), now);
		});
		if (!written) throw notFound(id);
		return written;
	}

	function pendingOrThrow(current: ApprovalRequest): void {
		if (current.status === "expired")
			throw new GuardrailsError("APPROVAL_EXPIRED", "the approval request has expired");
		if (current.status !== "pending")
			throw new GuardrailsError("APPROVAL_NOT_PENDING", `the request is already ${current.status}`);
	}

	function resolve(
		input: { readonly requestId: string; readonly actor: ApprovalActor; readonly comment?: string },
		status: "approved" | "rejected",
	): Promise<ApprovalRequest> {
		const actor = captureActor(input.actor);
		const comment = input.comment;
		return change(input.requestId, (current, now) => {
			pendingOrThrow(current);
			if (sameRef(current.subject, actor.subject))
				throw new GuardrailsError("SELF_APPROVAL", "a requester cannot answer their own request");
			const policy = activePolicy(current.policyId);
			if (!policy || policyTerms(policy) !== current.terms)
				throw new GuardrailsError(
					"APPROVAL_STALE",
					"the policy's approval terms changed after this request was made",
				);
			// Authority comes from the active policy the terms digest matched, not the stored row.
			if (!isApprover(policy.effect.approvers, actor))
				throw new GuardrailsError(
					"NOT_AN_APPROVER",
					"the actor is not an approver of this request",
				);
			return Object.freeze({
				...current,
				status,
				resolution: Object.freeze({
					by: actor.subject,
					at: now.toISOString(),
					...(comment === undefined ? {} : { comment }),
					...(status === "approved"
						? {
								grantExpiresAt: new Date(
									now.getTime() + policy.effect.grantTtlSeconds * 1000,
								).toISOString(),
							}
						: {}),
				}),
			});
		});
	}

	/** The live grants of a subject, or with `match` only those given for that operation and reason. */
	async function loadGrants(
		requested: ResourceRef,
		match?: GrantMatch,
	): Promise<readonly ApprovalGrant[]> {
		const subject = freezeRef(requested);
		// Taken before the store's time is sampled, so the elapsed time covers the whole lookup.
		const taken = mark();
		const now = await storeTime();
		const at = new Date(now).toISOString();
		const rows = await store.list({
			status: "approved",
			subject,
			tenant,
			at,
			grantLiveAt: at,
			limit: GRANT_LIMIT,
		});
		return Object.freeze(
			rows.flatMap((row) => {
				const until = row.resolution?.grantExpiresAt;
				if (
					row.tenant !== tenant ||
					row.status !== "approved" ||
					!row.resolution ||
					!after(until, now)
				)
					return [];
				const operation = operationOf(row);
				if (match !== undefined) {
					if (
						operation.permission !== match.permission ||
						!sameRef(operation.resource, match.resource)
					)
						return [];
					const storedReason = row.reason;
					if (storedReason !== match.reason) return [];
				}
				return [
					loaded(
						Object.freeze({
							requestId: row.id,
							policyId: row.policyId,
							...operation,
							approvedBy: row.resolution.by,
							expiresAt: until as string,
							readAt: at,
						}),
						now,
						taken,
					),
				];
			}),
		);
	}

	// Throw through the store so a reason conflict aborts the whole batch. Only this queue
	// translates this exact error to a conflict. Storage and policy errors still propagate.
	const conflict = new Error("another approval reason is pending");
	function plan(input: Parameters<Approvals["request"]>[0], matchReason: boolean) {
		const { decision } = input;
		const missing: readonly PendingApproval[] = decision.approvals ?? [];
		if (decision.code !== "APPROVAL_REQUIRED" || missing.length === 0 || !decision.operation)
			throw new GuardrailsError("NOTHING_TO_APPROVE", "the decision does not need an approval");
		const operation = operationOf(decision.operation);
		// Check every missing approval before writing any request.
		const planned = missing.map((approval) => {
			const policy = activePolicy(approval.policyId);
			const terms = policy && policyTerms(policy);
			if (!policy || terms !== termsOf(approval))
				throw new GuardrailsError(
					"APPROVAL_STALE",
					`the decision was made under other terms of guardrail "${approval.policyId}"; check again`,
				);
			return { policy, terms, key: operationKey(tenant, policy.id, terms, operation) };
		});
		// Read once, before any wait: every request of this decision records the same reason.
		// An empty reason, such as an untouched form field, is no reason.
		const reason = input.reason || undefined;
		return planned.map(({ policy, terms, key }) => {
			const effect = policy.effect;
			// Checked again under the key lock, on both the create and the reuse path: a policy
			// edited while the open waited must not yield a request nobody can answer.
			const stillCurrent = () => {
				const current = activePolicy(policy.id);
				if (!current || policyTerms(current) !== terms)
					throw new GuardrailsError(
						"APPROVAL_STALE",
						`guardrail "${policy.id}" changed while its request was being opened; check again`,
					);
			};
			return {
				key,
				create(now: Date): ApprovalRequest {
					stillCurrent();
					return Object.freeze({
						id: ids(),
						tenant,
						key,
						policyId: policy.id,
						...(policy.revision === undefined ? {} : { revision: policy.revision }),
						terms,
						status: "pending",
						...operation,
						approvers: effect.approvers,
						...(reason === undefined ? {} : { reason }),
						createdAt: now.toISOString(),
						expiresAt: new Date(now.getTime() + effect.requestTtlSeconds * 1000).toISOString(),
						grantTtlSeconds: effect.grantTtlSeconds,
					});
				},
				isLive(row: ApprovalRequest, now: Date) {
					if (row.tenant !== tenant || effectiveStatus(row, now.getTime()) !== "pending")
						return false;
					stillCurrent();
					if (matchReason && row.reason !== reason) throw conflict;
					return true;
				},
			};
		});
	}

	const openMany = store.openMany?.bind(store);
	const approvals: Approvals = {
		canApprove,
		async request(input) {
			const created: ApprovalRequest[] = [];
			for (const { key, create, isLive } of plan(input, false))
				created.push(await store.open(key, create, isLive));
			return Object.freeze(created);
		},
		...(openMany
			? {
					async requestMatching(input: {
						readonly decision: GuardedDecision;
						readonly reason: string;
					}) {
						try {
							return Object.freeze(await openMany(plan(input, true)));
						} catch (error) {
							if (error === conflict) return undefined;
							throw error;
						}
					},
				}
			: {}),
		approve: (input) => resolve(input, "approved"),
		reject: (input) => resolve(input, "rejected"),
		cancel(input) {
			const actor = captureActor(input.actor);
			return change(input.requestId, (current, now) => {
				if (!sameRef(current.subject, actor.subject))
					throw new GuardrailsError("NOT_THE_REQUESTER", "only the requester can cancel a request");
				pendingOrThrow(current);
				return Object.freeze({
					...current,
					status: "cancelled",
					resolution: Object.freeze({ by: actor.subject, at: now.toISOString() }),
				});
			});
		},
		async get(requestId) {
			const stored = await store.get(requestId);
			return stored && stored.tenant === tenant ? view(stored, await storeTime()) : undefined;
		},
		async list(query = {}) {
			// Copied before the first await: a caller reusing its query object cannot change it.
			const filter = copyQuery(query);
			const now = await storeTime();
			const rows = await store.list({ ...filter, tenant, at: new Date(now).toISOString() });
			return rows.map((row) => view(row, now));
		},
		grantsFor: (requested) => loadGrants(requested),
	};
	const frozen = Object.freeze(approvals);
	matchingGrants.set(
		frozen,
		Object.freeze({
			version: 1,
			load: (subject: ResourceRef, permission: string, resource: ResourceRef, reason: string) =>
				loadGrants(subject, { permission, resource: freezeRef(resource), reason }),
		}),
	);
	return frozen;
}

/** Median seconds from request to approval, over answered requests. Undefined with none. */
export function medianApprovalWaitSeconds(
	requests: readonly ApprovalRequest[],
): number | undefined {
	const waits = requests
		.filter((row) => row.status === "approved" && row.resolution)
		.map((row) => (Date.parse(row.resolution?.at ?? "") - Date.parse(row.createdAt)) / 1000)
		.filter((value) => Number.isFinite(value) && value >= 0)
		.sort((left, right) => left - right);
	if (waits.length === 0) return undefined;
	const middle = Math.floor(waits.length / 2);
	return waits.length % 2 === 1
		? (waits[middle] as number)
		: ((waits[middle - 1] as number) + (waits[middle] as number)) / 2;
}
