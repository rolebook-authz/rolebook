/**
 * ROLEBOOK-76 grant writers and chain locking over an adapter-provided transaction session.
 *
 * Every function runs inside ONE caller-owned authority transaction (PostgreSQL SERIALIZABLE,
 * SQLite IMMEDIATE). SQL adapters implement `DelegationGrantSession` as plain persistence; every
 * semantic decision is made here through the shared grant model. Grant writes are never
 * delegable: only direct dispatch by the trusted, authenticated actor may issue, narrow or revoke.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	canonicalValueJson,
	definePolicy,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { isAgentRunKey } from "./agent-run-key.js";
import { validOpaqueId } from "./commands.js";
import { createGrantCursorSealer } from "./cursors.js";
import { rollbackDecisionSession } from "./decision-store.js";
import {
	DELEGATION_LIMITS,
	DELEGATED_PROFILES,
	type DelegatedDispatch,
	type DelegatedProfile,
	type DelegationAnchor,
	type DelegationGrantRecord,
	type DelegationTuple,
	type DelegationWitness,
	type Dispatch,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import { expiryFailure, type DelegatedExpiryEvidence } from "./delegated-expiry.js";
import {
	canonicalIssueRequest,
	captureDelegatedDispatch,
	checkLeafSelection,
	concreteField,
	concretePermission,
	decodeDelegationGrantRow,
	DELEGATION_TUPLE_CAPTURE_NODES,
	encodeDelegationGrantRow,
	isDelegationGrantModel,
	structuralFault,
	withinManagedTargetLimit,
	validateChain,
	type ChainValidation,
	type DelegationGrantModel,
	type DelegationGrantRow,
} from "./delegated-grants.js";
import {
	DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES,
	durableContextHasRequiredPrefixes,
	type DurableContextLoader,
	sessionFactFree,
	type DelegationFactClass,
	type DelegationFactRegistry,
} from "./delegation-fact-registry.js";

/** A redacted grant lifecycle event. No bounds, facts or free text. */
export interface DelegationAuditEvent {
	readonly tenantId: string;
	readonly eventId: string;
	readonly kind: "grant.issued" | "grant.narrowed" | "grant.revoked";
	readonly grantId: string;
	readonly rootId: string;
	readonly actorType: string;
	readonly actorId: string;
	readonly revision: number;
	readonly occurredAt: number;
}

/** The unsealed keyset and authorization predicate for one transaction-bound page. */
export interface DelegationGrantPageQuery {
	readonly tenantId: string;
	readonly audience: string;
	readonly actor: ResourceRef;
	/** Exclusive grant ID. An empty string starts from the beginning. */
	readonly after: string;
	readonly now: number;
	readonly role?: "representedSubject" | "issuer";
	readonly includeRevoked?: boolean;
	readonly includeExpired?: boolean;
	readonly includeInactive: boolean;
	/** Includes the one lookahead row. */
	readonly take: number;
}

export interface ListGrantsRequest {
	readonly role?: "representedSubject" | "issuer";
	readonly includeRevoked?: boolean;
	readonly includeExpired?: boolean;
	readonly limit: number;
	readonly cursor?: string;
	/** Include revoked, expired, and scheduled grants alongside currently active records. */
	readonly includeInactive?: boolean;
}

export interface DelegationGrantSummary {
	readonly id: string;
	readonly representedSubject: ResourceRef;
	readonly issuer: ResourceRef;
	readonly delegate: ResourceRef;
	readonly revision: number;
	readonly expiresAt: number;
	readonly status: "revoked" | "expired" | "scheduled" | "active";
}

export type ListGrantsResult =
	| {
			readonly ok: true;
			readonly grants: readonly DelegationGrantSummary[];
			readonly nextCursor?: string;
	  }
	| Exclude<GrantWriteResult, { readonly ok: true }>;

export interface GrantWriteKey {
	readonly tenantId: string;
	readonly actor: ResourceRef;
	readonly op: "issueRoot" | "issueChild";
	readonly idempotencyKey: string;
}
export interface GrantWriteReceipt {
	readonly intentDigest: string;
	readonly grantId: string;
}
export type IdempotentGrantWriteResult =
	| { readonly ok: true; readonly code: "APPLIED" | "ALREADY_APPLIED"; readonly grantId: string }
	| Exclude<GrantWriteResult, { ok: true }>;

/** Persistence an SQL adapter supplies for one open authority transaction. */
export interface DelegationGrantSession {
	readWrite?(key: GrantWriteKey): Promise<GrantWriteReceipt | undefined>;
	claimWrite?(key: GrantWriteKey, receipt: GrantWriteReceipt, now: number): Promise<boolean>;
	readonly decisionEvents?: import("./decision-store.js").DecisionEventSession;
	/** Advancing seal clock read now (PostgreSQL `clock_timestamp()`; SQLite's own millisecond clock). */
	sealInstant(): Promise<number>;
	/** Optional on legacy sessions. Inspection fails closed when absent. */
	listGrants?(query: DelegationGrantPageQuery): Promise<readonly unknown[]>;
	/** Unlocked discovery read of one row; `undefined` when absent. Never an authority read. */
	readGrant(tenantId: string, id: string): Promise<unknown>;
	/**
	 * Locks the rows in exactly the given root-to-leaf order (`share` for resolution, `update` for
	 * writers) and returns them in that order, `undefined` for an absent row.
	 */
	lockGrants(
		tenantId: string,
		ids: readonly string[],
		mode: "share" | "update",
	): Promise<readonly unknown[]>;
	insertGrant(row: DelegationGrantRow): Promise<void>;
	/** Compare-and-set on `revision`; false when the stored revision differs. */
	updateGrant(row: DelegationGrantRow, expectedRevision: number): Promise<boolean>;
	/** Revokes the grant and every live descendant (same root or direct parent); returns the count. */
	revokeSubtree(tenantId: string, grantId: string, at: number): Promise<number>;
	/** Revokes every live descendant of `rootId` deeper than `depth`; returns the count. */
	revokeDeeperThan(tenantId: string, rootId: string, depth: number, at: number): Promise<number>;
	appendAudit(event: DelegationAuditEvent): Promise<void>;
}

/** One frozen leaf selection from `discoverChain`; the only accepted input of `lockChain`. */
export interface DelegatedChainSelection {
	readonly tenantId: string;
	readonly dispatch: DelegatedDispatch;
	readonly trustedActor: ResourceRef;
	readonly profile: DelegatedProfile;
	readonly receivingAudience: string;
	readonly ids: readonly string[];
	readonly leaf: DelegationGrantRecord;
	/** Discovered represented subject to fence before `lockChain()`. */
	readonly representedSubject: ResourceRef;
	/** Discovered ordered delegates (root-to-leaf) to fence before `lockChain()`. */
	readonly delegates: readonly ResourceRef[];
}

export type LockedChain =
	| {
			readonly ok: true;
			readonly witness: DelegationWitness;
			readonly startedAt: number;
			/** Loads only the facts needed by the policy and tuples captured at chain lock. */
			loadContext(
				loader?: DurableContextLoader,
			): Promise<Readonly<Record<string, unknown>> | undefined>;
			/** The represented subject authorized by the locked chain. */
			readonly representedSubject: ResourceRef;
			/** Ordered delegates of the locked chain, root to leaf (ending with the actor). */
			readonly delegates: readonly ResourceRef[];
			readonly facts: {
				readonly classes: readonly DelegationFactClass[];
				readonly loaders: readonly string[];
				readonly registryDigest: string;
			};
	  }
	| (Exclude<ChainValidation, { readonly ok: true }> & { readonly startedAt?: number });

const selections = new WeakSet<DelegatedChainSelection>();

/** Trusted eligibility evidence for the named subjects in this transaction. */
export type DelegationEligibility = (subjects: readonly ResourceRef[]) => Promise<boolean>;

/**
 * Trusted, transaction-bound lookup of a resource's live incarnation within the authenticated
 * tenant. Implementations must read authoritative tenant-scoped state inside the active authority
 * transaction and return `{ incarnationId }` only when `resource` currently exists in `tenantId`,
 * or `undefined` when absent or owned by another tenant.
 */
export type DelegationAnchorResolver = (
	resource: ResourceRef,
) => Promise<{ readonly incarnationId: string } | undefined>;

export type GrantWriteResult =
	| { readonly ok: true; readonly grant: DelegationGrantRecord; readonly revoked?: number }
	| {
			readonly ok: false;
			readonly code: "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE" | "CONFLICT";
			/** Internal diagnostic only; never part of a public response. */
			readonly reason: string;
	  };

const failure = (
	code: "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE" | "CONFLICT",
	reason: string,
): Exclude<GrantWriteResult, { ok: true }> => Object.freeze({ ok: false as const, code, reason });

type ClaimIssuance = (
	grantId: string,
	now: number,
) => Promise<IdempotentGrantWriteResult | undefined>;

function replay(row: GrantWriteReceipt, digest: string): IdempotentGrantWriteResult {
	if (
		!validOpaqueId(row.grantId) ||
		typeof row.intentDigest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/.test(row.intentDigest)
	)
		return failure("UNAVAILABLE", "invalid_write_receipt");
	return row.intentDigest === digest
		? { ok: true, code: "ALREADY_APPLIED", grantId: row.grantId }
		: failure("CONFLICT", "different_intent");
}

export interface DelegationGrantServiceOptions {
	readonly listingCursorKey?: string | Uint8Array | readonly (string | Uint8Array)[];
	readonly model: DelegationGrantModel;
	readonly registry: DelegationFactRegistry;
	/**
	 * The trusted receiving audience this service answers for, taken from trusted service
	 * configuration (never from request input). Both the stored grant's audience and the caller's
	 * claimed audience must equal it.
	 */
	readonly receivingAudience: string;
}

export interface WriterInput {
	readonly session: DelegationGrantSession;
	readonly tenantId: string;
	/** The authenticated tenant actor from the trusted context. */
	readonly trustedActor: ResourceRef;
	readonly dispatch: Dispatch;
}

/**
 * Issuance adds authority, so it requires current eligibility of every party it names, trusted
 * tenant provenance and live incarnation verification for every named anchor, and the static fact
 * gate. Narrowing and revocation only remove authority and never wait on eligibility or anchor
 * lookups: a safety reduction must not be blocked by an identity or resource outage.
 */
export interface IssueInput extends WriterInput {
	readonly expiry?: DelegatedExpiryEvidence;
	readonly policy: RolebookPolicy;
	readonly eligible: DelegationEligibility;
	/** Verifies tenant ownership and live incarnation of every anchor named by the grant. */
	readonly resolveAnchor: DelegationAnchorResolver;
	readonly request: unknown;
}

type IssueFacts = Pick<IssueInput, "policy" | "eligible" | "resolveAnchor" | "expiry">;
export type KeyedIssueInput = (
	| IssueInput
	| (WriterInput & { readonly request: unknown; readonly loadAuthority: () => Promise<IssueFacts> })
) & { readonly idempotencyKey: string };

/** Eager library inputs are snapshotted before lookup. Wire callers load transaction-bound authority, including actor eligibility on replay. */
function issueFacts(input: IssueInput | KeyedIssueInput) {
	if ("loadAuthority" in input) {
		const load = input.loadAuthority;
		const snapshot = async () => {
			const { policy, eligible, resolveAnchor, expiry } = await load();
			return { policy: snapshotPolicy(policy), eligible, resolveAnchor, expiry };
		};
		let pending: ReturnType<typeof snapshot> | undefined;
		return () => {
			pending ??= snapshot();
			return pending;
		};
	}
	const facts = {
		expiry: input.expiry,
		policy: snapshotPolicy(input.policy),
		eligible: input.eligible,
		resolveAnchor: input.resolveAnchor,
	};
	return () => facts;
}
const RETRYABLE_DB_CODES = new Set([
	"40001",
	"40P01",
	"SQLITE_BUSY",
	"SQLITE_LOCKED",
	"SQLITE_BUSY_SNAPSHOT",
	"SQLITE_BUSY_RECOVERY",
]);

/** Internal helper shared with `delegated-check.ts` so retryable DB errors propagate to retry wrappers. */
export function isRetryableTransactionError(error: unknown): boolean {
	let current: unknown = error;
	const seen = new Set<object>();
	for (let depth = 0; depth < 6; depth += 1) {
		if (!current || typeof current !== "object" || seen.has(current)) return false;
		seen.add(current);
		const candidate = current as { readonly code?: unknown; readonly cause?: unknown };
		if (typeof candidate.code === "string" && RETRYABLE_DB_CODES.has(candidate.code)) return true;
		current = candidate.cause;
	}
	return false;
}

function snapshotPolicy(raw: unknown): RolebookPolicy | undefined {
	try {
		return definePolicy(raw as Parameters<typeof definePolicy>[0]);
	} catch {
		return undefined;
	}
}

/**
 * Grant writes are never delegable. The dispatch and the trusted actor are captured once; the
 * returned frozen actor is the only one any writer uses afterwards.
 */
function directOnly(input: {
	readonly tenantId: string;
	readonly trustedActor: ResourceRef;
	readonly dispatch: Dispatch;
}): ReturnType<typeof failure> | ResourceRef {
	const dispatch = captureUntrusted(input.dispatch);
	if (
		dispatch === null ||
		typeof dispatch !== "object" ||
		Array.isArray(dispatch) ||
		(dispatch as { mode?: unknown }).mode !== "direct" ||
		Object.keys(dispatch).length !== 1
	)
		return failure("REFUSED", "never_delegated");
	const actor = captureUntrusted(input.trustedActor) as Partial<ResourceRef> | undefined;
	if (
		!validOpaqueId(input.tenantId) ||
		actor === null ||
		typeof actor !== "object" ||
		Object.keys(actor).length !== 2 ||
		!validOpaqueId(actor.type) ||
		!validOpaqueId(actor.id)
	)
		return failure("INVALID_REQUEST", "malformed_scope");
	return actor as ResourceRef;
}

const isFailure = (
	value: ReturnType<typeof failure> | ResourceRef,
): value is ReturnType<typeof failure> => Object.hasOwn(value, "ok");

const sameParty = (left: ResourceRef, right: ResourceRef) =>
	left.type === right.type && left.id === right.id;

async function eligibility(
	eligible: DelegationEligibility,
	subjects: readonly ResourceRef[],
): Promise<"ok" | "REFUSED" | "UNAVAILABLE"> {
	if (typeof eligible !== "function") return "UNAVAILABLE";
	try {
		const result = await eligible(subjects);
		return result === true ? "ok" : result === false ? "REFUSED" : "UNAVAILABLE";
	} catch (error) {
		if (isRetryableTransactionError(error)) throw error;
		return "UNAVAILABLE";
	}
}

interface AnchorCheckItem {
	readonly resource: ResourceRef;
	readonly incarnationId: string;
}

type AnchorVerificationResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly code: "REFUSED" | "UNAVAILABLE"; readonly reason: string };

async function verifyIncarnations(
	resolveAnchor: DelegationAnchorResolver,
	items: readonly AnchorCheckItem[],
	failureCode: "REFUSED" | "UNAVAILABLE",
	cache: Map<string, string | undefined>,
): Promise<AnchorVerificationResult> {
	if (typeof resolveAnchor !== "function")
		return Object.freeze({
			ok: false as const,
			code: "UNAVAILABLE" as const,
			reason: "anchor_unavailable",
		});
	for (const item of items) {
		const ref = Object.freeze({ type: item.resource.type, id: item.resource.id });
		const key = canonicalValueJson([ref.type, ref.id]);
		let liveIncarnation: string | undefined;
		if (cache.has(key)) {
			liveIncarnation = cache.get(key);
		} else {
			let raw: unknown;
			try {
				raw = await resolveAnchor(ref);
			} catch (error) {
				if (isRetryableTransactionError(error)) throw error;
				return Object.freeze({
					ok: false as const,
					code: "UNAVAILABLE" as const,
					reason: "anchor_unavailable",
				});
			}
			if (raw === undefined) {
				cache.set(key, undefined);
				liveIncarnation = undefined;
			} else {
				const captured = captureUntrusted(raw, { maxNodes: 8 });
				if (
					captured === undefined ||
					captured === null ||
					typeof captured !== "object" ||
					Array.isArray(captured) ||
					Object.keys(captured).length !== 1 ||
					!validOpaqueId((captured as { readonly incarnationId?: unknown }).incarnationId)
				)
					return Object.freeze({
						ok: false as const,
						code: "UNAVAILABLE" as const,
						reason: "anchor_unavailable",
					});
				liveIncarnation = (captured as { readonly incarnationId: string }).incarnationId;
				cache.set(key, liveIncarnation);
			}
		}
		if (liveIncarnation === undefined)
			return Object.freeze({
				ok: false as const,
				code: failureCode,
				reason: "anchor_provenance",
			});
		if (liveIncarnation !== item.incarnationId)
			return Object.freeze({
				ok: false as const,
				code: failureCode,
				reason: "anchor_incarnation",
			});
	}
	return Object.freeze({ ok: true as const });
}

function chainAnchorItems(chain: readonly DelegationGrantRecord[]): readonly AnchorCheckItem[] {
	const items: AnchorCheckItem[] = [];
	for (const grant of chain) {
		for (const anchor of grant.bounds.anchors) {
			items.push({ resource: anchor.resource, incarnationId: anchor.incarnationId });
		}
	}
	return items;
}

export function validTupleShape(tuple: unknown): tuple is DelegationTuple {
	if (tuple === null || typeof tuple !== "object" || Array.isArray(tuple)) return false;
	const candidate = tuple as Record<string, unknown>;
	const keys = Object.keys(candidate);
	if (
		!keys.every(
			(k) =>
				k === "permission" ||
				k === "resource" ||
				k === "incarnationId" ||
				k === "ancestry" ||
				k === "field",
		) ||
		!Object.hasOwn(candidate, "permission") ||
		!Object.hasOwn(candidate, "resource") ||
		!Object.hasOwn(candidate, "incarnationId") ||
		!Object.hasOwn(candidate, "ancestry")
	)
		return false;
	const res = candidate.resource;
	if (
		!concretePermission(candidate.permission) ||
		res === null ||
		typeof res !== "object" ||
		Array.isArray(res) ||
		Object.keys(res).length !== 2 ||
		!validOpaqueId((res as Partial<ResourceRef>).type) ||
		!validOpaqueId((res as Partial<ResourceRef>).id) ||
		!validOpaqueId(candidate.incarnationId) ||
		!Array.isArray(candidate.ancestry) ||
		candidate.ancestry.length > DELEGATION_LIMITS.maxAncestry
	)
		return false;
	for (const ancestor of candidate.ancestry as readonly unknown[]) {
		if (
			ancestor === null ||
			typeof ancestor !== "object" ||
			Array.isArray(ancestor) ||
			Object.keys(ancestor).length !== 3 ||
			!validOpaqueId((ancestor as { readonly type?: unknown }).type) ||
			!validOpaqueId((ancestor as { readonly id?: unknown }).id) ||
			!validOpaqueId((ancestor as { readonly incarnationId?: unknown }).incarnationId)
		)
			return false;
	}
	return !Object.hasOwn(candidate, "field") || concreteField(candidate.field);
}

function tupleIncarnationItems(tuples: readonly DelegationTuple[]): readonly AnchorCheckItem[] {
	const items: AnchorCheckItem[] = [];
	for (const tuple of tuples) {
		items.push({ resource: tuple.resource, incarnationId: tuple.incarnationId });
		for (const ancestor of tuple.ancestry) {
			items.push({
				resource: { type: ancestor.type, id: ancestor.id },
				incarnationId: ancestor.incarnationId,
			});
		}
	}
	return items;
}

/** Decodes rows locked root-to-leaf; any absent or unreadable dependent row is unavailable. */
function decodeLocked(rows: readonly unknown[]): DelegationGrantRecord[] | undefined {
	const decoded = rows.map((row) =>
		row === undefined ? undefined : decodeDelegationGrantRow(row),
	);
	return decoded.some((grant) => grant === undefined)
		? undefined
		: (decoded as DelegationGrantRecord[]);
}

function chainIds(grant: DelegationGrantRecord): string[] {
	return grant.parentId === null ? [grant.id] : [grant.rootId, grant.id];
}

function discoveredDelegates(leaf: DelegationGrantRecord): readonly ResourceRef[] {
	const actor = Object.freeze({ type: leaf.delegate.type, id: leaf.delegate.id });
	if (leaf.parentId === null) return Object.freeze([actor]);
	const intermediate = Object.freeze({ type: leaf.issuer.type, id: leaf.issuer.id });
	return Object.freeze([intermediate, actor]);
}

export interface DiscoverChainInput {
	readonly session: DelegationGrantSession;
	readonly tenantId: string;
	readonly trustedActor: ResourceRef;
	readonly dispatch: unknown;
	readonly profile: DelegatedProfile;
}

export type DiscoverChainResult =
	| { readonly ok: true; readonly selection: DelegatedChainSelection }
	| { readonly ok: false; readonly code: "REFUSED"; readonly reason: string };

export interface LockChainInput {
	readonly session: DelegationGrantSession;
	readonly selection: DelegatedChainSelection;
	readonly tuples: readonly DelegationTuple[];
	/** The exact (tenant) policy the transaction evaluates; the fact gate runs against it. */
	readonly policy: RolebookPolicy;
	/** Verifies tenant ownership and live incarnation of every chain anchor and tuple resource/ancestor. */
	readonly resolveAnchor: DelegationAnchorResolver;
}

type ServiceCheckInput = Omit<
	import("./delegated-check.js").DelegatedCheckInput,
	"session" | "decisionAudit" | "service"
>;
export interface DelegationGrantService {
	checkStrict<Tx>(
		adapter: import("./strict-delegated-check.js").StrictCheckAdapter<Tx>,
		load: (tx: Tx) => ServiceCheckInput | Promise<ServiceCheckInput>,
		options?: { readonly deadlineMs?: number; readonly onInternalError?: (error: unknown) => void },
	): Promise<import("./delegated-authority-types.js").DelegatedDecision>;
	readonly receivingAudience: string;
	/**
	 * Lists grants for the direct actor as represented subject or issuer within receivingAudience.
	 * Like narrow and revoke, inspection skips the eligibility check so self-service remains
	 * available during identity provider outages. Hosts that bar deprovisioned users from
	 * inspection must enforce eligibility before calling.
	 */
	listGrants(
		input: WriterInput & { readonly request: ListGrantsRequest },
	): Promise<ListGrantsResult>;
	/**
	 * The four grant writes are bound to receivingAudience. issueRoot refuses a requested audience
	 * other than receivingAudience (`REFUSED`, reason `audience`); issueChild, narrow and revoke
	 * answer a grant of another audience as they answer an unknown one (`REFUSED`, reason
	 * `unknown`), before any grant row is locked.
	 */
	issueRoot(input: KeyedIssueInput): Promise<IdempotentGrantWriteResult>;
	issueRoot(input: IssueInput): Promise<GrantWriteResult>;
	issueChild(
		input: KeyedIssueInput & { readonly parentId: string },
	): Promise<IdempotentGrantWriteResult>;
	issueChild(input: IssueInput & { readonly parentId: string }): Promise<GrantWriteResult>;
	narrow(
		input: WriterInput & {
			readonly policy: RolebookPolicy;
			readonly grantId: string;
			readonly expectedRevision: number;
			readonly request: unknown;
		},
	): Promise<GrantWriteResult>;
	revoke(input: WriterInput & { readonly grantId: string }): Promise<GrantWriteResult>;
}

/** Internal service with low-level chain discovery/locking and full profile support. */
export interface InternalDelegationGrantService extends DelegationGrantService {
	discoverChain(input: DiscoverChainInput): Promise<DiscoverChainResult>;
	lockChain(input: LockChainInput): Promise<LockedChain>;
}

export interface InternalDelegationResolver {
	readonly registry: DelegationFactRegistry;
	discoverChain(input: DiscoverChainInput): Promise<DiscoverChainResult>;
	lockChain(input: LockChainInput): Promise<LockedChain>;
}

const internalResolvers = new WeakMap<DelegationGrantService, InternalDelegationResolver>();
const tenantWideRevokers = new WeakMap<
	DelegationGrantService,
	(input: WriterInput & { readonly grantId: string }) => Promise<GrantWriteResult>
>();

/**
 * Revokes a grant of any audience, for trusted host cleanup such as removing a tenant member:
 * the same relation check, subtree sweep and audit event as `revoke`, without the comparison
 * with `receivingAudience`. Never dispatch a request to it: `revoke` is the caller-facing path.
 */
export async function revokeDelegationGrantOfAnyAudience(
	service: DelegationGrantService,
	input: WriterInput & { readonly grantId: string },
): Promise<GrantWriteResult> {
	const revokeAny = tenantWideRevokers.get(service);
	if (!revokeAny) throw new TypeError("Unknown delegation grant service");
	return revokeAny(input);
}

type AgentRunRootIssuer = (input: KeyedIssueInput) => Promise<IdempotentGrantWriteResult>;
const agentRunRootIssuers = new WeakMap<DelegationGrantService, AgentRunRootIssuer>();

/**
 * Internal seam of the agent-run facade: `issueRoot` for derived agent-run keys only, or
 * `undefined` for a service this copy of the package did not create.
 */
export function agentRunRootIssuer(
	service: DelegationGrantService,
): AgentRunRootIssuer | undefined {
	return agentRunRootIssuers.get(service);
}

type AgentRunRootPreview = (
	input: IssueInput,
) => Promise<{ readonly ok: true } | ReturnType<typeof failure>>;
const agentRunRootPreviews = new WeakMap<DelegationGrantService, AgentRunRootPreview>();

/**
 * Internal seam of mandate requests: every check `issueRoot` makes before it writes, and nothing
 * else. It reads through the same transaction, claims no key and stores no grant.
 */
export function agentRunRootPreview(
	service: DelegationGrantService,
): AgentRunRootPreview | undefined {
	return agentRunRootPreviews.get(service);
}

const factRegistries = new WeakMap<DelegationGrantService, DelegationFactRegistry>();

/** Internal seam of mandate requests: the fact registry this service gates every policy with. */
export function grantFactRegistry(
	service: DelegationGrantService,
): DelegationFactRegistry | undefined {
	return factRegistries.get(service);
}

/** Internal lookup used by `checkDelegated()`; returns `undefined` for forged service objects. */
export function getInternalDelegationResolver(
	service: DelegationGrantService,
): InternalDelegationResolver | undefined {
	return internalResolvers.get(service);
}

function buildDelegationGrantService(
	options: DelegationGrantServiceOptions,
	publicSurface: boolean,
): InternalDelegationGrantService {
	if (options === null || typeof options !== "object")
		throw new TypeError("Invalid delegation grant service options");
	const { model, registry, receivingAudience } = options;
	if (!isDelegationGrantModel(model) || !registry || !validOpaqueId(receivingAudience))
		throw new TypeError("Invalid delegation grant service options");

	const factGate = (policy: RolebookPolicy, grant: DelegationGrantRecord) =>
		sessionFactFree(
			policy,
			grant.bounds.operations.map((op) => ({ permission: op.permission })),
			registry,
		).ok;

	const audit = (
		session: DelegationGrantSession,
		kind: DelegationAuditEvent["kind"],
		grant: DelegationGrantRecord,
		actor: ResourceRef,
		at: number,
	) =>
		session.appendAudit(
			Object.freeze({
				tenantId: grant.tenantId,
				eventId: randomUUID(),
				kind,
				grantId: grant.id,
				rootId: grant.rootId,
				actorType: actor.type,
				actorId: actor.id,
				revision: grant.revision,
				occurredAt: at,
			}),
		);

	/** Locks the target's chain for narrow/revoke after an unlocked discovery read. */
	const lockForWrite = async (
		session: DelegationGrantSession,
		tenantId: string,
		grantId: string,
		relates: (discovered: DelegationGrantRecord) => boolean,
		anyAudience = false,
	): Promise<DelegationGrantRecord[] | GrantWriteResult> => {
		if (!validOpaqueId(grantId)) return failure("INVALID_REQUEST", "malformed_request");
		const discovered = decodeDelegationGrantRow(await session.readGrant(tenantId, grantId));
		// Unknown, unreadable, unrelated and other-audience targets refuse identically, before any
		// row is locked or any dependent row is read: an unrelated actor holding a grant id learns
		// nothing and cannot take FOR UPDATE locks on another party's chain, and this service
		// manages only grants for its own receivingAudience. The relation is re-checked by the
		// model on the locked rows.
		if (
			!discovered ||
			discovered.tenantId !== tenantId ||
			discovered.id !== grantId ||
			(!anyAudience && discovered.audience !== receivingAudience) ||
			!relates(discovered)
		)
			return failure("REFUSED", "unknown");
		const ids = chainIds(discovered);
		const chain = decodeLocked(await session.lockGrants(tenantId, ids, "update"));
		if (
			!chain ||
			chain.some((grant, index) => grant.id !== ids[index]) ||
			chainIds(chain.at(-1) as DelegationGrantRecord).join("\u0000") !== ids.join("\u0000") ||
			structuralFault(chain, tenantId) !== undefined ||
			(!anyAudience && chain.some((grant) => grant.audience !== receivingAudience))
		)
			return failure("UNAVAILABLE", "corrupt_chain");
		return chain;
	};

	const discoverChain = async (input: DiscoverChainInput): Promise<DiscoverChainResult> => {
		const { session, tenantId, profile } = input;
		const dispatch = captureDelegatedDispatch(input.dispatch);
		const trustedActor = captureUntrusted(input.trustedActor) as ResourceRef | undefined;
		const refusal = (reason: string) =>
			Object.freeze({ ok: false as const, code: "REFUSED" as const, reason });
		if (
			!dispatch ||
			!validOpaqueId(tenantId) ||
			trustedActor === undefined ||
			!DELEGATED_PROFILES.includes(profile)
		)
			return refusal("malformed");
		const leaf = decodeDelegationGrantRow(await session.readGrant(tenantId, dispatch.grantId));
		const selected = checkLeafSelection(
			leaf && leaf.tenantId === tenantId ? leaf : undefined,
			dispatch,
			trustedActor,
			profile,
			receivingAudience,
		);
		if (!selected.ok) return selected;
		const found = leaf as DelegationGrantRecord;

		const selection: DelegatedChainSelection = Object.freeze({
			tenantId,
			dispatch,
			trustedActor: Object.freeze({ type: trustedActor.type, id: trustedActor.id }),
			profile,
			receivingAudience,
			ids: Object.freeze(chainIds(found)),
			leaf: found,
			representedSubject: Object.freeze({
				type: found.rootSubject.type,
				id: found.rootSubject.id,
			}),
			delegates: discoveredDelegates(found),
		});
		selections.add(selection);
		return Object.freeze({ ok: true as const, selection });
	};

	const lockChain = async (input: LockChainInput): Promise<LockedChain> => {
		const { session, selection, resolveAnchor } = input;
		if (!selections.has(selection) || selection.receivingAudience !== receivingAudience)
			return Object.freeze({ ok: false as const, code: "REFUSED" as const, reason: "malformed" });
		const { tenantId, dispatch, trustedActor, profile, ids } = selection;
		const tuples = captureUntrusted(input.tuples, {
			maxNodes: DELEGATION_TUPLE_CAPTURE_NODES,
		}) as readonly DelegationTuple[] | undefined;
		const unavailable = (reason: string) =>
			Object.freeze({ ok: false as const, code: "UNAVAILABLE" as const, reason });
		const policy = snapshotPolicy(input.policy);
		if (!policy) return unavailable("invalid_policy");
		const chain = decodeLocked(await session.lockGrants(tenantId, ids, "share"));
		const lockedLeaf = chain?.at(-1);
		// The locked rows must be exactly the discovered leaf's root-to-leaf chain; any other shape
		// (reordered, truncated, re-parented, foreign tenant) is corrupt evidence, not a refusal.
		if (
			!chain ||
			!lockedLeaf ||
			chain.some((grant, index) => grant.id !== ids[index]) ||
			lockedLeaf.id !== dispatch.grantId ||
			chainIds(lockedLeaf).join("\u0000") !== ids.join("\u0000") ||
			structuralFault(chain, tenantId) !== undefined
		)
			return unavailable("corrupt_chain");
		const selected = checkLeafSelection(
			lockedLeaf,
			dispatch,
			trustedActor,
			profile,
			receivingAudience,
		);
		if (!selected.ok) return selected;
		const root = chain[0] as DelegationGrantRecord;
		const lockedSubject = Object.freeze({
			type: root.rootSubject.type,
			id: root.rootSubject.id,
		});
		const lockedDelegates = Object.freeze(
			chain.map((grant) => Object.freeze({ type: grant.delegate.type, id: grant.delegate.id })),
		);
		// Revalidate that the locked chain's represented subject and ordered delegates still match
		// the identities fenced before lockChain() acquired row locks.
		if (
			!sameParty(lockedSubject, selection.representedSubject) ||
			lockedDelegates.length !== selection.delegates.length ||
			lockedDelegates.some((delegate, index) => {
				const expected = selection.delegates[index];
				return expected === undefined || !sameParty(delegate, expected);
			})
		)
			return unavailable("chain_changed");
		if (
			!Array.isArray(tuples) ||
			tuples.length === 0 ||
			tuples.length > DELEGATION_LIMITS.maxTuples ||
			!tuples.every(validTupleShape)
		)
			return Object.freeze({
				ok: false as const,
				code: "REFUSED" as const,
				reason: "malformed_tuples",
			});
		if (!withinManagedTargetLimit(profile, tuples))
			return Object.freeze({
				ok: false as const,
				code: "REFUSED" as const,
				reason: "managed_update_limit",
			});
		// Stage 7 (Q10): verify EVERY named anchor across every grant in the chain (not only the
		// anchor matching the tuple) AND every tuple resource/ancestor incarnation against trusted
		// transaction-bound state. Stored foreign or stale-incarnation dependencies are UNAVAILABLE.
		const anchorCache = new Map<string, string | undefined>();
		const storedAnchorCheck = await verifyIncarnations(
			resolveAnchor,
			chainAnchorItems(chain),
			"UNAVAILABLE",
			anchorCache,
		);
		if (!storedAnchorCheck.ok) return unavailable(storedAnchorCheck.reason);
		const tupleIncarnationCheck = await verifyIncarnations(
			resolveAnchor,
			tupleIncarnationItems(tuples),
			"UNAVAILABLE",
			anchorCache,
		);
		if (!tupleIncarnationCheck.ok) return unavailable(tupleIncarnationCheck.reason);
		const now = await session.sealInstant();
		const result = validateChain({
			tenantId,
			delegableOperations: model.delegableOperations,
			receivingAudience,
			chain,
			profile,
			tuples,
			now,
		});
		if (!result.ok) return { ...result, startedAt: now };
		// Every tuple is valid here; the static gate runs on the exact snapshotted policy.
		const gate = sessionFactFree(policy, tuples, registry);
		if (!gate.ok) return { ...unavailable("fact_gate"), startedAt: now };
		return Object.freeze({
			...result,
			async loadContext(loader?: DurableContextLoader) {
				if (!gate.loaders.length) return undefined;
				if (typeof loader !== "function") throw new Error("Missing durable context loader");
				const captured = captureUntrusted(await loader(gate.loaders), {
					maxNodes: DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES,
				});
				if (
					!captured ||
					typeof captured !== "object" ||
					Array.isArray(captured) ||
					!durableContextHasRequiredPrefixes(registry, gate.loaders, captured, policy, tuples)
				)
					throw new Error("Incomplete delegated context");
				return captured;
			},
			startedAt: now,
			representedSubject: lockedSubject,
			delegates: lockedDelegates,
			facts: Object.freeze({
				classes: gate.classes,
				loaders: gate.loaders,
				registryDigest: registry.digest,
			}),
		});
	};

	async function beginIssue(
		input: IssueInput | KeyedIssueInput,
		actor: ResourceRef,
		tenantId: string,
		session: DelegationGrantSession,
		request: ReturnType<typeof captureUntrusted>,
		loadFacts: ReturnType<typeof issueFacts>,
		parentId?: string,
		admits: (value: unknown) => value is string = validOpaqueId,
	) {
		if (!("idempotencyKey" in input)) return undefined;
		const idempotencyKey: unknown = Object.getOwnPropertyDescriptor(input, "idempotencyKey")?.value;
		if (!admits(idempotencyKey) || request === undefined)
			return failure("INVALID_REQUEST", "malformed_request");
		const { readWrite, claimWrite } = session;
		if (typeof readWrite !== "function" || typeof claimWrite !== "function")
			return failure("UNAVAILABLE", "missing_write_store");
		const key: GrantWriteKey = {
			tenantId,
			actor,
			op: parentId === undefined ? "issueRoot" : "issueChild",
			idempotencyKey,
		};
		const canonical = canonicalIssueRequest(request, parentId !== undefined);
		if (!canonical.ok) return canonical;
		const hash = createHash("sha256")
			.update(
				canonicalValueJson({
					v: "rolebook/delegation-write/v1",
					receivingAudience,
					parentId: parentId ?? null,
					request: canonical.request,
				}),
			)
			.digest("hex");
		const digest = `sha256:${hash}`;
		const { eligible, expiry } = await loadFacts();
		const fence = await eligibility(eligible, [actor]);
		if (fence !== "ok") return failure(fence, "eligibility");
		const existing = await readWrite.call(session, key);
		if (existing) {
			const denied =
				expiry === undefined ? undefined : expiryFailure(expiry, await session.sealInstant());
			return denied ? failure(denied, "eligibility") : replay(existing, digest);
		}
		return async (grantId: string, now: number) => {
			if (await claimWrite.call(session, key, { grantId, intentDigest: digest }, now))
				return undefined;
			const winner = await readWrite.call(session, key);
			// A concurrent unique-key winner can be invisible in this transaction's snapshot.
			// Abort and replay from a fresh serializable transaction.
			if (!winner)
				throw Object.assign(new Error("Concurrent grant receipt outside transaction snapshot"), {
					code: "40001",
				});
			return replay(winner, digest);
		};
	}
	async function persistIssue(
		session: DelegationGrantSession,
		grant: DelegationGrantRecord,
		actor: ResourceRef,
		now: number,
		claim: ClaimIssuance | undefined,
	): Promise<IdempotentGrantWriteResult | GrantWriteResult> {
		try {
			const winner = await claim?.(grant.id, now);
			if (winner) return winner;
			await session.insertGrant(encodeDelegationGrantRow(grant));
			await audit(session, "grant.issued", grant, actor, now);
			return claim
				? { ok: true, code: "APPLIED", grantId: grant.id }
				: Object.freeze({ ok: true, grant });
		} catch (error) {
			rollbackDecisionSession(session, error);
			throw error;
		}
	}
	function issueRoot(input: KeyedIssueInput): Promise<IdempotentGrantWriteResult>;
	function issueRoot(input: IssueInput): Promise<GrantWriteResult>;
	function issueRoot(
		input: IssueInput | KeyedIssueInput,
	): Promise<IdempotentGrantWriteResult | GrantWriteResult> {
		return issueRootWithin(input, validOpaqueId);
	}
	/** A keyed input always answers with a keyed result, so the narrowing below is sound. */
	const issueAgentRunRoot: AgentRunRootIssuer = (input) =>
		issueRootWithin(input, isAgentRunKey) as Promise<IdempotentGrantWriteResult>;
	async function issueRootWithin(
		input: IssueInput | KeyedIssueInput,
		admits: (value: unknown) => value is string,
	): Promise<IdempotentGrantWriteResult | GrantWriteResult> {
		// Capture all input fields once synchronously before any await so mutating the caller's
		// options object while pending cannot redirect tenant, session, or callbacks.
		const { session, tenantId, trustedActor, dispatch } = input;
		const actor = directOnly({ tenantId, trustedActor, dispatch });
		if (isFailure(actor)) return actor;
		const request = captureUntrusted(input.request);
		const loadFacts = issueFacts(input);
		const claim = await beginIssue(
			input,
			actor,
			tenantId,
			session,
			request,
			loadFacts,
			undefined,
			admits,
		);
		if (claim && typeof claim !== "function") return claim;
		const authorized = await authorizeRoot(session, tenantId, actor, request, await loadFacts());
		if (!authorized.ok) return authorized;
		return persistIssue(session, authorized.grant, actor, authorized.now, claim);
	}
	const previewAgentRunRoot: AgentRunRootPreview = async (input) => {
		const { session, tenantId, trustedActor, dispatch } = input;
		const actor = directOnly({ tenantId, trustedActor, dispatch });
		if (isFailure(actor)) return actor;
		const request = captureUntrusted(input.request);
		const facts = await issueFacts(input)();
		const authorized = await authorizeRoot(session, tenantId, actor, request, facts);
		return authorized.ok ? { ok: true } : authorized;
	};
	/** Whether `actor` may issue this root grant now. It changes nothing. */
	async function authorizeRoot(
		session: DelegationGrantSession,
		tenantId: string,
		actor: ResourceRef,
		request: ReturnType<typeof captureUntrusted>,
		facts: Awaited<ReturnType<ReturnType<typeof issueFacts>>>,
	) {
		const { policy, eligible: eligibleFn, resolveAnchor, expiry } = facts;
		if (!policy) return failure("UNAVAILABLE", "invalid_policy");
		const now = await session.sealInstant();
		const issued = model.issueRoot({
			tenantId,
			actor,
			request,
			policy,
			now,
		});
		if (!issued.ok) return issued;
		// This service issues only grants it can itself honor, list, narrow and revoke.
		if (issued.grant.audience !== receivingAudience) return failure("REFUSED", "audience");
		if (!factGate(policy, issued.grant)) return failure("UNAVAILABLE", "fact_gate");
		const eligible = await eligibility(eligibleFn, [actor, issued.grant.delegate]);
		if (eligible !== "ok") return failure(eligible, "eligibility");
		const anchorCheck = await verifyIncarnations(
			resolveAnchor,
			issued.grant.bounds.anchors.map((anchor: DelegationAnchor) => ({
				resource: anchor.resource,
				incarnationId: anchor.incarnationId,
			})),
			"REFUSED",
			new Map(),
		);
		if (!anchorCheck.ok) return failure(anchorCheck.code, anchorCheck.reason);
		// Eligibility can wait for a lock and adds evidence, so its expiry is judged at a new instant.
		const expired = expiryFailure(expiry, await session.sealInstant());
		if (expired) return failure(expired, "eligibility");
		return { ok: true as const, grant: issued.grant, now };
	}

	function issueChild(
		input: KeyedIssueInput & { readonly parentId: string },
	): Promise<IdempotentGrantWriteResult>;
	function issueChild(input: IssueInput & { readonly parentId: string }): Promise<GrantWriteResult>;
	async function issueChild(
		input: (IssueInput | KeyedIssueInput) & { readonly parentId: string },
	): Promise<IdempotentGrantWriteResult | GrantWriteResult> {
		const { session, tenantId, trustedActor, dispatch, parentId } = input;
		const actor = directOnly({ tenantId, trustedActor, dispatch });
		if (isFailure(actor)) return actor;
		if (!validOpaqueId(parentId)) return failure("INVALID_REQUEST", "malformed_request");
		const request = captureUntrusted(input.request);
		const loadFacts = issueFacts(input);
		const claim = await beginIssue(input, actor, tenantId, session, request, loadFacts, parentId);
		if (claim && typeof claim !== "function") return claim;
		const { policy, eligible: eligibleFn, resolveAnchor, expiry } = await loadFacts();
		if (!policy) return failure("UNAVAILABLE", "invalid_policy");
		// Stage 1: unlocked discovery of the parent grant before any lock or eligibility fence.
		const discovered = decodeDelegationGrantRow(await session.readGrant(tenantId, parentId));
		if (
			!discovered ||
			discovered.tenantId !== tenantId ||
			discovered.id !== parentId ||
			discovered.audience !== receivingAudience ||
			!sameParty(discovered.delegate, actor)
		)
			return failure("REFUSED", "unknown");
		if (
			request === undefined ||
			request === null ||
			typeof request !== "object" ||
			Array.isArray(request) ||
			!Object.hasOwn(request, "delegate")
		)
			return failure("INVALID_REQUEST", "malformed_request");
		const rawDelegate = (request as { readonly delegate?: unknown }).delegate;
		if (
			rawDelegate === null ||
			typeof rawDelegate !== "object" ||
			Array.isArray(rawDelegate) ||
			Object.keys(rawDelegate).length !== 2 ||
			!validOpaqueId((rawDelegate as Partial<ResourceRef>).type) ||
			!validOpaqueId((rawDelegate as Partial<ResourceRef>).id)
		)
			return failure("INVALID_REQUEST", "malformed_request");
		const requestedDelegate = Object.freeze({
			type: (rawDelegate as ResourceRef).type,
			id: (rawDelegate as ResourceRef).id,
		});
		const fencedSubject = Object.freeze({
			type: discovered.rootSubject.type,
			id: discovered.rootSubject.id,
		});
		// Stage 2: acquire identity/eligibility fence BEFORE locking the parent chain rows.
		const eligible = await eligibility(eligibleFn, [fencedSubject, actor, requestedDelegate]);
		if (eligible !== "ok") return failure(eligible, "eligibility");
		// Stage 3: lock parent chain root-to-leaf FOR UPDATE and revalidate fenced identities.
		const ids = chainIds(discovered);
		const locked = decodeLocked(await session.lockGrants(tenantId, ids, "update"));
		if (
			!locked ||
			locked.some((grant, index) => grant.id !== ids[index]) ||
			chainIds(locked.at(-1) as DelegationGrantRecord).join("\u0000") !== ids.join("\u0000") ||
			structuralFault(locked, tenantId) !== undefined ||
			locked.some((grant) => grant.audience !== receivingAudience)
		)
			return failure("UNAVAILABLE", "corrupt_chain");
		const root = locked[0] as DelegationGrantRecord;
		const parent = locked.at(-1) as DelegationGrantRecord;
		if (!sameParty(root.rootSubject, fencedSubject) || !sameParty(parent.delegate, actor))
			return failure("UNAVAILABLE", "chain_changed");
		const now = await session.sealInstant();
		const issued = model.issueChild({
			tenantId,
			actor,
			root,
			parent,
			request,
			policy,
			now,
		});
		if (!issued.ok) return issued;
		if (!factGate(policy, issued.grant)) return failure("UNAVAILABLE", "fact_gate");
		const anchorCache = new Map<string, string | undefined>();
		// Stored parent/root chain anchors are stored dependencies (foreign/stale -> UNAVAILABLE per Q10).
		const parentAnchorCheck = await verifyIncarnations(
			resolveAnchor,
			chainAnchorItems(locked),
			"UNAVAILABLE",
			anchorCache,
		);
		if (!parentAnchorCheck.ok) return failure(parentAnchorCheck.code, parentAnchorCheck.reason);
		// Every requested child anchor must also belong to the tenant and match live incarnation.
		const childAnchorCheck = await verifyIncarnations(
			resolveAnchor,
			issued.grant.bounds.anchors.map((anchor: DelegationAnchor) => ({
				resource: anchor.resource,
				incarnationId: anchor.incarnationId,
			})),
			"REFUSED",
			anchorCache,
		);
		if (!childAnchorCheck.ok) return failure(childAnchorCheck.code, childAnchorCheck.reason);
		const expired = expiryFailure(expiry, now);
		if (expired) return failure(expired, "eligibility");
		return persistIssue(session, issued.grant, actor, now, claim);
	}

	const narrow = async (
		input: WriterInput & {
			readonly policy: RolebookPolicy;
			readonly grantId: string;
			readonly expectedRevision: number;
			readonly request: unknown;
		},
	): Promise<GrantWriteResult> => {
		const { session, tenantId, trustedActor, dispatch, grantId, expectedRevision } = input;
		const actor = directOnly({ tenantId, trustedActor, dispatch });
		if (isFailure(actor)) return actor;
		const request = captureUntrusted(input.request);
		const policy = snapshotPolicy(input.policy);
		if (!policy) return failure("UNAVAILABLE", "invalid_policy");
		const locked = await lockForWrite(
			session,
			tenantId,
			grantId,
			(target) => sameParty(target.issuer, actor) || sameParty(target.rootSubject, actor),
		);
		if (!Array.isArray(locked)) return locked as GrantWriteResult;
		const now = await session.sealInstant();
		const plan = model.planNarrowing({
			actor,
			chain: locked,
			expectedRevision,
			request,
			policy,
			now,
		});
		if (!plan.ok) return plan;
		if (!(await session.updateGrant(encodeDelegationGrantRow(plan.grant), expectedRevision)))
			return failure("UNAVAILABLE", "lost_lock");
		const revoked =
			plan.revokeDepthAbove === undefined
				? 0
				: await session.revokeDeeperThan(tenantId, plan.grant.rootId, plan.revokeDepthAbove, now);
		await audit(session, "grant.narrowed", plan.grant, actor, now);
		return Object.freeze({ ok: true as const, grant: plan.grant, revoked });
	};

	const revokeWithin = async (
		input: WriterInput & { readonly grantId: string },
		anyAudience: boolean,
	): Promise<GrantWriteResult> => {
		const { session, tenantId, trustedActor, dispatch, grantId } = input;
		const actor = directOnly({ tenantId, trustedActor, dispatch });
		if (isFailure(actor)) return actor;
		const locked = await lockForWrite(
			session,
			tenantId,
			grantId,
			(target) => sameParty(target.issuer, actor) || sameParty(target.rootSubject, actor),
			anyAudience,
		);
		if (!Array.isArray(locked)) return locked as GrantWriteResult;
		if (!model.mayRevoke(actor, locked)) return failure("REFUSED", "not_issuer");
		const target = locked.at(-1) as DelegationGrantRecord;
		const now = await session.sealInstant();
		// Idempotent: an already revoked grant still sweeps any live descendant.
		const revoked = await session.revokeSubtree(tenantId, target.id, now);
		const grant = Object.freeze({ ...target, revokedAt: target.revokedAt ?? now });
		if (target.revokedAt === null) await audit(session, "grant.revoked", grant, actor, now);
		return Object.freeze({ ok: true as const, grant, revoked });
	};
	const revoke = (input: WriterInput & { readonly grantId: string }) => revokeWithin(input, false);

	const grantCursors = createGrantCursorSealer(options.listingCursorKey);
	const listGrants: DelegationGrantService["listGrants"] = async ({
		session,
		tenantId,
		trustedActor,
		dispatch,
		request,
	}) => {
		const actor = directOnly({ tenantId, trustedActor, dispatch });
		if (isFailure(actor)) return actor;
		const page = captureUntrusted(request, { maxNodes: 7 }) as ListGrantsRequest | undefined;
		const role = page && Object.hasOwn(page, "role") ? page.role : undefined;
		const includeRevoked =
			!!page && Object.hasOwn(page, "includeRevoked") && page.includeRevoked === true;
		const includeExpired =
			!!page && Object.hasOwn(page, "includeExpired") && page.includeExpired === true;
		if (
			!page ||
			typeof page !== "object" ||
			Array.isArray(page) ||
			Object.keys(page).some(
				(key) =>
					![
						"limit",
						"cursor",
						"includeInactive",
						"role",
						"includeRevoked",
						"includeExpired",
					].includes(key),
			) ||
			!Object.hasOwn(page, "limit") ||
			!Number.isInteger(page.limit) ||
			page.limit < 1 ||
			page.limit > (role ? 200 : 100) ||
			(role !== undefined && role !== "representedSubject" && role !== "issuer") ||
			(role !== undefined && Object.hasOwn(page, "includeInactive")) ||
			(["includeRevoked", "includeExpired"] as const).some(
				(k) => Object.hasOwn(page, k) && (!role || typeof page[k] !== "boolean"),
			) ||
			(Object.hasOwn(page, "includeInactive") && typeof page.includeInactive !== "boolean")
		)
			return failure("INVALID_REQUEST", "malformed_page");
		const includeInactive = Object.hasOwn(page, "includeInactive") && page.includeInactive === true;
		const filters = role
			? {
					role,
					includeRevoked,
					includeExpired,
				}
			: {};
		const scope = {
			tenantId,
			subject: actor,
			includeInactive,
			audience: receivingAudience,
			...filters,
		};
		let after = "";
		if (Object.hasOwn(page, "cursor")) {
			try {
				after = grantCursors.unseal(page.cursor, scope);
			} catch {
				return failure("INVALID_REQUEST", "invalid_cursor");
			}
		}
		if (typeof session.listGrants !== "function")
			return failure("UNAVAILABLE", "listing_unavailable");
		const now = await session.sealInstant();
		if (!Number.isSafeInteger(now) || now < 0) return failure("UNAVAILABLE", "invalid_clock");
		const take = page.limit + 1;
		const rows = await session.listGrants({
			tenantId,
			audience: receivingAudience,
			actor,
			after,
			now,
			take,
			...filters,
			includeInactive,
		});
		if (!Array.isArray(rows) || rows.length > take) return failure("UNAVAILABLE", "invalid_page");
		const grants: DelegationGrantSummary[] = [];
		let previous = after;
		for (const row of rows) {
			const grant = decodeDelegationGrantRow(row);
			if (
				!grant ||
				grant.tenantId !== tenantId ||
				grant.audience !== receivingAudience ||
				Buffer.compare(Buffer.from(grant.id), Buffer.from(previous)) <= 0 ||
				((role === "issuer" || !sameParty(actor, grant.rootSubject)) &&
					(role === "representedSubject" || !sameParty(actor, grant.issuer)))
			)
				return failure("UNAVAILABLE", "invalid_page");
			previous = grant.id;
			const status =
				grant.revokedAt !== null
					? "revoked"
					: now >= grant.bounds.expiresAt
						? "expired"
						: now < grant.bounds.notBefore
							? "scheduled"
							: "active";
			if (
				role
					? (!includeRevoked && grant.revokedAt !== null) ||
						(!includeExpired && now >= grant.bounds.expiresAt)
					: !includeInactive && status !== "active"
			)
				return failure("UNAVAILABLE", "invalid_page");
			grants.push(
				Object.freeze({
					id: grant.id,
					representedSubject: grant.rootSubject,
					issuer: grant.issuer,
					delegate: grant.delegate,
					revision: grant.revision,
					expiresAt: grant.bounds.expiresAt,
					status,
				}),
			);
		}
		if (grants.length === take) {
			grants.pop();
			const nextCursor = grantCursors.seal(
				(grants[page.limit - 1] as DelegationGrantSummary).id,
				scope,
			);
			return Object.freeze({ ok: true, grants: Object.freeze(grants), nextCursor });
		}
		return Object.freeze({ ok: true, grants: Object.freeze(grants) });
	};

	const resolver: InternalDelegationResolver = Object.freeze({
		registry,
		discoverChain,
		lockChain,
	});

	if (publicSurface) {
		const publicService: DelegationGrantService = Object.freeze({
			checkStrict<Tx>(
				adapter: import("./strict-delegated-check.js").StrictCheckAdapter<Tx>,
				load: (tx: Tx) => ServiceCheckInput | Promise<ServiceCheckInput>,
				options?: {
					readonly deadlineMs?: number;
					readonly onInternalError?: (error: unknown) => void;
				},
			) {
				return adapter.checkDelegatedStrict(
					async (tx) => ({ ...(await load(tx)), service: publicService }),
					options,
				);
			},
			receivingAudience,
			listGrants,
			issueRoot,
			issueChild,
			narrow,
			revoke,
		});
		internalResolvers.set(publicService, resolver);
		tenantWideRevokers.set(publicService, (input) => revokeWithin(input, true));
		agentRunRootIssuers.set(publicService, issueAgentRunRoot);
		agentRunRootPreviews.set(publicService, previewAgentRunRoot);
		factRegistries.set(publicService, registry);
		return publicService as InternalDelegationGrantService;
	}

	const internalService: InternalDelegationGrantService = Object.freeze({
		checkStrict<Tx>(
			adapter: import("./strict-delegated-check.js").StrictCheckAdapter<Tx>,
			load: (tx: Tx) => ServiceCheckInput | Promise<ServiceCheckInput>,
			options?: {
				readonly deadlineMs?: number;
				readonly onInternalError?: (error: unknown) => void;
			},
		) {
			return adapter.checkDelegatedStrict(
				async (tx) => ({ ...(await load(tx)), service: internalService }),
				options,
			);
		},
		receivingAudience,
		listGrants,
		issueRoot,
		issueChild,
		narrow,
		revoke,
		discoverChain,
		lockChain,
	});
	internalResolvers.set(internalService, resolver);
	tenantWideRevokers.set(internalService, (input) => revokeWithin(input, true));
	agentRunRootIssuers.set(internalService, issueAgentRunRoot);
	return internalService;
}

/** Creates a grant lifecycle service for the configured closed check and write operations. */
export function createDelegationGrantService(
	options: DelegationGrantServiceOptions,
): DelegationGrantService {
	return buildDelegationGrantService(options, true);
}

/**
 * Internal grant service exposing `discoverChain`/`lockChain` and full profile support for
 * first-party transaction composition and conformance tests. Not exported from the package root.
 */
export function createInternalDelegationGrantService(
	options: DelegationGrantServiceOptions,
): InternalDelegationGrantService {
	return buildDelegationGrantService(options, false);
}
