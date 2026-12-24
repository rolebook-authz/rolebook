import type { RolebookPolicy } from "@rolebook/core";
import { captureAuthorizationDecisionMetadata } from "./decision-metadata.js";
/**
 * Dialect-neutral rules shared by the first-party SQL governance attachments (PostgreSQL and
 * SQLite). Everything here is pure: it compares, projects or classifies values the adapter has
 * already read inside its own transaction. Transactions, lock acquisition, retry classification,
 * SQL text and capability branding stay in each adapter. Internal: reached only through
 * `@rolebook/sharing/internal/transaction-runtime`.
 */
import { identityExpiryKey } from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import { compileGovernanceEffectivePolicy } from "./governance-effective-policy.js";
import type { GovernanceLiveMembership, GovernanceSealFacts } from "./governance-evidence.js";
import { governanceFoundationOpaqueId } from "./governance-foundation-capture.js";
import type { GovernanceFoundationOutcomeLedger } from "./governance-foundation-state.js";
import type {
	GovernanceFoundationCommandKind,
	GovernanceFoundationOutcome,
	GovernanceFoundationPolicyRolePair,
	GovernanceFoundationRef,
	GovernanceFoundationRequest,
	GovernanceFoundationRequestState,
} from "./governance-foundation-types.js";
import {
	governanceUnresolvedRole,
	type GovernanceIdentityRow,
} from "./governance-inheritance-proof.js";
import {
	governanceFoundationApprovalInsert,
	governanceFoundationConsentInsert,
	rehydrateGovernanceFoundationRequest,
	type GovernanceFoundationApprovalInsert,
	type GovernanceFoundationConsentInsert,
	type GovernanceFoundationOutcomeInsert,
} from "./governance-rehydrate.js";
import {
	governanceOmitUnresolvedRole,
	type GovernanceFactSourceQuery,
} from "./governance-session-facts.js";
import type {
	GovernanceSqlInsert,
	GovernanceSqlLoad,
	GovernanceSqlWrite,
} from "./governance-store-session.js";
import type { GovernanceRuleSnapshot, TransactionPolicyState } from "./governance.js";
import { isInheritingScope } from "./hierarchy-inheritance.js";
import type { LocalIdentityResolution } from "./hierarchy-runtime.js";
import { hierarchyTypeGraph } from "./hierarchy-structure.js";

type Ref = { readonly type: string; readonly id: string };
type Row = Readonly<Record<string, unknown>>;

const COMMANDS = ["grantRole", "changeRole", "revokeMember", "transferOwnership"] as const;

/** One of the four governed sharing commands, or `undefined`. */
export function governanceCommandKind(value: string): GovernanceFoundationCommandKind | undefined {
	return (COMMANDS as readonly string[]).includes(value)
		? (value as GovernanceFoundationCommandKind)
		: undefined;
}

/** A non-empty string column, or `undefined`. */
export function governanceRowText(row: Row, key: string): string | undefined {
	const value = row[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A stored membership expiry as epoch milliseconds, `null` for none, `undefined` when malformed. */
function expiry(value: unknown): number | null | undefined {
	if (value === null) return null;
	if (value instanceof Date) {
		const millis = value.getTime();
		return validEpochMs(millis) && millis >= 0 ? millis : undefined;
	}
	if (typeof value === "number" && validEpochMs(value) && value >= 0) return value;
	if (typeof value === "bigint" && value >= 0n && validEpochMs(Number(value))) return Number(value);
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const parsed = Number(value);
		return validEpochMs(parsed) ? parsed : undefined;
	}
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return validEpochMs(parsed) && parsed >= 0 ? parsed : undefined;
	}
	return undefined;
}

/** Member rows (`subject_type`, `subject_id`, `role`, `expires_at`); any malformed row ⇒ `undefined`. */
export function governanceLiveMemberships(
	rows: readonly Row[],
): GovernanceLiveMembership[] | undefined {
	const memberships: GovernanceLiveMembership[] = [];
	for (const row of rows) {
		const type = governanceRowText(row, "subject_type");
		const id = governanceRowText(row, "subject_id");
		const role = governanceRowText(row, "role");
		const expiresAt = expiry(row.expires_at);
		if (!type || !id || !role || expiresAt === undefined) return undefined;
		const remainder = row.expiry_remainder_micros;
		if (
			remainder != null &&
			(typeof remainder !== "number" ||
				!Number.isInteger(remainder) ||
				remainder < 0 ||
				remainder > 999)
		)
			return undefined;
		memberships.push({
			subject: { type, id },
			role,
			expiresAt,
			...(typeof remainder === "number" && remainder > 0 && { expiryRemainderMicros: remainder }),
		});
	}
	return memberships;
}

/** The resource version, sharing revision, owner and memberships a governed attempt relies on. */
export interface GovernanceLiveWitness {
	readonly version: string;
	readonly revision: string;
	readonly incarnation: string;
	readonly owner: GovernanceFoundationRef;
	readonly memberships: readonly GovernanceLiveMembership[];
}

/** Whether two reads of the live witness agree on every relied-on value, in order. */
export function sameGovernanceLiveWitness(
	left: GovernanceLiveWitness,
	right: GovernanceLiveWitness,
): boolean {
	if (
		left.version !== right.version ||
		left.revision !== right.revision ||
		left.incarnation !== right.incarnation ||
		left.owner.type !== right.owner.type ||
		left.owner.id !== right.owner.id ||
		left.memberships.length !== right.memberships.length
	)
		return false;
	for (let index = 0; index < left.memberships.length; index += 1) {
		const prior = left.memberships[index];
		const next = right.memberships[index];
		if (
			prior === undefined ||
			next === undefined ||
			prior.subject.type !== next.subject.type ||
			prior.subject.id !== next.subject.id ||
			prior.role !== next.role ||
			prior.expiresAt !== next.expiresAt ||
			(prior.expiryRemainderMicros ?? 0) !== (next.expiryRemainderMicros ?? 0)
		)
			return false;
	}
	return true;
}

/** A stored approval row: the inserted columns plus the store-stamped `recorded_at`. */
export type GovernanceDurableApproval = GovernanceFoundationApprovalInsert & {
	readonly recorded_at: number;
};

/** A stored consent row: the inserted columns plus `created_at` and the invalidation marker. */
export type GovernanceDurableConsent = GovernanceFoundationConsentInsert & {
	readonly created_at: number;
	readonly invalidation_reason: string | null;
};

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

/** Every inserted column of `expected` holds the same value on `durable`. */
function sameColumns<T extends object>(expected: T, durable: T): boolean {
	for (const key of Object.keys(expected) as (keyof T)[]) {
		if (expected[key] !== durable[key]) return false;
	}
	return true;
}

/**
 * Whether the decisions a request was discovered with are exactly the durable approval rows,
 * matched in `(recorded_at, approver_type, approver_id)` order: every column the store inserted
 * (the same projection `governanceFoundationApprovalInsert` writes) and the recorded instant.
 */
export function sameGovernanceApprovalWitness(
	discovered: GovernanceFoundationRequest["decisions"],
	durable: readonly GovernanceDurableApproval[],
): boolean {
	if (discovered.length !== durable.length) return false;
	const ordered = [...discovered].sort(
		(left, right) =>
			left.recordedAt - right.recordedAt ||
			compareText(left.approver.type, right.approver.type) ||
			compareText(left.approver.id, right.approver.id),
	);
	const rows = [...durable].sort(
		(left, right) =>
			left.recorded_at - right.recorded_at ||
			compareText(left.approver_type, right.approver_type) ||
			compareText(left.approver_id, right.approver_id),
	);
	for (let index = 0; index < ordered.length; index += 1) {
		const decision = ordered[index];
		const row = rows[index];
		if (
			decision === undefined ||
			row === undefined ||
			decision.recordedAt !== row.recorded_at ||
			!sameColumns<GovernanceFoundationApprovalInsert>(
				governanceFoundationApprovalInsert(decision),
				row,
			)
		)
			return false;
	}
	return true;
}

/**
 * Whether the owner consent a request was discovered with is exactly the durable consent row (or
 * both are absent): every inserted column (`governanceFoundationConsentInsert`), the creation
 * instant, and the write-once invalidation marker.
 */
export function sameGovernanceConsentWitness(
	request: GovernanceFoundationRequest,
	durable: GovernanceDurableConsent | null,
): boolean {
	const discovered = request.ownerConsent;
	if (discovered === null || durable === null) return discovered === null && durable === null;
	const expected = governanceFoundationConsentInsert(request);
	return (
		expected !== undefined &&
		discovered.createdAt === durable.created_at &&
		discovered.invalidationReason === durable.invalidation_reason &&
		sameColumns<GovernanceFoundationConsentInsert>(expected, durable)
	);
}

/** The stored request row columns that bind a governed effect to the request it executes. */
export interface GovernanceDurableRequestBinding {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly execution_key: string;
	readonly payload_digest: string;
	readonly resource_type: string;
	readonly resource_id: string;
	readonly resource_incarnation: string;
	readonly command: string;
}

/** Whether the locked request row is this request under this execution key. */
export function governanceRequestRowBinds(
	stored: GovernanceDurableRequestBinding,
	request: GovernanceFoundationRequest,
	executionKey: string,
): boolean {
	const resource = request.payload.resource;
	return (
		stored.tenant_id === request.tenantId &&
		stored.request_id === request.requestId &&
		stored.execution_key === executionKey &&
		stored.payload_digest === request.payloadDigest &&
		stored.resource_type === resource.type &&
		stored.resource_id === resource.id &&
		stored.resource_incarnation === resource.incarnation &&
		stored.command === request.payload.command
	);
}

/**
 * Whether the outcome rows under an execution key leave `attempt` open: every row belongs to this
 * request, none is a receipt, and this attempt was not voided.
 */
export function governanceOutcomesOpen(
	rows: readonly GovernanceFoundationOutcomeInsert[],
	request: GovernanceFoundationRequest,
	execution: { readonly executionKey: string; readonly attempt: number },
): boolean {
	for (const row of rows) {
		if (
			row.tenant_id !== request.tenantId ||
			row.execution_key !== execution.executionKey ||
			row.request_id !== request.requestId ||
			row.payload_digest !== request.payloadDigest ||
			row.kind === "receipt" ||
			(row.kind === "void" && row.attempt === execution.attempt)
		)
			return false;
	}
	return true;
}

/**
 * Whether the request's owner consent is the one an invalidation with `refusal` may mark: it
 * already carries that reason and binds this request, payload and resource.
 */
export function governanceConsentInvalidationBinds(
	request: GovernanceFoundationRequest,
	refusal: string,
): boolean {
	const consent = request.ownerConsent;
	const resource = request.payload.resource;
	return (
		consent !== null &&
		consent.invalidationReason === refusal &&
		consent.tenantId === request.tenantId &&
		consent.requestId === request.requestId &&
		consent.payloadDigest === request.payloadDigest &&
		consent.resource.type === resource.type &&
		consent.resource.id === resource.id
	);
}

/** A stored outcome-insert answer, as both governance stores report it. */
export type GovernanceOutcomeInsertAnswer =
	| { readonly status: "inserted" }
	| {
			readonly status: "attempt_taken" | "receipt_exists";
			readonly winner: GovernanceFoundationOutcomeInsert;
	  }
	| { readonly status: "prior_attempt_not_void" | "request_mismatch" | "consent_invalidated" };

/** A lost outcome race is a duplicate only when the winner is this very outcome. */
export function governanceOutcomeWrite(
	inserted: GovernanceOutcomeInsertAnswer,
	outcome: GovernanceFoundationOutcome,
): GovernanceSqlInsert {
	if (inserted.status === "inserted") return "ok";
	if (inserted.status !== "attempt_taken" && inserted.status !== "receipt_exists")
		return "conflict";
	const winner = inserted.winner;
	return winner.kind === outcome.kind &&
		winner.attempt === outcome.attempt &&
		winner.request_id === outcome.requestId &&
		winner.payload_digest === outcome.payloadDigest
		? "duplicate"
		: "conflict";
}

/** An approval or consent insert answer: inserted, an equal duplicate, or anything else. */
export function governanceRowInsert(status: string): GovernanceSqlInsert {
	if (status === "inserted") return "ok";
	if (status === "duplicate") return "duplicate";
	return "conflict";
}

/** The stored request-row columns a transition's pre-lock and post-write witness checks read. */
interface GovernanceTransitionRequestRow {
	readonly tenant_id: string;
	readonly request_id: string;
	readonly payload_digest: string;
	readonly cas_revision: number;
	readonly status: string;
	readonly refusal_code: string | null;
}

/**
 * The governance store operations behind a session's approval, consent and state writes, as both
 * first-party store sessions already expose them. Locking, SQL and indivisibility stay in the store:
 * `lockRequest` is the dialect's request-row lock, and `invalidateOwnerConsent` writes the marker
 * and the refusal together or not at all.
 */
export interface GovernanceSqlTransitionStore<State extends string, Refusal extends string> {
	lockRequest(
		tenantId: string,
		requestId: string,
	): Promise<GovernanceStoreRead<GovernanceTransitionRequestRow>>;
	transitionRequest(input: {
		readonly tenantId: string;
		readonly requestId: string;
		readonly expectedRevision: number;
		readonly to: State;
		readonly refusalCode?: Refusal;
	}): Promise<{ readonly status: "updated" | "conflict" }>;
	invalidateOwnerConsent(
		tenantId: string,
		requestId: string,
		reason: Refusal,
		refusalCode?: Refusal,
	): Promise<
		| { readonly status: "invalidated"; readonly request: GovernanceTransitionRequestRow }
		| { readonly status: "already_invalidated"; readonly reason: string }
		| { readonly status: "absent" | "request_terminal" | "unreadable" }
	>;
	insertApproval(row: GovernanceFoundationApprovalInsert): Promise<{ readonly status: string }>;
	insertOwnerConsent(row: GovernanceFoundationConsentInsert): Promise<{ readonly status: string }>;
}

/** The store's closed request-state and refusal-code vocabularies (its schema CHECK lists). */
export interface GovernanceSqlStoreVocabulary<State extends string, Refusal extends string> {
	readonly isState: (value: string) => value is State;
	readonly isRefusal: (value: unknown) => value is Refusal;
}

/** Insert one recorded decision; a decision bound to another tenant or request is a conflict. */
export async function governanceSqlApprovalInsert(
	store: Pick<GovernanceSqlTransitionStore<string, string>, "insertApproval">,
	request: GovernanceFoundationRequest,
	decision: GovernanceFoundationRequest["decisions"][number],
): Promise<GovernanceSqlInsert> {
	if (decision.tenantId !== request.tenantId || decision.requestId !== request.requestId)
		return "conflict";
	const inserted = await store.insertApproval(governanceFoundationApprovalInsert(decision));
	return governanceRowInsert(inserted.status);
}

/** Insert the request's owner consent; a request with no insertable consent is unavailable. */
export async function governanceSqlConsentInsert(
	store: Pick<GovernanceSqlTransitionStore<string, string>, "insertOwnerConsent">,
	request: GovernanceFoundationRequest,
): Promise<GovernanceSqlInsert> {
	const row = governanceFoundationConsentInsert(request);
	if (!row) return "unavailable";
	return governanceRowInsert((await store.insertOwnerConsent(row)).status);
}

/**
 * One compare-and-swap request transition. A state or refusal outside the store's vocabulary is
 * unavailable. A refusal that invalidates owner consent (`OWNER_CONSENT_MISMATCH`, or a consent
 * already carrying a marker) must bind this request, then locks the request row, checks it is this
 * request at `expectedCas`, and asks the store to write the marker and the refusal indivisibly. It
 * is `ok` only when the store reports a fresh invalidation whose refused row is this request with
 * this code, or an earlier invalidation with this same reason that already refused it so.
 */
export async function governanceSqlTransition<State extends string, Refusal extends string>(
	store: GovernanceSqlTransitionStore<State, Refusal>,
	vocabulary: GovernanceSqlStoreVocabulary<State, Refusal>,
	input: {
		readonly request: GovernanceFoundationRequest;
		readonly expectedCas: number;
		readonly to: GovernanceFoundationRequestState;
	},
): Promise<GovernanceSqlWrite> {
	const to = input.to;
	if (!vocabulary.isState(to)) return "unavailable";
	const request = input.request;
	const refusal = request.refusal;
	if (to === "refused") {
		if (!vocabulary.isRefusal(refusal)) return "unavailable";
		if (refusal === "OWNER_CONSENT_MISMATCH" || request.ownerConsent?.invalidationReason != null) {
			if (!governanceConsentInvalidationBinds(request, refusal)) return "conflict";
			const current = await store.lockRequest(request.tenantId, request.requestId);
			if (current.status === "unreadable") return "unavailable";
			if (current.status !== "present") return "conflict";
			const row = current.row;
			if (
				row.tenant_id !== request.tenantId ||
				row.request_id !== request.requestId ||
				row.payload_digest !== request.payloadDigest ||
				row.cas_revision !== input.expectedCas
			)
				return "conflict";
			const marked = await store.invalidateOwnerConsent(
				request.tenantId,
				request.requestId,
				refusal,
				refusal,
			);
			if (marked.status === "invalidated") {
				const updated = marked.request;
				if (
					updated.tenant_id !== request.tenantId ||
					updated.request_id !== request.requestId ||
					updated.status !== "refused" ||
					updated.refusal_code !== refusal
				)
					return "conflict";
				return "ok";
			}
			if (
				marked.status === "already_invalidated" &&
				marked.reason === refusal &&
				row.status === "refused" &&
				row.refusal_code === refusal
			)
				return "ok";
			if (marked.status === "unreadable") return "unavailable";
			return "conflict";
		}
		const refused = await store.transitionRequest({
			tenantId: request.tenantId,
			requestId: request.requestId,
			expectedRevision: input.expectedCas,
			to,
			refusalCode: refusal,
		});
		return refused.status === "updated" ? "ok" : "conflict";
	}
	const updated = await store.transitionRequest({
		tenantId: request.tenantId,
		requestId: request.requestId,
		expectedRevision: input.expectedCas,
		to,
	});
	return updated.status === "updated" ? "ok" : "conflict";
}

/**
 * The earliest instant a fresh (non-durable) attempt may seal at: the latest of the loaded
 * request's `created_at` and `updated_at`. Only the first request loaded in the session counts.
 */
export interface GovernanceAttemptFloor {
	/** Record a loaded request row; `"unreadable"` when its instants are malformed. */
	note(
		requestId: string,
		row: {
			readonly request_id: string;
			readonly created_at: number;
			readonly updated_at: number;
		},
		durable: boolean,
	): "ok" | "unreadable" | undefined;
	readonly floor: () => number | undefined;
}

export function createGovernanceAttemptFloor(): GovernanceAttemptFloor {
	let attemptRequestId: string | undefined;
	let attemptFloor: number | undefined;
	return {
		note(requestId, row, durable) {
			if (durable || (attemptRequestId !== undefined && attemptRequestId !== requestId)) return;
			const created = row.created_at;
			const updated = row.updated_at;
			if (
				row.request_id !== requestId ||
				!Number.isSafeInteger(created) ||
				created < 0 ||
				!Number.isSafeInteger(updated) ||
				updated < created
			)
				return "unreadable";
			const floor = updated > created ? updated : created;
			attemptRequestId = requestId;
			if (attemptFloor === undefined || floor > attemptFloor) attemptFloor = floor;
			return "ok";
		},
		floor: () => attemptFloor,
	};
}

type GovernanceStoreRead<T> =
	| { readonly status: "present"; readonly row: T }
	| { readonly status: "absent" | "unreadable" };

/**
 * The session's `load` answer from one admitted request and its approval, consent and outcome
 * reads, noting the attempt floor for a request with no durable receipt or void.
 */
export function governanceSqlLoadFrom(
	requestId: string,
	bundle: {
		readonly row: {
			readonly request_id: string;
			readonly created_at: number;
			readonly updated_at: number;
		};
		readonly approvals: GovernanceStoreRead<readonly unknown[]>;
		readonly consent: GovernanceStoreRead<unknown>;
		readonly outcomes: GovernanceStoreRead<readonly { readonly kind: string }[]>;
	},
	floor: GovernanceAttemptFloor,
): GovernanceSqlLoad {
	if (
		bundle.approvals.status === "unreadable" ||
		bundle.consent.status === "unreadable" ||
		bundle.outcomes.status === "unreadable"
	)
		return { status: "unreadable" };
	const hydrated = rehydrateGovernanceFoundationRequest({
		request: bundle.row,
		approvals: bundle.approvals.status === "present" ? bundle.approvals.row : [],
		consent: bundle.consent.status === "present" ? bundle.consent.row : null,
		outcomes: bundle.outcomes.status === "present" ? bundle.outcomes.row : [],
	});
	if (!hydrated.ok) return { status: "unreadable" };
	const durable =
		bundle.outcomes.status === "present" &&
		bundle.outcomes.row.some((row) => row.kind === "receipt" || row.kind === "void");
	if (floor.note(requestId, bundle.row, durable) === "unreadable") return { status: "unreadable" };
	const ledger: GovernanceFoundationOutcomeLedger = hydrated.ledger;
	return {
		status: "present",
		request: hydrated.request,
		ledger,
		cas: hydrated.request.revision,
		approvalKeys: new Set(
			hydrated.request.decisions.map(
				(decision) => `${decision.approver.type}\0${decision.approver.id}`,
			),
		),
		outcomeKeys: new Set(ledger.map((outcome) => `${outcome.attempt}\0${outcome.kind}`)),
		hasConsent: hydrated.request.ownerConsent !== null,
		createdAt: bundle.row.created_at,
	};
}

/**
 * The instant a governed effect may run or seal at, or `"unavailable"`: not before the attempt
 * floor, the owner consent, any recorded decision or `previous`; before the request deadline; and
 * before every relied-on authority expiry.
 */
export function governedEffectInstant(
	value: number | "unavailable",
	request: GovernanceFoundationRequest,
	attemptFloor: number | undefined,
	previous?: number,
	reliedAuthorityExpiries: readonly number[] = [],
): number | "unavailable" {
	if (value === "unavailable") return "unavailable";
	if (attemptFloor !== undefined && value < attemptFloor) return "unavailable";
	let floor = previous;
	const consentAt = request.ownerConsent?.createdAt;
	if (
		typeof consentAt === "number" &&
		Number.isSafeInteger(consentAt) &&
		consentAt >= 0 &&
		(floor === undefined || consentAt > floor)
	)
		floor = consentAt;
	for (const decision of request.decisions) {
		const recordedAt = decision.recordedAt;
		if (!Number.isSafeInteger(recordedAt) || recordedAt < 0) continue;
		if (floor === undefined || recordedAt > floor) floor = recordedAt;
	}
	if (floor !== undefined && value < floor) return "unavailable";
	if (!validEpochMs(request.deadline) || value >= request.deadline) return "unavailable";
	for (const expiry of reliedAuthorityExpiries)
		if (!validEpochMs(expiry) || expiry < 0 || value >= expiry) return "unavailable";
	return value;
}

/** The policy a governance attempt runs under: the static policy, or a live compiled one. */
export type GovernanceCheckedPolicy =
	| {
			readonly source: "static";
			readonly policy: RolebookPolicy;
			readonly memberRoles: Readonly<Record<string, string>>;
	  }
	| {
			readonly source: "live";
			readonly policy: RolebookPolicy;
			readonly document: RolebookPolicy;
			readonly memberRoles: Readonly<Record<string, string>>;
			/** Compiled role maps of the binding's other resource types, custom roles included. */
			readonly otherMemberRoles?: ReadonlyMap<string, Readonly<Record<string, string>>>;
			readonly generation: string;
			readonly tenantRoleRevision: string;
			readonly transactionPolicy: TransactionPolicyState;
	  };

function policyDocument(document: unknown, fallback: RolebookPolicy): RolebookPolicy {
	if (document === null || typeof document !== "object" || !("resources" in document))
		return fallback;
	const resources = (document as { resources?: unknown }).resources;
	if (resources === null || typeof resources !== "object") return fallback;
	return document as RolebookPolicy;
}

/**
 * The live policy from the policy store's in-transaction read: the active version compiled with the
 * tenant's custom roles for this resource type and for every other type on the binding
 * (`otherMemberRoles`, their static role maps). A missing version, a malformed generation or
 * role revision, or a version that does not compile is `"unavailable"`.
 */
export function governanceLivePolicy(
	read: TransactionPolicyState,
	sharing: {
		readonly resourceType: string;
		readonly memberRoles: Readonly<Record<string, string>>;
	},
	otherMemberRoles?: ReadonlyMap<string, Readonly<Record<string, string>>>,
): GovernanceCheckedPolicy | "unavailable" {
	const version = read.version;
	const generation = read.pointer.generation;
	const tenantRoleRevision = read.tenantRoles.revision;
	if (
		!version ||
		!governanceFoundationOpaqueId(generation) ||
		!governanceFoundationOpaqueId(tenantRoleRevision)
	)
		return "unavailable";
	const compiled = compileGovernanceEffectivePolicy({
		document: version.document,
		generation,
		resourceType: sharing.resourceType,
		memberRoles: sharing.memberRoles,
		...(otherMemberRoles ? { otherMemberRoles } : {}),
		tenantRoles: read.tenantRoles,
	});
	if (compiled === "unavailable") return "unavailable";
	return {
		source: "live",
		policy: compiled.policy,
		document: policyDocument(version.document, compiled.policy),
		memberRoles: compiled.memberRoles,
		otherMemberRoles: compiled.otherMemberRoles,
		generation,
		tenantRoleRevision,
		transactionPolicy: {
			pointer: read.pointer,
			version: read.version,
			tenantRoles: read.tenantRoles,
		},
	};
}

/** The governing-rule answer for one command, with the policy it was checked under. */
export type GovernanceRuledAnswer =
	| {
			readonly kind: "snapshot";
			readonly snapshot: GovernanceRuleSnapshot;
			readonly checked: GovernanceCheckedPolicy;
	  }
	| { readonly kind: "clear"; readonly checked: GovernanceCheckedPolicy }
	| { readonly kind: "unavailable" };

/**
 * A captured governing rule under `checked`. A rule that requires approval binds the live policy
 * generation and tenant-role revision, so it is unavailable under a static policy.
 */
export function governanceRuledAnswer(
	captured: GovernanceRuleSnapshot | "clear" | "unavailable",
	checked: GovernanceCheckedPolicy,
): GovernanceRuledAnswer {
	if (captured === "unavailable") return { kind: "unavailable" };
	if (captured === "clear") return { kind: "clear", checked };
	if (checked.source !== "live") return { kind: "unavailable" };
	return {
		kind: "snapshot",
		snapshot: {
			policyRevision: checked.generation,
			tenantRoleRevision: checked.tenantRoleRevision,
			governanceRuleId: captured.governanceRuleId,
			governanceRuleRevision: captured.governanceRuleRevision,
			threshold: captured.threshold,
		},
		checked,
	};
}

/** The seal-evidence policy pair and threshold for a ruled answer. */
export function governanceSealPolicy(answer: GovernanceRuledAnswer): GovernanceSealFacts["policy"] {
	if (answer.kind === "unavailable") return "unavailable";
	if (answer.kind === "clear") {
		return {
			pair: {
				policyRevision: "cleared",
				tenantRoleRevision: "cleared",
				governanceRuleId: "cleared",
				governanceRuleRevision: "cleared",
			},
			threshold: 1,
		};
	}
	const snapshot = answer.snapshot;
	const pair: GovernanceFoundationPolicyRolePair = {
		policyRevision: snapshot.policyRevision,
		tenantRoleRevision: snapshot.tenantRoleRevision,
		governanceRuleId: snapshot.governanceRuleId,
		governanceRuleRevision: snapshot.governanceRuleRevision,
	};
	return { pair, threshold: snapshot.threshold };
}

/**
 * The policy roles a command binds: the ownership role for a transfer, then each sharing role's
 * mapped policy role. An empty or unmapped role is `"unavailable"`.
 *
 * With `fieldSharingRoles` (the roles the command hands out), the role a change or a revoke takes
 * away may be a custom role that no longer resolves. It is omitted and the list is marked, so the
 * request can be filed. This reads only the command and the tenant's roles, never the resource.
 */
export function governanceBoundPolicyRoles(
	memberRoles: Readonly<Record<string, string>>,
	ownershipRole: string,
	query: Pick<GovernanceFactSourceQuery, "command" | "sharingRoles" | "fieldSharingRoles">,
): readonly string[] | "unavailable" {
	const bound: string[] = [];
	const removes = query.command === "changeRole" || query.command === "revokeMember";
	let unresolved = false;
	if (query.command === "transferOwnership") {
		if (ownershipRole.length === 0) return "unavailable";
		bound.push(ownershipRole);
	}
	for (const sharingRole of query.sharingRoles) {
		if (typeof sharingRole !== "string" || sharingRole.length === 0) return "unavailable";
		if (
			removes &&
			query.fieldSharingRoles !== undefined &&
			!query.fieldSharingRoles.includes(sharingRole) &&
			governanceUnresolvedRole(memberRoles, sharingRole)
		) {
			unresolved = true;
			continue;
		}
		const policyRole = memberRoles[sharingRole];
		if (typeof policyRole !== "string" || policyRole.length === 0) return "unavailable";
		bound.push(policyRole);
	}
	return unresolved ? governanceOmitUnresolvedRole(bound) : bound;
}

/** The management permission a command is checked against. */
export function governanceManagementPermission(
	command: GovernanceFoundationCommandKind,
	management: { readonly members: string; readonly ownership: string },
): string {
	return command === "transferOwnership" ? management.ownership : management.members;
}

/** A caller who is not the resource's owner: the ownership guards refuse, eligibility aside. */
export function governancePrivateOwnerRefusal() {
	return {
		eligibility: "eligible" as const,
		guards: {
			"management.ownership": "NOT_GRANTED",
			"ownership.post_state": "NOT_GRANTED",
		},
	};
}

/** The locked resource's parents and attributes at a hierarchy (or flat sharing) revision. */
export interface GovernanceFencedResource {
	readonly parents: readonly Ref[];
	readonly attributes: Readonly<Record<string, unknown>>;
	readonly hierarchyRevision: string;
}

function ownAttributes(resource: object): Readonly<Record<string, unknown>> | "unbound" {
	if (!("attributes" in resource)) return "unbound";
	const rawAttributes = (resource as { readonly attributes: unknown }).attributes;
	if (rawAttributes === null || typeof rawAttributes !== "object" || Array.isArray(rawAttributes))
		return "unbound";
	const attributes: Record<string, unknown> = {};
	for (const key of Object.keys(rawAttributes))
		attributes[key] = (rawAttributes as Record<string, unknown>)[key];
	return attributes;
}

/** A flat locked resource: its declared ancestors and own attributes, copied. */
export function governanceFencedAuthority(
	resource: object,
	hierarchyRevision: string,
): GovernanceFencedResource | "unbound" {
	if (hierarchyRevision.length === 0) return "unbound";
	if (!("ancestors" in resource) || !("attributes" in resource)) return "unbound";
	const rawAncestors = (resource as { readonly ancestors: unknown }).ancestors;
	if (!Array.isArray(rawAncestors)) return "unbound";
	const parents: { type: string; id: string }[] = [];
	for (const parent of rawAncestors) {
		if (parent === null || typeof parent !== "object") return "unbound";
		const type = (parent as { type?: unknown }).type;
		const id = (parent as { id?: unknown }).id;
		if (typeof type !== "string" || type.length === 0 || typeof id !== "string" || id.length === 0)
			return "unbound";
		parents.push({ type, id });
	}
	const attributes = ownAttributes(resource);
	if (attributes === "unbound") return "unbound";
	return { parents, attributes, hierarchyRevision };
}

/** Locked row in this transaction. An enrolled hierarchy domain has no chain read here. */
export function governanceFencedAttributes(
	resource: object,
): Readonly<Record<string, unknown>> | "unbound" {
	return ownAttributes(resource);
}

/** The parents of `resource` from an inherited read chain whose first link is the resource. */
export function governanceChainParents(
	chain: readonly { readonly ref: Ref }[],
	resource: Ref,
): readonly Ref[] | "unbound" {
	const target = chain[0];
	if (!target || target.ref.type !== resource.type || target.ref.id !== resource.id)
		return "unbound";
	const parents: { type: string; id: string }[] = [];
	for (const link of chain.slice(1)) {
		if (link.ref.type.length === 0 || link.ref.id.length === 0) return "unbound";
		parents.push({ type: link.ref.type, id: link.ref.id });
	}
	return parents;
}

/**
 * The flat identity-evidence source: a bound assignment table, an explicit `none`, or `unbound`.
 * A table together with `none`, an empty table name, or another declaration is `"unavailable"`.
 */
export function governanceIdentityEvidence(input: {
	readonly identityAssignmentTable?: string;
	readonly identity?: string;
}):
	| { readonly identityAssignmentTable: string }
	| { readonly identitySource: "none" | "unbound" }
	| "unavailable" {
	const declared = input.identity;
	if (declared !== undefined && declared !== "none") return "unavailable";
	const table = input.identityAssignmentTable;
	if (table !== undefined) {
		if (table.length === 0 || declared === "none") return "unavailable";
		return { identityAssignmentTable: table };
	}
	if (declared === "none") return { identitySource: "none" };
	return { identitySource: "unbound" };
}

/**
 * The flat group-evidence source: a bound graph with its group types, or an explicit `none`
 * (subject-only closure). A graph together with `none`, a graph with no group types, another
 * declaration, or neither is `"unavailable"`.
 */
export function governanceGroupEvidence<Group>(
	graph: Group | undefined,
	groupSubjectTypes: ReadonlySet<string>,
	declared: string | undefined,
):
	| { readonly group: Group; readonly groupSubjectTypes: ReadonlySet<string> }
	| { readonly groupSubjectTypes: readonly [] }
	| "unavailable" {
	if (declared !== undefined && declared !== "none") return "unavailable";
	if (graph !== undefined) {
		if (declared === "none" || groupSubjectTypes.size === 0) return "unavailable";
		return { group: graph, groupSubjectTypes };
	}
	if (declared === "none") return { groupSubjectTypes: [] };
	return "unavailable";
}

/**
 * Subject-only evidence (`groups: "none"`) cannot see a party's teams, so any group row that could
 * change whether a party counts makes it incomplete, whatever the role: a team deny could bind an
 * approver, a team allow could qualify a rejecter whose veto would then be lost, and allow-only
 * rows still count toward Core's assignment bound.
 *
 * - On this resource: a group membership on the resource itself, or on a parent when the
 *   resource's type inherits; a group identity assignment on the resource, or on a parent with
 *   `appliesTo: "descendants"` (as the approver guards apply them).
 * - When this resource is an inheriting scope, the inheritance proof reads a party's rows anywhere
 *   in the tenant: then any group row at all.
 *
 * Memberships are classified by the group types of the adapter whose table they came from.
 * Identity assignments come from one identity source shared by every type, so a subject is a
 * group if any participating adapter names its type.
 *
 * The narrowed projection holds only the resource's chain and the parties' own rows, so a group
 * membership elsewhere in the tenant is not among `memberships`. The adapter probes for one
 * (`tenantGroupMembership`) whenever the proof reads the tenant; group-held identity rows stay in
 * `identityAssignments` (see `GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT`).
 */
export function governanceSubjectOnlyIncomplete(input: {
	readonly groupSubjectTypes: (scopeType: string) => ReadonlySet<string>;
	readonly anyGroupSubjectTypes: ReadonlySet<string>;
	readonly resource: Ref;
	readonly parents: readonly Ref[];
	readonly inheritingTypes: ReadonlySet<string>;
	readonly policy: RolebookPolicy;
	readonly memberships: readonly {
		readonly scope: Ref;
		readonly subject: Ref;
		readonly policyRole: string;
	}[];
	readonly identityAssignments: readonly {
		readonly subject: Ref;
		readonly role: string;
		readonly scope: { readonly resource: Ref; readonly appliesTo: string };
	}[];
	/** A live group membership exists somewhere in the tenant, outside `memberships`. */
	readonly tenantGroupMembership?: boolean;
}): boolean {
	const memberIsGroup = (row: { readonly subject: Ref; readonly scope: Ref }) =>
		input.groupSubjectTypes(row.scope.type).has(row.subject.type);
	const identityIsGroup = (subject: Ref) => input.anyGroupSubjectTypes.has(subject.type);
	const proofReadsTenant = isInheritingScope(
		hierarchyTypeGraph(input.policy.resources),
		input.inheritingTypes,
		input.resource.type,
	);
	if (
		proofReadsTenant &&
		(input.tenantGroupMembership === true ||
			input.memberships.some(memberIsGroup) ||
			input.identityAssignments.some((row) => identityIsGroup(row.subject)))
	)
		return true;
	const resourceKey = subjectKey(input.resource);
	const parentKeys = new Set(input.parents.map(subjectKey));
	const inherits = input.inheritingTypes.has(input.resource.type);
	for (const row of input.memberships) {
		const key = subjectKey(row.scope);
		const reaches = key === resourceKey || (inherits && parentKeys.has(key));
		if (reaches && memberIsGroup(row)) return true;
	}
	for (const row of input.identityAssignments) {
		const key = subjectKey(row.scope.resource);
		const reaches =
			key === resourceKey || (row.scope.appliesTo === "descendants" && parentKeys.has(key));
		if (reaches && identityIsGroup(row.subject)) return true;
	}
	return false;
}

function subjectKey(subject: Ref): string {
	return JSON.stringify([subject.type, subject.id]);
}

/** One principal's enrolled identity evidence: assignment rows, groups, and expiry instants. */
export interface GovernancePrincipalRead {
	readonly edgeExpiries?: ReadonlyMap<string, readonly string[]>;
	readonly rows: readonly GovernanceIdentityRow[];
	readonly expiries: readonly string[];
	readonly groups: readonly Ref[];
}

/**
 * A resolved local identity as governance evidence. No resolution is an empty principal; an
 * assignment without a full holder, role and scope, or a group with an empty key, is
 * `"unavailable"`. Groups are deduplicated in first-seen order.
 */
export function governancePrincipalRead(
	local: LocalIdentityResolution | undefined,
): GovernancePrincipalRead | "unavailable" {
	if (!local) return { rows: [], groups: [], expiries: [] };
	const ends = local.principal.assignmentExpiries;
	if (
		ends !== undefined &&
		(!Array.isArray(ends) ||
			ends.length !== local.principal.assignments.length ||
			[...ends].some((at) => at !== null && !validEpochMs(at)))
	)
		return "unavailable";
	const rows: GovernanceIdentityRow[] = [];
	for (const [index, assignment] of local.principal.assignments.entries()) {
		const expiresAt = ends?.[index];
		const holder = assignment.subject;
		const resource = assignment.scope?.resource;
		const appliesTo = assignment.scope?.appliesTo;
		if (
			holder === undefined ||
			holder.type.length === 0 ||
			holder.id.length === 0 ||
			assignment.role.length === 0 ||
			resource === undefined ||
			resource.type.length === 0 ||
			resource.id.length === 0 ||
			(appliesTo !== "self" && appliesTo !== "descendants")
		)
			return "unavailable";
		rows.push({
			...(typeof expiresAt === "number" && { expiresAt }),
			subjectType: holder.type,
			subjectId: holder.id,
			role: assignment.role,
			scopeType: resource.type,
			scopeId: resource.id,
			appliesTo,
		});
	}
	const groups: { type: string; id: string }[] = [];
	const seen = new Set<string>();
	for (const group of local.principal.groups ?? []) {
		if (group.type.length === 0 || group.id.length === 0) return "unavailable";
		const key = subjectKey(group);
		if (seen.has(key)) continue;
		seen.add(key);
		groups.push({ type: group.type, id: group.id });
	}
	const expiries = [...local.expiryDependencies];
	const edgeExpiries = new Map<string, string[]>();
	for (const fact of local.principal.authorizationFacts ?? []) {
		if (fact.expiresAt === undefined) continue;
		if (!validEpochMs(fact.expiresAt)) return "unavailable";
		const instant = new Date(fact.expiresAt);
		if (!fact.group) {
			expiries.push(instant.toISOString());
			continue;
		}
		const key = identityExpiryKey(local.principal.subject, fact.group);
		const ends = edgeExpiries.get(key) ?? [];
		ends.push(instant.toISOString());
		edgeExpiries.set(key, ends);
	}
	return { rows, groups, expiries, ...(edgeExpiries.size > 0 && { edgeExpiries }) };
}

/**
 * The enrolled identity evidence for `subjects` and their direct groups (one level): every
 * distinct assignment row, and each principal's expiry instants by subject key. Any principal
 * that cannot be read makes the whole set `"unavailable"`.
 */
export async function collectGovernanceIdentity(
	subjects: readonly Ref[],
	read: (subject: Ref) => Promise<GovernancePrincipalRead | "unavailable">,
): Promise<
	| {
			readonly rows: readonly GovernanceIdentityRow[];
			readonly expiries: ReadonlyMap<string, readonly string[]>;
	  }
	| "unavailable"
> {
	const rows: GovernanceIdentityRow[] = [];
	const expiries = new Map<string, readonly string[]>();
	const seenSubjects = new Set<string>();
	const seenRows = new Set<string>();
	const take = async (subject: Ref, followGroups: boolean): Promise<"ok" | "unavailable"> => {
		if (subject.type.length === 0 || subject.id.length === 0) return "unavailable";
		const key = subjectKey(subject);
		if (seenSubjects.has(key)) return "ok";
		seenSubjects.add(key);
		const principal = await read(subject);
		if (principal === "unavailable") return "unavailable";
		if (principal.expiries.length > 0) expiries.set(key, principal.expiries);
		for (const [edge, ends] of principal.edgeExpiries ?? []) expiries.set(edge, ends);
		for (const row of principal.rows) {
			const rowKey = JSON.stringify([
				row.subjectType,
				row.subjectId,
				row.role,
				row.scopeType,
				row.scopeId,
				row.appliesTo,
				row.expiresAt ?? null,
			]);
			if (seenRows.has(rowKey)) continue;
			seenRows.add(rowKey);
			rows.push(row);
		}
		if (!followGroups) return "ok";
		for (const group of principal.groups) {
			if ((await take(group, false)) === "unavailable") return "unavailable";
		}
		return "ok";
	};
	for (const subject of subjects) {
		if ((await take(subject, true)) === "unavailable") return "unavailable";
	}
	return { rows, expiries };
}

/** A principal closure: the subject first, then each distinct group. */
export function governanceClosure(
	subject: Ref,
	groups: readonly Ref[],
): readonly GovernanceFoundationRef[] {
	const closure: GovernanceFoundationRef[] = [{ type: subject.type, id: subject.id }];
	const seen = new Set<string>([subjectKey(subject)]);
	for (const group of groups) {
		const key = subjectKey(group);
		if (seen.has(key)) continue;
		seen.add(key);
		closure.push({ type: group.type, id: group.id });
	}
	return closure;
}

/**
 * The outbox receipt intent and entry for an applied governed effect, sealed at `occurredAt`:
 * decision metadata over the policy, tenant-role and sharing revisions, and one event.
 */
export function governedOutboxEntry(input: {
	readonly request: GovernanceFoundationRequest;
	readonly snapshot: GovernanceRuleSnapshot;
	readonly sharingRevision: string;
	readonly occurredAt: number;
	readonly executionKey: string;
	readonly environmentId: string;
}) {
	const { request, snapshot, sharingRevision, executionKey } = input;
	const sealedAt = new Date(input.occurredAt).toISOString();
	const metadata = captureAuthorizationDecisionMetadata({
		schemaVersion: 1,
		scopeId: request.tenantId,
		authorityEpoch: request.restoreEpoch,
		policyVersion: snapshot.policyRevision,
		revisions: [
			{ domain: "policy", scope: request.tenantId, revision: snapshot.policyRevision },
			{ domain: "tenantRoles", scope: request.tenantId, revision: snapshot.tenantRoleRevision },
			{ domain: "sharing", scope: request.payload.resource.id, revision: sharingRevision },
		],
		evaluatedAt: sealedAt,
		consistency: {
			mode: "consistentLocalSnapshot",
			snapshotId: request.requestId,
			snapshotObservedAt: sealedAt,
		},
	});
	const operation = `governance.${request.payload.command}`;
	return {
		intent: {
			environmentId: input.environmentId,
			scopeId: request.tenantId,
			actorType: request.requester.type,
			actorId: request.requester.id,
			idempotencyKey: executionKey,
			operation,
			payloadDigest: request.payloadDigest,
		},
		entry: {
			receiptId: executionKey,
			result: { status: "applied", command: request.payload.command, sharingRevision },
			metadata,
			sealedAt,
			events: [
				{
					eventId: executionKey,
					kind: operation,
					payload: {
						tenantId: request.tenantId,
						requestId: request.requestId,
						command: request.payload.command,
						resourceId: request.payload.resource.id,
						resourceType: request.payload.resource.type,
						actorType: request.requester.type,
						actorId: request.requester.id,
						sharingRevision,
					},
				},
			],
		},
	} as const;
}
