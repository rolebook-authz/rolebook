/**
 * @internal PROVISIONAL ROLEBOOK-74 governance FOUNDATION: pure request state transitions, seal
 * evaluation, outcome ledger semantics, restore admission and public privacy mapping.
 *
 * This is NOT a live authorization entry point and it is not exported. It performs no I/O, holds
 * no lock, reads no clock and runs no Core evaluation; it cannot apply a Sharing effect and it does
 * not decide that one is authorized in any real transaction. The later SQL/hierarchy integration
 * must feed it evidence read from its own locked coherent view and persist its results under the
 * constraints in `governance-foundation-schema.ts`. Anything it is given that is malformed,
 * missing or unavailable yields a refusal or an unavailable answer, never a default.
 *
 * Every value returned is frozen. Every transition takes an `expectedRevision` and fails with
 * `revision_conflict` unless it matches, which is how cancellation and seal are serialized: the
 * first to commit increments the revision and the other must re-read.
 */
import { createHash } from "node:crypto";
import {
	captureGovernanceFoundationClosure,
	captureGovernanceFoundationPayload,
	captureGovernanceFoundationPolicyRolePair,
	captureGovernanceFoundationPriorWitness,
	captureGovernanceFoundationRef,
	canonicalGovernanceFoundationJson,
	governanceFoundationOpaqueId,
	governanceFoundationPayloadDigest,
	sameGovernanceFoundationRef,
} from "./governance-foundation-capture.js";
import { GOVERNANCE_FOUNDATION_SCHEMA } from "./governance-foundation-schema.js";
import {
	GOVERNANCE_FOUNDATION_LIMITS,
	GOVERNANCE_FOUNDATION_REFUSAL_CODES,
	type GovernanceFoundationDecisionRecord,
	type GovernanceFoundationGuardName,
	type GovernanceFoundationPartyRole,
	type GovernanceFoundationPayload,
	type GovernanceFoundationOwnerConsent,
	type GovernanceFoundationOutcome,
	type GovernanceFoundationOutcomeKind,
	type GovernanceFoundationPolicyRolePair,
	type GovernanceFoundationPublicStatus,
	type GovernanceFoundationRef,
	type GovernanceFoundationRefusalCode,
	type GovernanceFoundationRequest,
	type GovernanceFoundationTransferInitiation,
	type GovernanceFoundationUnavailableCode,
} from "./governance-foundation-types.js";

export type { GovernanceFoundationRequest } from "./governance-foundation-types.js";

const hasOwn = Object.hasOwn;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;

function samePair(
	left: GovernanceFoundationPolicyRolePair,
	right: GovernanceFoundationPolicyRolePair,
): boolean {
	return (
		left.policyRevision === right.policyRevision &&
		left.tenantRoleRevision === right.tenantRoleRevision &&
		left.governanceRuleId === right.governanceRuleId &&
		left.governanceRuleRevision === right.governanceRuleRevision
	);
}

const safeInteger = (value: unknown, minimum: number, maximum: number): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;

/** Own data property, or `undefined` for a missing key, an accessor or a throwing proxy. */
function own(value: unknown, key: string): { readonly value: unknown } | undefined {
	try {
		if (value === null || typeof value !== "object") return undefined;
		const descriptor = getOwnPropertyDescriptor(value, key);
		return descriptor && "value" in descriptor ? { value: descriptor.value } : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Capture exactly `keys` from a plain object's own data properties (missing keys read as absent
 * and are left to each caller's validator). Extra keys, accessors or a throwing proxy: `undefined`.
 */
function take<K extends string>(
	value: unknown,
	keys: readonly K[],
): Readonly<Record<K, unknown>> | undefined {
	try {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return undefined;
		for (const key of Reflect.ownKeys(value))
			if (typeof key !== "string" || !(keys as readonly string[]).includes(key)) return undefined;
		const result = Object.create(null) as Record<K, unknown>;
		for (const key of keys) {
			if (!hasOwn(value, key)) continue;
			const field = own(value, key);
			if (!field) return undefined;
			result[key] = field.value;
		}
		return Object.freeze(result);
	} catch {
		return undefined;
	}
}

/* ------------------------------------------------------------------------------------------ */
/* Clock and deadline                                                                          */
/* ------------------------------------------------------------------------------------------ */

/**
 * An authority wall-clock reading. `now` is ALWAYS a safe, non-negative, integral epoch
 * millisecond: exactly the domain both SQL stores persist (`created_at`, `recorded_at`,
 * `deadline`) and consent reconstruction accepts. A reading outside that domain (fractional,
 * negative, non-finite, above `Number.MAX_SAFE_INTEGER`) is `CLOCK_UNAVAILABLE`, never rounded.
 */
export type GovernanceFoundationClockReading =
	| { readonly ok: true; readonly now: number }
	| { readonly ok: false; readonly code: "CLOCK_UNAVAILABLE" };

const CLOCK_UNAVAILABLE: GovernanceFoundationClockReading = Object.freeze({
	ok: false,
	code: "CLOCK_UNAVAILABLE",
});

/**
 * Read an authority wall clock once. A missing, throwing or regressing reading (strictly less
 * than `previous`, the last reading of the same attempt), or one outside the persistable
 * integral-millisecond domain, is unavailable, never permission to continue.
 */
export function readGovernanceFoundationClock(
	read: unknown,
	previous?: number,
): GovernanceFoundationClockReading {
	if (typeof read !== "function") return CLOCK_UNAVAILABLE;
	let now: unknown;
	try {
		now = (read as () => unknown)();
	} catch {
		return CLOCK_UNAVAILABLE;
	}
	if (!safeInteger(now, 0, Number.MAX_SAFE_INTEGER)) return CLOCK_UNAVAILABLE;
	if (
		previous !== undefined &&
		(!safeInteger(previous, 0, Number.MAX_SAFE_INTEGER) || now < previous)
	)
		return CLOCK_UNAVAILABLE;
	return Object.freeze({ ok: true, now });
}

/**
 * Latest authority observation already bound to this request attempt: owner-consent creation and
 * every recorded decision. Pass it as the previous reading of `readGovernanceFoundationClock`.
 * The attempt clock must not move backwards. Absent until the attempt has observed a clock.
 */
export function governanceFoundationAttemptObservation(
	request: Pick<GovernanceFoundationRequest, "decisions" | "ownerConsent">,
): number | undefined {
	let previous: number | undefined;
	const consentAt = request.ownerConsent?.createdAt;
	if (safeInteger(consentAt, 0, Number.MAX_SAFE_INTEGER)) previous = consentAt;
	for (const decision of request.decisions) {
		if (!safeInteger(decision.recordedAt, 0, Number.MAX_SAFE_INTEGER)) continue;
		if (previous === undefined || decision.recordedAt > previous) previous = decision.recordedAt;
	}
	return previous;
}

/**
 * Reserved spelling of a governed execution key. Direct sharing idempotency keys may still be any
 * other opaque id, including a bare SHA-256 hex digest. Only this exact spelling is rejected, so
 * a caller who can read the request id cannot plant the key the effect will use.
 */
const GOVERNED_EXECUTION_KEY = /^govx\.[0-9a-f]{64}$/;

/** True only for the execution-key spelling `governanceFoundationExecutionKey` produces. */
export function isGovernedExecutionKey(value: unknown): value is string {
	return typeof value === "string" && GOVERNED_EXECUTION_KEY.test(value);
}

/**
 * Governed execution key. The digest is length-prefixed, and the stored spelling carries a
 * reserved prefix the direct command path rejects. It is not a caller-chosen selector and it is
 * never the request id.
 */
export function governanceFoundationExecutionKey(tenantId: string, requestId: string): string {
	const body = `${tenantId.length}:${tenantId}/${requestId.length}:${requestId}`;
	const digest = createHash("sha256")
		.update(`rolebook.governance.execution/1/${body}`, "utf8")
		.digest("hex");
	return `govx.${digest}`;
}

/**
 * The integral millisecond of a reading supplied as evidence, captured from own data only, or
 * `undefined` (unavailable) when it is not an `ok` reading in the persistable domain. Every pure
 * entry point that consumes a clock (creation, decision, seal, receipt, resolve) uses this, so a
 * hand-built `{ ok: true, now: 1000.5 }` is refused the same way the reader refuses it.
 */
function authorityMillis(reading: unknown): number | undefined {
	const now = own(reading, "now")?.value;
	return own(reading, "ok")?.value === true && safeInteger(now, 0, Number.MAX_SAFE_INTEGER)
		? now
		: undefined;
}

/** An effect or claim is admissible only strictly before the deadline. */
export function governanceFoundationDeadlineDecision(
	deadline: number,
	now: number,
): "before_deadline" | "expired" {
	return Number.isFinite(now) && Number.isFinite(deadline) && now < deadline
		? "before_deadline"
		: "expired";
}

/* ------------------------------------------------------------------------------------------ */
/* Named guards                                                                                 */
/* ------------------------------------------------------------------------------------------ */

/** Marker for a guard whose projection was missing, malformed or unavailable. */
export const GOVERNANCE_FOUNDATION_PROJECTION_UNAVAILABLE = "PROJECTION_UNAVAILABLE";

export type GovernanceFoundationGuardResult =
	| { readonly guard: "allow" }
	| { readonly guard: "refuse"; readonly code: "NOT_GRANTED" | "EXPLICIT_DENY" }
	| { readonly guard: "unavailable"; readonly code: "AUTHORITY_UNAVAILABLE" };

/**
 * Map one Core decision code for a named guard that needs an allow. `ALLOWED` is the only
 * positive result; `NOT_GRANTED` and `EXPLICIT_DENY` refuse; the five invalid codes, an
 * unavailable projection and any unrecognised value are `AUTHORITY_UNAVAILABLE`.
 */
export function mapGovernanceFoundationCoreCode(code: unknown): GovernanceFoundationGuardResult {
	switch (code) {
		case "ALLOWED":
			return Object.freeze({ guard: "allow" });
		case "NOT_GRANTED":
		case "EXPLICIT_DENY":
			return Object.freeze({ guard: "refuse", code });
		default:
			return Object.freeze({ guard: "unavailable", code: "AUTHORITY_UNAVAILABLE" });
	}
}

const MEMBER_GUARDS: Readonly<
	Record<"grantRole" | "changeRole" | "revokeMember", readonly GovernanceFoundationGuardName[]>
> = Object.freeze({
	grantRole: Object.freeze(["management.members", "ceiling.next_role"] as const),
	changeRole: Object.freeze([
		"management.members",
		"ceiling.next_role",
		"ceiling.current_role",
	] as const),
	revokeMember: Object.freeze(["management.members", "ceiling.current_role"] as const),
});
const TRANSFER_APPROVER_GUARDS: readonly GovernanceFoundationGuardName[] = Object.freeze([
	"management.ownership",
]);
const TRANSFER_ACTOR_GUARDS: readonly GovernanceFoundationGuardName[] = Object.freeze([
	"management.ownership",
	"ownership.post_state",
]);

/**
 * The exact named guards a party must pass, derived only from the command and the party's role.
 * There is no caller-chosen set: evidence that omits one is unavailable, evidence that adds a name
 * outside this set is unavailable, so the ownership-management guard cannot be skipped.
 *
 * - grant: `management.members`, `ceiling.next_role`;
 * - change: `management.members`, `ceiling.next_role`, `ceiling.current_role`;
 * - revoke: `management.members`, `ceiling.current_role`;
 * - transfer approver (either mode, including sponsor-mode extra approvers): `management.ownership`;
 * - transfer sponsor or consenting owner (the DS actor): `management.ownership`,
 *   `ownership.post_state`.
 *
 * `sponsor` and `consenter` exist only for transfers; asking for them otherwise is `undefined`.
 */
export function governanceFoundationRequiredGuards(
	command: GovernanceFoundationPayload["command"],
	role: GovernanceFoundationPartyRole,
): readonly GovernanceFoundationGuardName[] | undefined {
	if (command === "transferOwnership")
		return role === "approver" ? TRANSFER_APPROVER_GUARDS : TRANSFER_ACTOR_GUARDS;
	return role === "approver" ? MEMBER_GUARDS[command] : undefined;
}

type GuardOutcome =
	| { readonly kind: "allow" }
	| { readonly kind: "refuse"; readonly code: "NOT_GRANTED" | "EXPLICIT_DENY" }
	| { readonly kind: "ineligible" }
	| { readonly kind: "unavailable" };

const UNAVAILABLE_GUARD: GuardOutcome = Object.freeze({ kind: "unavailable" });

/**
 * Evaluate one party's guard evidence `{ eligibility, guards }` against the derived `required`
 * names. `guards` is a plain object keyed exactly by those names, each the raw Core code of that
 * guard evaluated for the party as its own subject. A missing or extra name, an accessor, or any
 * malformed value is unavailable; one refusal refuses; only all-`ALLOWED` plus confirmed
 * eligibility allows. A caller cannot assert "authorized".
 *
 * Warning: a refusing guard is read before `"unavailable"` eligibility, so it refuses even when
 * the party's standing is unconfirmed. Evidence that cannot confirm a party must not pass a
 * refusal it cannot stand behind: replace such codes with an unavailable one first.
 */
function guardEvidence(
	value: unknown,
	required: readonly GovernanceFoundationGuardName[],
): GuardOutcome {
	const input = take(value, ["eligibility", "guards"]);
	const eligibility = input?.eligibility;
	if (
		!input ||
		(eligibility !== "eligible" && eligibility !== "ineligible" && eligibility !== "unavailable")
	)
		return UNAVAILABLE_GUARD;
	const guards = take(input.guards, required);
	if (!guards || required.some((name) => !hasOwn(guards, name))) return UNAVAILABLE_GUARD;
	if (eligibility === "ineligible") return Object.freeze({ kind: "ineligible" });
	let unavailable = eligibility === "unavailable";
	for (const name of required) {
		const mapped = mapGovernanceFoundationCoreCode(guards[name]);
		if (mapped.guard === "refuse") return Object.freeze({ kind: "refuse", code: mapped.code });
		if (mapped.guard === "unavailable") unavailable = true;
	}
	return unavailable ? UNAVAILABLE_GUARD : Object.freeze({ kind: "allow" });
}

/* ------------------------------------------------------------------------------------------ */
/* Request creation                                                                             */
/* ------------------------------------------------------------------------------------------ */

export type GovernanceFoundationCreateResult =
	| { readonly ok: true; readonly request: GovernanceFoundationRequest }
	| { readonly ok: false; readonly disposition: "invalid_request" }
	/** The owner's own direct-owner transfer guard refused, or the owner is not eligible. */
	| {
			readonly ok: false;
			readonly disposition: "refused";
			readonly code: "NOT_GRANTED" | "EXPLICIT_DENY" | "OWNER_CONSENT_MISMATCH" | "EXPIRED";
	  }
	| {
			readonly ok: false;
			readonly disposition: "unavailable";
			readonly code: "AUTHORITY_UNAVAILABLE" | "CLOCK_UNAVAILABLE";
	  };

const CREATE_KEYS = [
	"tenantId",
	"requestId",
	"executionKey",
	"requester",
	"payload",
	"policyRolePair",
	"threshold",
	"deadline",
	"restoreEpoch",
] as const;

/** Present exactly when the requester is the witnessed current owner of a transfer. */
const OWNER_AUTHORIZATION_KEY = "ownerAuthorization";

/** The immutable transfer initiation mode, derived only from the captured request. */
export function governanceFoundationTransferInitiation(
	request: Pick<GovernanceFoundationRequest, "requester" | "payload">,
): GovernanceFoundationTransferInitiation | undefined {
	if (request.payload.command !== "transferOwnership") return undefined;
	return sameGovernanceFoundationRef(request.requester, request.payload.prior.owner)
		? "owner_consent"
		: "owner_sponsor";
}

/**
 * Build the immutable open request. Every input is captured from own data properties; the payload
 * is captured and digested here, so a caller cannot supply a digest, a status, a revision or a
 * consent. The policy/role pair and threshold given here are the CAPTURED baseline compared at
 * seal.
 *
 * A transfer requested by the witnessed current owner must carry `ownerAuthorization`:
 * `{ now, eligibility, guards }`, the authority clock reading and the owner's named consenter
 * guards (`management.ownership`, `ownership.post_state`) from the creation transaction. Only when
 * every guard is `ALLOWED`, the owner is eligible and `now` precedes the deadline is the owner
 * consent constructed. Any other request carrying `ownerAuthorization` is invalid. The integration
 * must write the consent row in the same transaction as the request row.
 */
export function createGovernanceFoundationRequest(
	input: unknown,
): GovernanceFoundationCreateResult {
	const invalid = Object.freeze({ ok: false, disposition: "invalid_request" } as const);
	const fields: Record<string, unknown> = Object.create(null);
	let ownerAuthorization: { readonly value: unknown } | undefined;
	try {
		if (input === null || typeof input !== "object") return invalid;
		const prototype = Object.getPrototypeOf(input);
		if (prototype !== Object.prototype && prototype !== null) return invalid;
		for (const key of Reflect.ownKeys(input))
			if (
				typeof key !== "string" ||
				(key !== OWNER_AUTHORIZATION_KEY && !(CREATE_KEYS as readonly string[]).includes(key))
			)
				return invalid;
		for (const key of CREATE_KEYS) {
			const field = own(input, key);
			if (!field) return invalid;
			fields[key] = field.value;
		}
		if (hasOwn(input, OWNER_AUTHORIZATION_KEY)) {
			ownerAuthorization = own(input, OWNER_AUTHORIZATION_KEY);
			if (!ownerAuthorization) return invalid;
		}
	} catch {
		return invalid;
	}
	const { tenantId, requestId, executionKey, threshold, deadline, restoreEpoch } = fields;
	const requester = captureGovernanceFoundationRef(fields.requester);
	const policyRolePair = captureGovernanceFoundationPolicyRolePair(fields.policyRolePair);
	const captured = captureGovernanceFoundationPayload(fields.payload);
	if (
		!governanceFoundationOpaqueId(tenantId) ||
		!governanceFoundationOpaqueId(requestId) ||
		!governanceFoundationOpaqueId(executionKey) ||
		!governanceFoundationOpaqueId(restoreEpoch) ||
		!requester ||
		!policyRolePair ||
		!captured.ok ||
		captured.payload.tenantId !== tenantId ||
		!safeInteger(threshold, 0, GOVERNANCE_FOUNDATION_LIMITS.maxThreshold) ||
		!safeInteger(deadline, 1, Number.MAX_SAFE_INTEGER) ||
		executionKey === requestId
	)
		return invalid;
	const payload = captured.payload;
	const ownerRequested =
		governanceFoundationTransferInitiation({ requester, payload }) === "owner_consent";
	if (ownerRequested !== (ownerAuthorization !== undefined)) return invalid;

	let ownerConsent: GovernanceFoundationOwnerConsent | null = null;
	if (ownerRequested && payload.command === "transferOwnership") {
		const authorization = take(ownerAuthorization?.value, ["now", "eligibility", "guards"]);
		if (!authorization) return invalid;
		// The consent's `createdAt` must be persistable and must rehydrate unchanged: a fractional,
		// negative or oversized reading is an unavailable clock, never a consent that later turns
		// into OWNER_CONSENT_MISMATCH.
		const now = authorityMillis(authorization.now);
		if (now === undefined)
			return Object.freeze({ ok: false, disposition: "unavailable", code: "CLOCK_UNAVAILABLE" });
		const guard = guardEvidence(
			{ eligibility: authorization.eligibility, guards: authorization.guards },
			TRANSFER_ACTOR_GUARDS,
		);
		if (guard.kind === "unavailable")
			return Object.freeze({
				ok: false,
				disposition: "unavailable",
				code: "AUTHORITY_UNAVAILABLE",
			});
		if (guard.kind === "ineligible")
			return Object.freeze({
				ok: false,
				disposition: "refused",
				code: "OWNER_CONSENT_MISMATCH",
			});
		if (guard.kind === "refuse")
			return Object.freeze({ ok: false, disposition: "refused", code: guard.code });
		if (governanceFoundationDeadlineDecision(deadline, now) === "expired")
			return Object.freeze({ ok: false, disposition: "refused", code: "EXPIRED" });
		ownerConsent = Object.freeze({
			tenantId,
			requestId,
			payloadDigest: captured.digest,
			resource: payload.resource,
			owner: payload.prior.owner,
			ownershipRevision: payload.prior.ownershipRevision,
			policyRolePair,
			createdAt: now,
			invalidationReason: null,
		});
	}
	return Object.freeze({
		ok: true,
		request: Object.freeze({
			tenantId,
			requestId,
			requester,
			payload,
			payloadDigest: captured.digest,
			policyRolePair,
			threshold,
			deadline,
			restoreEpoch,
			state: "open",
			revision: 0,
			decisions: Object.freeze([]),
			execution: Object.freeze({ executionKey, attempt: 0 }),
			refusal: null,
			ownerConsent,
		} satisfies GovernanceFoundationRequest),
	});
}

/* ------------------------------------------------------------------------------------------ */
/* Owner consent binding and reconstruction                                                     */
/* ------------------------------------------------------------------------------------------ */

export type GovernanceFoundationConsentStanding =
	/** No consent applies (not an owner-requested transfer) and none is present. */
	| "not_applicable"
	/** Owner-requested transfer with a consent that binds every sealed fact of this request. */
	| "valid"
	/**
	 * A consent is present and well formed but differs in a sealed field, OR carries a stored
	 * invalidation marker: terminal `OWNER_CONSENT_MISMATCH`, never refreshed.
	 */
	| "mismatch"
	/** Owner mode without a consent row, or a consent row on a request that cannot have one. */
	| "missing_or_stray";

/**
 * Compare a request's consent with every sealed fact of the request: tenant, request id, payload
 * digest (re-derived from the payload, not trusted from the stored field), resource type/id/
 * incarnation, owner (both the witnessed owner and the requester), ownership revision, the full
 * policy/role pair and a finite creation time before the deadline. Validity is by value, so a
 * consent reconstructed from storage is judged exactly like one created in this process. A
 * consent whose invalidation marker is set is `mismatch` before any binding is compared: an
 * invalidated consent can never become valid again, even if every binding still matches.
 */
export function governanceFoundationConsentStanding(
	request: GovernanceFoundationRequest,
): GovernanceFoundationConsentStanding {
	const mode = governanceFoundationTransferInitiation(request);
	const consent = request.ownerConsent;
	if (mode !== "owner_consent") return consent === null ? "not_applicable" : "missing_or_stray";
	if (consent === null || typeof consent !== "object") return "missing_or_stray";
	const payload = request.payload;
	if (payload.command !== "transferOwnership") return "missing_or_stray";
	if (consent.invalidationReason !== null) return "mismatch";
	const bound =
		consent.tenantId === request.tenantId &&
		consent.requestId === request.requestId &&
		consent.payloadDigest === request.payloadDigest &&
		consent.payloadDigest === governanceFoundationPayloadDigest(payload) &&
		consent.resource.type === payload.resource.type &&
		consent.resource.id === payload.resource.id &&
		consent.resource.incarnation === payload.resource.incarnation &&
		sameGovernanceFoundationRef(consent.owner, payload.prior.owner) &&
		sameGovernanceFoundationRef(consent.owner, request.requester) &&
		consent.ownershipRevision === payload.prior.ownershipRevision &&
		samePair(consent.policyRolePair, request.policyRolePair) &&
		safeInteger(consent.createdAt, 0, Number.MAX_SAFE_INTEGER) &&
		consent.createdAt < request.deadline;
	return bound ? "valid" : "mismatch";
}

export type GovernanceFoundationConsentReconstruction =
	| { readonly ok: true; readonly consent: GovernanceFoundationOwnerConsent }
	/** The stored row is unreadable: unavailable, never a refusal or an absent consent. */
	| { readonly ok: false; readonly reason: "malformed_row" };

const CONSENT_ROW_KEYS = [
	"tenant_id",
	"request_id",
	"payload_digest",
	"resource_type",
	"resource_id",
	"resource_incarnation",
	"owner_type",
	"owner_id",
	"ownership_revision",
	"policy_revision",
	"tenant_role_revision",
	"governance_rule_id",
	"governance_rule_revision",
	"created_at",
	// Not a binding, but REQUIRED: a row read without its marker cannot be rehydrated.
	"invalidation_reason",
] as const;

/**
 * Reconstruct an owner consent from a stored `governance_owner_consent` row (column names as in
 * `GOVERNANCE_FOUNDATION_SCHEMA`). Every column is captured strictly; the result is a plain frozen
 * value with no process identity, and its validity is decided only by
 * `governanceFoundationConsentStanding` comparing every binding against the request. The stored
 * write-once `invalidation_reason` column is required (`NULL` or a closed refusal code) and is
 * carried as `invalidationReason`; a set marker makes the consent's standing a terminal mismatch.
 */
export function reconstructGovernanceFoundationOwnerConsent(
	row: unknown,
): GovernanceFoundationConsentReconstruction {
	const malformed = Object.freeze({ ok: false, reason: "malformed_row" } as const);
	const source = take(row, CONSENT_ROW_KEYS);
	if (!source || CONSENT_ROW_KEYS.some((key) => !hasOwn(source, key))) return malformed;
	const owner = captureGovernanceFoundationRef({ type: source.owner_type, id: source.owner_id });
	const pair = captureGovernanceFoundationPolicyRolePair({
		policyRevision: source.policy_revision,
		tenantRoleRevision: source.tenant_role_revision,
		governanceRuleId: source.governance_rule_id,
		governanceRuleRevision: source.governance_rule_revision,
	});
	const createdAt = source.created_at;
	if (
		!owner ||
		!pair ||
		!governanceFoundationOpaqueId(source.tenant_id) ||
		!governanceFoundationOpaqueId(source.request_id) ||
		typeof source.payload_digest !== "string" ||
		!/^[0-9a-f]{64}$/.test(source.payload_digest) ||
		!governanceFoundationOpaqueId(source.resource_type) ||
		!governanceFoundationOpaqueId(source.resource_id) ||
		!governanceFoundationOpaqueId(source.resource_incarnation) ||
		!governanceFoundationOpaqueId(source.ownership_revision) ||
		!safeInteger(createdAt, 0, Number.MAX_SAFE_INTEGER) ||
		!(source.invalidation_reason === null || isRefusalCode(source.invalidation_reason))
	)
		return malformed;
	return Object.freeze({
		ok: true,
		consent: Object.freeze({
			tenantId: source.tenant_id,
			requestId: source.request_id,
			payloadDigest: source.payload_digest,
			resource: Object.freeze({
				type: source.resource_type,
				id: source.resource_id,
				incarnation: source.resource_incarnation,
			}),
			owner,
			ownershipRevision: source.ownership_revision,
			policyRolePair: pair,
			createdAt,
			invalidationReason: source.invalidation_reason as GovernanceFoundationRefusalCode | null,
		}),
	});
}

const isRefusalCode = (value: unknown): value is GovernanceFoundationRefusalCode =>
	typeof value === "string" &&
	(GOVERNANCE_FOUNDATION_REFUSAL_CODES as readonly string[]).includes(value);

/* ------------------------------------------------------------------------------------------ */
/* Transitions                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export type GovernanceFoundationTransitionFailure =
	| "invalid"
	| "unavailable"
	| "revision_conflict"
	| "not_open"
	| "not_requester"
	| "requester_cannot_decide"
	| "duplicate_approver"
	| "digest_mismatch"
	| "policy_pair_mismatch"
	| "decision_limit";

export type GovernanceFoundationTransition =
	| { readonly ok: true; readonly request: GovernanceFoundationRequest }
	| { readonly ok: false; readonly reason: GovernanceFoundationTransitionFailure };

const fail = (reason: GovernanceFoundationTransitionFailure): GovernanceFoundationTransition =>
	Object.freeze({ ok: false, reason });

function next(
	request: GovernanceFoundationRequest,
	changes: Partial<
		Pick<GovernanceFoundationRequest, "state" | "decisions" | "execution" | "refusal">
	>,
): GovernanceFoundationTransition {
	return Object.freeze({
		ok: true,
		request: Object.freeze({ ...request, ...changes, revision: request.revision + 1 }),
	});
}

function precondition(
	request: GovernanceFoundationRequest,
	expectedRevision: unknown,
): GovernanceFoundationTransitionFailure | undefined {
	if (!safeInteger(expectedRevision, 0, Number.MAX_SAFE_INTEGER)) return "invalid";
	if (expectedRevision !== request.revision) return "revision_conflict";
	if (request.state !== "open") return "not_open";
	return undefined;
}

/** SHA-256 over a complete principal set: approver first, then the rest in canonical order. */
export function governanceFoundationPrincipalDigest(
	closure: readonly GovernanceFoundationRef[],
): string {
	// Closures are captured distinct, so this key order is strict and total.
	const key = (ref: GovernanceFoundationRef) => `${ref.type}\u0000${ref.id}`;
	const [first, ...rest] = closure;
	const ordered = [first, ...[...rest].sort((left, right) => (key(left) < key(right) ? -1 : 1))];
	return createHash("sha256")
		.update(ordered.map((ref) => canonicalGovernanceFoundationJson(ref)).join("\n"), "utf8")
		.digest("hex");
}

/**
 * Record one approval or rejection. The record stores only the approver of record, the request
 * facts it was given against, a digest of the approver's complete principal set and the authority
 * time; there is no session, no fact and no "counted" flag. One decision per `(request, approver)`,
 * whichever kind. The requester adds no approval count and cannot reject its own request (it
 * cancels instead). Recording counts nothing: counting happens only in
 * `evaluateGovernanceFoundationSeal` from the locked guard evidence.
 */
export function recordGovernanceFoundationDecision(
	request: GovernanceFoundationRequest,
	value: {
		readonly expectedRevision: number;
		readonly approver: unknown;
		readonly decision: unknown;
		readonly payloadDigest: unknown;
		readonly policyRolePair: unknown;
		readonly principalClosure: unknown;
		readonly now: GovernanceFoundationClockReading;
	},
): GovernanceFoundationTransition {
	const input = take(value, [
		"expectedRevision",
		"approver",
		"decision",
		"payloadDigest",
		"policyRolePair",
		"principalClosure",
		"now",
	]);
	if (!input) return fail("invalid");
	const blocked = precondition(request, input.expectedRevision);
	if (blocked) return fail(blocked);
	const approver = captureGovernanceFoundationRef(input.approver);
	const pair = captureGovernanceFoundationPolicyRolePair(input.policyRolePair);
	const decision = input.decision;
	if (!approver || !pair || (decision !== "approve" && decision !== "reject"))
		return fail("invalid");
	if (sameGovernanceFoundationRef(approver, request.requester))
		return fail("requester_cannot_decide");
	if (input.payloadDigest !== request.payloadDigest) return fail("digest_mismatch");
	if (!samePair(pair, request.policyRolePair)) return fail("policy_pair_mismatch");
	if (request.decisions.some((record) => sameGovernanceFoundationRef(record.approver, approver)))
		return fail("duplicate_approver");
	if (request.decisions.length >= GOVERNANCE_FOUNDATION_LIMITS.maxDecisions)
		return fail("decision_limit");
	const closure = captureGovernanceFoundationClosure(input.principalClosure);
	const now = authorityMillis(input.now);
	const prior = governanceFoundationAttemptObservation(request);
	if (
		!closure ||
		!sameGovernanceFoundationRef(closure[0] as GovernanceFoundationRef, approver) ||
		now === undefined ||
		(prior !== undefined && now < prior)
	)
		return fail("unavailable");
	const record: GovernanceFoundationDecisionRecord = Object.freeze({
		tenantId: request.tenantId,
		requestId: request.requestId,
		approver,
		decision,
		payloadDigest: request.payloadDigest,
		policyRolePair: request.policyRolePair,
		principalDigest: governanceFoundationPrincipalDigest(closure),
		recordedAt: now,
	});
	return next(request, { decisions: Object.freeze([...request.decisions, record]) });
}

/**
 * Requester-only cancellation, legal only while `open`. Once sealed (or any terminal state) it
 * fails `not_open`; a concurrent seal that committed first makes it fail `revision_conflict`.
 */
export function cancelGovernanceFoundationRequest(
	request: GovernanceFoundationRequest,
	value: { readonly expectedRevision: number; readonly caller: unknown },
): GovernanceFoundationTransition {
	const input = take(value, ["expectedRevision", "caller"]);
	if (!input) return fail("invalid");
	const blocked = precondition(request, input.expectedRevision);
	if (blocked) return fail(blocked);
	const caller = captureGovernanceFoundationRef(input.caller);
	if (!caller) return fail("invalid");
	if (!sameGovernanceFoundationRef(caller, request.requester)) return fail("not_requester");
	return next(request, { state: "cancelled" });
}

export type GovernanceFoundationConsentInvalidation =
	/** Consent marked and the request terminally refused `OWNER_CONSENT_MISMATCH`, in one step. */
	| { readonly status: "invalidated"; readonly request: GovernanceFoundationRequest }
	/** Already invalidated: the FIRST reason is kept and returned; nothing changes. */
	| { readonly status: "already_invalidated"; readonly reason: GovernanceFoundationRefusalCode }
	/** The request has no owner consent (not an owner-requested transfer, or missing). */
	| { readonly status: "absent" }
	/** The request already reached another terminal state; nothing changes. */
	| { readonly status: "request_terminal"; readonly state: GovernanceFoundationRequest["state"] }
	| { readonly status: "invalid" };

/**
 * Terminally invalidate an owner-requested transfer's consent. Indivisible: the write-once marker
 * and the request's `refused` state change together. The refusal defaults to
 * `OWNER_CONSENT_MISMATCH`; terminal witness classification preserves its specific code. From `open` or
 * `sealed` (an effect-time re-check may invalidate a sealed request). There is no
 * `expectedRevision`: invalidation wins over any decision evaluated before it, because it bumps the
 * revision and leaves a terminal state no seal, receipt or effect can leave. The marker is never
 * cleared or overwritten; recovery needs a NEW request. Mirrors the stores'
 * `invalidateOwnerConsent`.
 */
export function invalidateGovernanceFoundationOwnerConsent(
	request: GovernanceFoundationRequest,
	reason: unknown,
	refusal: GovernanceFoundationRefusalCode = "OWNER_CONSENT_MISMATCH",
): GovernanceFoundationConsentInvalidation {
	if (!isRefusalCode(reason) || !isRefusalCode(refusal))
		return Object.freeze({ status: "invalid" });
	const consent = request.ownerConsent;
	if (consent === null || typeof consent !== "object") return Object.freeze({ status: "absent" });
	if (consent.invalidationReason !== null)
		return Object.freeze({ status: "already_invalidated", reason: consent.invalidationReason });
	if (request.state !== "open" && request.state !== "sealed")
		return Object.freeze({ status: "request_terminal", state: request.state });
	return Object.freeze({
		status: "invalidated",
		request: Object.freeze({
			...request,
			state: "refused",
			refusal,
			ownerConsent: Object.freeze({ ...consent, invalidationReason: reason }),
			revision: request.revision + 1,
		}),
	});
}

/* ------------------------------------------------------------------------------------------ */
/* Beneficiaries, revoke classification and independence                                       */
/* ------------------------------------------------------------------------------------------ */

/** Authoritative principal kind of the payload target, from the identity projection. */
export type GovernanceFoundationPrincipalKind = "user" | "group";

/**
 * Effect class of the role a revoke removes, evaluated from its complete inherited rule closure
 * under the request's sealed policy/role pair: `deny_removing` when any rule anywhere in that
 * closure is a deny (a mixed allow/deny role is deny-removing).
 */
export type GovernanceFoundationRevokedEffect = "allow_only" | "deny_removing";

export interface GovernanceFoundationBeneficiary {
	readonly principal: GovernanceFoundationRef;
	readonly kind: GovernanceFoundationPrincipalKind;
}

const MAX_ROLE_CLOSURE = 128;
const MAX_RULE_EFFECTS = 4096;

/**
 * Classify a removed role from its complete inherited role closure:
 * `[{ role, effects }, ...]`, first entry the removed role itself, every inherited role exactly
 * once, `effects` the effect (`allow`/`deny`) of each of that role's own rules. Any malformed,
 * duplicated, oversized or sparse input is `undefined` (unprovable, so unavailable): an incomplete
 * closure is never read as allow-only. A closure with no deny anywhere is `allow_only`.
 */
export function classifyGovernanceFoundationRevokedEffect(
	removedRole: string,
	closure: unknown,
): GovernanceFoundationRevokedEffect | undefined {
	try {
		if (!Array.isArray(closure) || closure.length < 1 || closure.length > MAX_ROLE_CLOSURE)
			return undefined;
		const seen = new Set<string>();
		let rules = 0;
		let deny = false;
		for (let index = 0; index < closure.length; index += 1) {
			const entry = take(own(closure, String(index))?.value, ["role", "effects"]);
			const role = entry?.role;
			const effects = entry?.effects;
			if (
				!entry ||
				!governanceFoundationOpaqueId(role) ||
				seen.has(role) ||
				(index === 0 && role !== removedRole) ||
				!Array.isArray(effects)
			)
				return undefined;
			seen.add(role);
			rules += effects.length;
			if (rules > MAX_RULE_EFFECTS) return undefined;
			for (let rule = 0; rule < effects.length; rule += 1) {
				const effect = own(effects, String(rule));
				if (!effect || (effect.value !== "allow" && effect.value !== "deny")) return undefined;
				if (effect.value === "deny") deny = true;
			}
		}
		return deny ? "deny_removing" : "allow_only";
	} catch {
		return undefined;
	}
}

/**
 * Who the command actually benefits, derived from the immutable payload plus authoritative
 * seal-time classification, never from a caller-named beneficiary:
 *
 * - grant/change: the target;
 * - allow-only revoke: nobody (the exact-target SELF_PROMOTION guard still excludes the target);
 * - deny-removing revoke: the target;
 * - transfer: the incoming owner, which must be a USER; its groups are not beneficiaries, and the
 *   former owner is not one merely because it may receive a former-owner role.
 *
 * `undefined` means the classification a revoke needs is missing: unavailable.
 */
export function governanceFoundationBeneficiary(
	request: GovernanceFoundationRequest,
	targetKind: GovernanceFoundationPrincipalKind,
	revokedEffect?: GovernanceFoundationRevokedEffect,
): GovernanceFoundationBeneficiary | null | undefined {
	const target = Object.freeze({ principal: request.payload.target, kind: targetKind });
	switch (request.payload.command) {
		case "grantRole":
		case "changeRole":
		case "transferOwnership":
			return target;
		case "revokeMember":
			if (revokedEffect === "allow_only") return null;
			if (revokedEffect === "deny_removing") return target;
			return undefined;
	}
}

export type GovernanceFoundationIndependence =
	| "independent"
	| "is_requester"
	| "is_target"
	| "is_beneficiary"
	| "closure_unavailable";

/**
 * Benefit-directional independence. Never intersects arbitrary group closures:
 *
 * - Requester exclusion is by exact actual identity of the approver of record.
 * - Exact-target SELF_PROMOTION: an approver who IS the target never counts, for every command,
 *   even an allow-only revoke that has no beneficiary.
 * - A USER beneficiary excludes only that exact user; co-members of its groups stay independent.
 * - A GROUP beneficiary excludes every approver whose complete locked principal closure (nested
 *   groups flattened transitively) contains it. Only for a GROUP beneficiary is the closure needed,
 *   and an unavailable closure is then `closure_unavailable`, never independent.
 *
 * `approverClosure` is the approver's complete principal set with the approver first, or
 * `"unavailable"`.
 */
export function governanceFoundationIndependence(
	approver: GovernanceFoundationRef,
	approverClosure: readonly GovernanceFoundationRef[] | "unavailable",
	requester: GovernanceFoundationRef,
	target: GovernanceFoundationRef,
	beneficiary: GovernanceFoundationBeneficiary | null,
): GovernanceFoundationIndependence {
	if (sameGovernanceFoundationRef(approver, requester)) return "is_requester";
	if (sameGovernanceFoundationRef(approver, target)) return "is_target";
	if (beneficiary === null || beneficiary.kind === "user") return "independent";
	if (approverClosure === "unavailable") return "closure_unavailable";
	return approverClosure.some((principal) =>
		sameGovernanceFoundationRef(principal, beneficiary.principal),
	)
		? "is_beneficiary"
		: "independent";
}

type PartyStanding = "qualified" | "unqualified" | "unavailable";

interface CapturedPartyEvidence {
	readonly approver: GovernanceFoundationRef;
	readonly closure: readonly GovernanceFoundationRef[] | "unavailable";
	readonly evidence: unknown;
}

function captureParty(value: unknown): CapturedPartyEvidence | undefined {
	const input = take(value, ["approver", "closure", "eligibility", "guards"]);
	if (!input) return undefined;
	const approver = captureGovernanceFoundationRef(input.approver);
	if (!approver) return undefined;
	let closure: readonly GovernanceFoundationRef[] | "unavailable";
	if (input.closure === "unavailable") closure = "unavailable";
	else {
		const captured = captureGovernanceFoundationClosure(input.closure);
		if (!captured || !sameGovernanceFoundationRef(captured[0] as GovernanceFoundationRef, approver))
			return undefined;
		closure = captured;
	}
	return Object.freeze({
		approver,
		closure,
		evidence: Object.freeze({ eligibility: input.eligibility, guards: input.guards }),
	});
}

function standing(
	party: CapturedPartyEvidence,
	request: GovernanceFoundationRequest,
	beneficiary: GovernanceFoundationBeneficiary | null,
	role: GovernanceFoundationPartyRole,
): PartyStanding {
	const independence = governanceFoundationIndependence(
		party.approver,
		party.closure,
		request.requester,
		request.payload.target,
		beneficiary,
	);
	if (independence === "closure_unavailable") return "unavailable";
	if (independence !== "independent") return "unqualified";
	const required = governanceFoundationRequiredGuards(request.payload.command, role);
	if (!required) return "unavailable";
	const guard = guardEvidence(party.evidence, required);
	if (guard.kind === "allow") return "qualified";
	if (guard.kind === "unavailable") return "unavailable";
	return "unqualified";
}

/* ------------------------------------------------------------------------------------------ */
/* Seal evaluation                                                                              */
/* ------------------------------------------------------------------------------------------ */

/**
 * Seal decisions are produced only by `evaluateGovernanceFoundationSeal`, and each is bound to the
 * exact frozen request object it was evaluated against.
 */
const SEAL_DECISIONS = new WeakMap<object, GovernanceFoundationRequest>();

export type GovernanceFoundationSealDecision =
	| {
			readonly kind: "seal";
			readonly threshold: number;
			readonly required: number;
			readonly counted: number;
			/** Exactly the counted approvers, in decision order. */
			readonly countedApprovers: readonly GovernanceFoundationRef[];
	  }
	| {
			readonly kind: "pending";
			readonly threshold: number;
			readonly required: number;
			readonly counted: number;
			readonly countedApprovers: readonly GovernanceFoundationRef[];
	  }
	| { readonly kind: "reject" }
	| { readonly kind: "refuse"; readonly code: GovernanceFoundationRefusalCode }
	| { readonly kind: "expired" }
	| { readonly kind: "unavailable"; readonly code: GovernanceFoundationUnavailableCode };

function decider(request: GovernanceFoundationRequest) {
	return <T extends GovernanceFoundationSealDecision>(decision: T): T => {
		const frozen = Object.freeze(decision);
		SEAL_DECISIONS.set(frozen, request);
		return frozen;
	};
}

/**
 * Evidence for one seal evaluation. Every field must come from the integration's locked view:
 *
 * - `now`: a reading from `readGovernanceFoundationClock`;
 * - `policy`: the CURRENT policy/role pair (full identity) and current configured threshold;
 * - `current`: the current resource incarnation and exact prior-state witness, `"absent"` when the
 *   locked view read no live incarnation of the resource at all (no resource row, or sharing state
 *   never initialized or deleted), or `"unavailable"`. `"absent"` is refused exactly as a different
 *   incarnation is (`INCARNATION_MISMATCH`), so a caller who does not hold the incarnation learns
 *   nothing about whether the resource exists;
 * - `target`: the target's confirmed tenant eligibility and authoritative principal kind;
 * - `revokedRole` (revokeMember only): `{ role, policyRolePair, closure }` — the removed role, the
 *   pair it was evaluated under and its complete inherited role closure with rule effects — or
 *   `"unavailable"`;
 * - `owner` (owner-requested transfer only): the sealed owner's re-run consenter guards,
 *   `{ eligibility, guards }`;
 * - `parties`: one entry per recorded decision: `{ approver, closure, eligibility, guards }`, with
 *   the complete locked principal closure (nested groups flattened; approver first) or
 *   `"unavailable"`, tenant eligibility and named guards keyed by `governanceFoundationRequiredGuards`.
 *
 * Requester, target, beneficiary, initiation mode, required guards and consent are NOT evidence:
 * they come from the immutable request, so a caller cannot widen or narrow who is excluded, skip a
 * guard or switch modes. Evidence keys that do not apply to the request make it unavailable.
 */
export interface GovernanceFoundationSealEvidence {
	readonly now: GovernanceFoundationClockReading;
	/** Finite authority expiries relied on by this exact locked seal proof. */
	readonly expiries?: readonly number[];
	readonly policy: { readonly pair: unknown; readonly threshold: unknown } | "unavailable";
	readonly current:
		| { readonly incarnation: unknown; readonly prior: unknown }
		| "absent"
		| "unavailable";
	readonly target:
		| {
				readonly eligibility: "eligible" | "ineligible" | "unavailable";
				readonly kind: GovernanceFoundationPrincipalKind;
		  }
		| "unavailable";
	readonly revokedRole?:
		| {
				readonly role: unknown;
				readonly policyRolePair: unknown;
				readonly closure: readonly unknown[];
		  }
		| "unavailable";
	readonly owner?: { readonly eligibility: unknown; readonly guards: unknown };
	readonly parties: readonly unknown[];
}

const EVIDENCE_KEYS = [
	"now",
	"expiries",
	"policy",
	"current",
	"target",
	"revokedRole",
	"owner",
	"parties",
] as const;

/**
 * Standing of one recorded decision party. Uses the same independence, sponsor-versus-approver
 * role and named guards as seal evaluation, including a group beneficiary and a directional
 * revoke. Quorum, threshold, consent re-check and other request-level seal outcomes stay with
 * seal and apply. A consenter is the owner requester and is not a counted decision party; a
 * guessed id with no recorded decision fails closed. Missing party evidence is unavailable.
 * This is not authorization and it does not treat a digest as authority or entropy.
 */
export function governanceFoundationDecisionAdmission(
	request: GovernanceFoundationRequest,
	evidence: GovernanceFoundationSealEvidence,
	approver: unknown,
): PartyStanding {
	const actor = captureGovernanceFoundationRef(approver);
	if (!actor || request.state !== "open") return "unavailable";
	if (!request.decisions.some((record) => sameGovernanceFoundationRef(record.approver, actor)))
		return "unavailable";
	const input = take(evidence, EVIDENCE_KEYS);
	if (!input) return "unavailable";
	const current = input.current;
	if (current === "unavailable" || current === undefined) return "unavailable";
	// Nobody has standing on a missing or differently incarnated resource; refusing admission
	// prevents a qualified decider from distinguishing a stale incarnation from a missing one.
	if (current === "absent") return "unqualified";
	if (current === null || typeof current !== "object" || Array.isArray(current))
		return "unqualified";
	if (!hasOwn(current, "incarnation")) return "unqualified";
	if (hasOwn(current, "type") && own(current, "type")?.value !== request.payload.resource.type)
		return "unqualified";
	if (hasOwn(current, "id") && own(current, "id")?.value !== request.payload.resource.id)
		return "unqualified";
	const incarnation = own(current, "incarnation")?.value;
	if (
		!governanceFoundationOpaqueId(incarnation) ||
		incarnation !== request.payload.resource.incarnation
	)
		return "unqualified";
	if (input.target === "unavailable") return "unavailable";
	const target = take(input.target, ["eligibility", "kind"]);
	const targetKind = target?.kind;
	if (targetKind !== "user" && targetKind !== "group") return "unavailable";
	if ((request.payload.command === "revokeMember") !== hasOwn(input, "revokedRole"))
		return "unavailable";
	let revokedEffect: GovernanceFoundationRevokedEffect | undefined;
	if (request.payload.command === "revokeMember") {
		if (input.revokedRole === "unavailable") return "unavailable";
		const revoked = take(input.revokedRole, ["role", "policyRolePair", "closure"]);
		const revokedPair = captureGovernanceFoundationPolicyRolePair(revoked?.policyRolePair);
		if (
			!revoked ||
			revoked.role !== request.payload.prior.role ||
			!revokedPair ||
			!samePair(revokedPair, request.policyRolePair)
		)
			return "unavailable";
		revokedEffect = classifyGovernanceFoundationRevokedEffect(
			request.payload.prior.role,
			revoked.closure,
		);
		if (!revokedEffect) return "unavailable";
	}
	const beneficiary = governanceFoundationBeneficiary(request, targetKind, revokedEffect);
	if (beneficiary === undefined) return "unavailable";
	const rawParties = input.parties;
	if (!Array.isArray(rawParties) || rawParties.length > GOVERNANCE_FOUNDATION_LIMITS.maxDecisions)
		return "unavailable";
	const seen: CapturedPartyEvidence[] = [];
	let subject: CapturedPartyEvidence | undefined;
	for (let index = 0; index < rawParties.length; index += 1) {
		const party = captureParty(own(rawParties, String(index))?.value);
		if (
			!party ||
			seen.some((other) => sameGovernanceFoundationRef(other.approver, party.approver)) ||
			!request.decisions.some((record) =>
				sameGovernanceFoundationRef(record.approver, party.approver),
			)
		)
			return "unavailable";
		seen.push(party);
		if (sameGovernanceFoundationRef(party.approver, actor)) subject = party;
	}
	if (!subject) return "unavailable";
	const mode = governanceFoundationTransferInitiation(request);
	const owner =
		request.payload.command === "transferOwnership" ? request.payload.prior.owner : undefined;
	const isSponsor =
		mode === "owner_sponsor" && owner !== undefined && sameGovernanceFoundationRef(owner, actor);
	return standing(subject, request, beneficiary, isSponsor ? "sponsor" : "approver");
}

/**
 * Evaluate whether an open request may seal. Order: clock → deadline → policy pair identity →
 * captured/current threshold → incarnation → prior witness → owner consent row → target → owner
 * re-guard → revoke classification → evidence completeness → qualified rejection → quorum. Only
 * `kind: "seal"` can be applied as a seal, and only a decision returned from here is accepted by
 * `applyGovernanceFoundationSealDecision`.
 *
 * - Pair identity must equal the captured pair exactly for every command; a threshold-only change
 *   does not change identity. Current threshold below the captured one is terminal
 *   `POLICY_INCOMPATIBLE`; at or above it must be met in full.
 * - Quorum always needs `required = max(1, currentThreshold)` counted approvers.
 * - Sponsor mode additionally needs a counted current-owner sponsor passing the sponsor guards.
 * - Owner-consent mode: the consent contributes zero, the owner can never be counted, there is no
 *   sponsor fallback. A missing or stray consent row is unavailable; a sealed-field mismatch is
 *   terminal.
 */
export function evaluateGovernanceFoundationSeal(
	request: GovernanceFoundationRequest,
	evidence: GovernanceFoundationSealEvidence,
	phase: "open" | "sealed" = "open",
): GovernanceFoundationSealDecision {
	const decided = decider(request);
	const unavailable = (code: GovernanceFoundationUnavailableCode = "AUTHORITY_UNAVAILABLE") =>
		decided({ kind: "unavailable", code });
	const refuse = (code: GovernanceFoundationRefusalCode) => decided({ kind: "refuse", code });
	// Open evaluation refuses a request settled concurrently. Sealed reacquisition is the only
	// path that re-reads full evidence for an already sealed attempt, and it never mints another.
	if (phase === "sealed") {
		if (request.state !== "sealed" || !request.execution)
			return unavailable("TRANSACTION_CONFLICT");
		if (!safeInteger(request.execution.attempt, 0, GOVERNANCE_FOUNDATION_LIMITS.maxAttempt))
			return unavailable("TRANSACTION_CONFLICT");
	} else if (request.state !== "open") return unavailable("TRANSACTION_CONFLICT");
	if (request.execution?.executionKey === request.requestId) return refuse("INVALID_REQUEST");
	// Consent standing is bound entirely to the immutable request. A mismatch is terminal and
	// must not be hidden by a later clock/evidence failure.
	const mode = governanceFoundationTransferInitiation(request);
	const consent = governanceFoundationConsentStanding(request);
	if (consent === "missing_or_stray") return unavailable();
	if (consent === "mismatch") return refuse("OWNER_CONSENT_MISMATCH");
	const input = take(evidence, EVIDENCE_KEYS);
	if (!input) return unavailable();
	const now = authorityMillis(input.now);
	if (now === undefined) return unavailable("CLOCK_UNAVAILABLE");
	const observed = governanceFoundationAttemptObservation(request);
	if (observed !== undefined && now < observed) return unavailable("CLOCK_UNAVAILABLE");
	if (governanceFoundationDeadlineDecision(request.deadline, now) === "expired")
		return decided({ kind: "expired" });

	const policy = input.policy;
	if (policy === "unavailable" || policy === undefined) return unavailable();
	const pair = captureGovernanceFoundationPolicyRolePair(own(policy, "pair")?.value);
	const configured = own(policy, "threshold")?.value;
	if (!pair || !safeInteger(configured, 0, GOVERNANCE_FOUNDATION_LIMITS.maxThreshold))
		return unavailable();
	if (!samePair(pair, request.policyRolePair) || configured < request.threshold)
		return refuse("POLICY_INCOMPATIBLE");
	const threshold = configured;
	const required = Math.max(threshold, 1);

	const current = input.current;
	if (current === "unavailable" || current === undefined) return unavailable();
	// No live incarnation at all: the named incarnation can never become live again (every
	// initialization mints a new one), and answering it differently from a stale incarnation would
	// tell a caller who cannot read the resource whether it exists.
	if (current === "absent") return refuse("INCARNATION_MISMATCH");
	// A present current object that omits resource identity or prior is a malformed request:
	// terminal refusal, not a retryable unavailable. An unreadable prior value stays unavailable.
	if (current === null || typeof current !== "object" || Array.isArray(current))
		return refuse("INVALID_REQUEST");
	if (!hasOwn(current, "incarnation") || !hasOwn(current, "prior"))
		return refuse("INVALID_REQUEST");
	if (hasOwn(current, "type") && own(current, "type")?.value !== request.payload.resource.type)
		return refuse("INVALID_REQUEST");
	if (hasOwn(current, "id") && own(current, "id")?.value !== request.payload.resource.id)
		return refuse("INVALID_REQUEST");
	const incarnation = own(current, "incarnation")?.value;
	if (!governanceFoundationOpaqueId(incarnation)) return refuse("INVALID_REQUEST");
	if (incarnation !== request.payload.resource.incarnation) return refuse("INCARNATION_MISMATCH");
	const priorField = own(current, "prior");
	if (!priorField) return unavailable();
	const prior = captureGovernanceFoundationPriorWitness(priorField.value);
	// Unreadable current state is unavailable (retryable); a readable different state is terminal.
	if (!prior) return unavailable();
	if (
		canonicalGovernanceFoundationJson(prior) !==
		canonicalGovernanceFoundationJson(request.payload.prior)
	)
		return refuse("PRIOR_STATE_MISMATCH");

	if ((mode === "owner_consent") !== hasOwn(input, "owner")) return unavailable();
	if ((request.payload.command === "revokeMember") !== hasOwn(input, "revokedRole"))
		return unavailable();

	const target = take(input.target, ["eligibility", "kind"]);
	const targetEligibility = target?.eligibility;
	const targetKind = target?.kind;
	// Taking access away never needs the member to still be eligible, as on the direct path: a
	// member who left the tenant must stay revocable, or the row revives when they return.
	const revokesIneligible =
		request.payload.command === "revokeMember" && targetEligibility === "ineligible";
	if (targetEligibility === "ineligible" && !revokesIneligible) return refuse("INELIGIBLE_TARGET");
	if (
		(targetEligibility !== "eligible" && !revokesIneligible) ||
		(targetKind !== "user" && targetKind !== "group")
	)
		return unavailable();
	if (mode !== undefined && targetKind === "group") return refuse("GROUP_CANNOT_OWN");

	if (mode === "owner_consent") {
		// The sealed owner's full consenter guards, re-run now. Never refreshed.
		const owner = guardEvidence(input.owner, TRANSFER_ACTOR_GUARDS);
		if (owner.kind === "unavailable") return unavailable();
		if (owner.kind === "ineligible") return refuse("OWNER_CONSENT_MISMATCH");
		if (owner.kind === "refuse") return refuse(owner.code);
	}

	let revokedEffect: GovernanceFoundationRevokedEffect | undefined;
	if (request.payload.command === "revokeMember") {
		const revoked = take(input.revokedRole, ["role", "policyRolePair", "closure"]);
		const revokedPair = captureGovernanceFoundationPolicyRolePair(revoked?.policyRolePair);
		// Classification for another role or policy pair is not evidence about this request.
		if (
			!revoked ||
			revoked.role !== request.payload.prior.role ||
			!revokedPair ||
			!samePair(revokedPair, request.policyRolePair)
		)
			return unavailable();
		revokedEffect = classifyGovernanceFoundationRevokedEffect(
			request.payload.prior.role,
			revoked.closure,
		);
		if (!revokedEffect) return unavailable();
	}
	const beneficiary = governanceFoundationBeneficiary(request, targetKind, revokedEffect);
	if (beneficiary === undefined) return unavailable();

	const rawParties = input.parties;
	if (!Array.isArray(rawParties) || rawParties.length > GOVERNANCE_FOUNDATION_LIMITS.maxDecisions)
		return unavailable();
	const parties: CapturedPartyEvidence[] = [];
	for (let index = 0; index < rawParties.length; index += 1) {
		const party = captureParty(own(rawParties, String(index))?.value);
		// Evidence for a party without a recorded decision, or a duplicate, is never an approval.
		if (
			!party ||
			parties.some((other) => sameGovernanceFoundationRef(other.approver, party.approver)) ||
			!request.decisions.some((record) =>
				sameGovernanceFoundationRef(record.approver, party.approver),
			)
		)
			return unavailable();
		parties.push(party);
	}

	const countedApprovers: GovernanceFoundationRef[] = [];
	let anyUnavailable = false;
	let sponsorCounted = false;
	const owner =
		request.payload.command === "transferOwnership" ? request.payload.prior.owner : undefined;
	for (const record of request.decisions) {
		const party = parties.find((candidate) =>
			sameGovernanceFoundationRef(candidate.approver, record.approver),
		);
		if (!party) {
			// A rejection without evidence could be qualified: fail closed. An approval without
			// evidence simply does not count.
			if (record.decision === "reject") return unavailable();
			continue;
		}
		const isSponsor =
			mode === "owner_sponsor" &&
			owner !== undefined &&
			sameGovernanceFoundationRef(owner, record.approver);
		const partyStanding = standing(party, request, beneficiary, isSponsor ? "sponsor" : "approver");
		if (record.decision === "reject") {
			if (partyStanding === "qualified") return decided({ kind: "reject" });
			if (partyStanding === "unavailable") return unavailable();
			continue;
		}
		if (partyStanding === "unavailable") anyUnavailable = true;
		if (partyStanding !== "qualified") continue;
		countedApprovers.push(record.approver);
		if (isSponsor) sponsorCounted = true;
	}
	const counted = countedApprovers.length;
	const frozenCounted = Object.freeze(countedApprovers);
	// Sponsor mode needs a counted current-owner sponsor; consent mode never uses one.
	const sponsorSatisfied = mode !== "owner_sponsor" || sponsorCounted;
	if (counted >= required && sponsorSatisfied)
		return decided({ kind: "seal", threshold, required, counted, countedApprovers: frozenCounted });
	if (anyUnavailable) return unavailable();
	return decided({
		kind: "pending",
		threshold,
		required,
		counted,
		countedApprovers: frozenCounted,
	});
}

/**
 * Direct-owner recovery qualification for a deny-removing revoke or a change: true only when the
 * resource's current direct owner (read from the locked view) is one of the decision's COUNTED
 * approvers. An owner who is the deny target, or a member of the denied group, is a beneficiary
 * and is never counted, so it can never qualify. Transfers never qualify. This is only the
 * command-level qualification; the symbolic contribution-delta proof stays with the integration.
 */
export function governanceFoundationRecoveryQualified(
	request: GovernanceFoundationRequest,
	decision: GovernanceFoundationSealDecision,
	currentDirectOwner: unknown,
): boolean {
	const owner = captureGovernanceFoundationRef(currentDirectOwner);
	if (
		!owner ||
		decision.kind !== "seal" ||
		SEAL_DECISIONS.get(decision) !== request ||
		(request.payload.command !== "revokeMember" && request.payload.command !== "changeRole")
	)
		return false;
	return decision.countedApprovers.some((approver) => sameGovernanceFoundationRef(approver, owner));
}

/**
 * Apply an evaluated seal decision. `seal` moves `open → sealed` binding the current execution
 * key and attempt; `reject` moves to terminal `rejected`; `refuse` to terminal `refused`.
 * `pending`, `expired` and `unavailable` change nothing (expiry is settled only by the resolver).
 */
export function applyGovernanceFoundationSealDecision(
	request: GovernanceFoundationRequest,
	decision: GovernanceFoundationSealDecision,
	expectedRevision: number,
): GovernanceFoundationTransition | { readonly ok: false; readonly reason: "no_transition" } {
	const evaluatedFor = SEAL_DECISIONS.get(decision);
	// Identity, not structural equality: a copy with a swapped consent or decisions is not it.
	if (!evaluatedFor || evaluatedFor !== request) return fail("invalid");
	const blocked = precondition(request, expectedRevision);
	if (blocked) return fail(blocked);
	switch (decision.kind) {
		case "seal":
			return next(request, { state: "sealed" });
		case "reject":
			return next(request, { state: "rejected" });
		case "refuse":
			return refuseBound(request, decision.code);
		default:
			return Object.freeze({ ok: false, reason: "no_transition" });
	}
}

/** Re-read full evidence for the exact sealed attempt. Does not allocate a new attempt. */
export function reacquireGovernanceFoundationSealedAttempt(
	request: GovernanceFoundationRequest,
	evidence: GovernanceFoundationSealEvidence,
): GovernanceFoundationSealDecision {
	return evaluateGovernanceFoundationSeal(request, evidence, "sealed");
}

/**
 * Apply a reacquisition decision to a sealed request. A confirming seal keeps the execution key
 * and attempt and does not bump the revision. A refusal or rejection is terminal. Cancellation
 * that committed first fails `revision_conflict` or `not_open`.
 */
export function applyGovernanceFoundationReacquisition(
	request: GovernanceFoundationRequest,
	decision: GovernanceFoundationSealDecision,
	expectedRevision: number,
): GovernanceFoundationTransition | { readonly ok: false; readonly reason: "no_transition" } {
	const evaluatedFor = SEAL_DECISIONS.get(decision);
	if (!evaluatedFor || evaluatedFor !== request) return fail("invalid");
	if (!safeInteger(expectedRevision, 0, Number.MAX_SAFE_INTEGER)) return fail("invalid");
	if (expectedRevision !== request.revision) return fail("revision_conflict");
	if (request.state !== "sealed" || !request.execution) return fail("not_open");
	if (request.execution.executionKey === request.requestId) return fail("invalid");
	switch (decision.kind) {
		case "seal":
			return Object.freeze({ ok: true, request });
		case "reject":
			return next(request, { state: "rejected" });
		case "refuse":
			return refuseBound(request, decision.code);
		default:
			return Object.freeze({ ok: false, reason: "no_transition" });
	}
}

function refuseBound(
	request: GovernanceFoundationRequest,
	code: GovernanceFoundationRefusalCode,
): GovernanceFoundationTransition {
	if (
		(code === "OWNER_CONSENT_MISMATCH" ||
			code === "PRIOR_STATE_MISMATCH" ||
			code === "POLICY_INCOMPATIBLE" ||
			code === "INCARNATION_MISMATCH") &&
		request.ownerConsent !== null &&
		request.ownerConsent.invalidationReason === null
	) {
		const invalidated = invalidateGovernanceFoundationOwnerConsent(request, code, code);
		if (invalidated.status !== "invalidated") return fail("invalid");
		return Object.freeze({ ok: true, request: invalidated.request });
	}
	return next(request, { state: "refused", refusal: code });
}

/**
 * Terminal refusal of an open request after the symbolic proof rejects a seal.
 * The code is one of the closed Core refusals. Evidence failure stays retryable and does not call this.
 */
export function refuseGovernanceFoundationOpenRequest(
	request: GovernanceFoundationRequest,
	expectedRevision: number,
	code: "NOT_GRANTED" | "EXPLICIT_DENY",
): GovernanceFoundationTransition {
	if (code !== "NOT_GRANTED" && code !== "EXPLICIT_DENY") return fail("invalid");
	const blocked = precondition(request, expectedRevision);
	if (blocked) return fail(blocked);
	return next(request, { state: "refused", refusal: code });
}

/* ------------------------------------------------------------------------------------------ */
/* Outcome ledger                                                                               */
/* ------------------------------------------------------------------------------------------ */

/** An immutable model of the `governance_outcome` relation. */
export type GovernanceFoundationOutcomeLedger = readonly GovernanceFoundationOutcome[];

export const EMPTY_GOVERNANCE_FOUNDATION_LEDGER: GovernanceFoundationOutcomeLedger = Object.freeze(
	[],
);

const OUTCOME_COLUMN: Readonly<Record<string, keyof GovernanceFoundationOutcome>> = Object.freeze({
	tenant_id: "tenantId",
	execution_key: "executionKey",
	attempt: "attempt",
	kind: "kind",
	request_id: "requestId",
	payload_digest: "payloadDigest",
});

function column(row: GovernanceFoundationOutcome, name: string): unknown {
	const field = OUTCOME_COLUMN[name];
	if (field === undefined) throw new TypeError(`governance foundation: unknown column ${name}`);
	return row[field];
}

/** The first existing row that violates a unique constraint of the specification, if any. */
function uniqueViolation(
	ledger: GovernanceFoundationOutcomeLedger,
	row: GovernanceFoundationOutcome,
): { readonly constraint: string; readonly winner: GovernanceFoundationOutcome } | undefined {
	for (const unique of GOVERNANCE_FOUNDATION_SCHEMA.governance_outcome.unique) {
		const applies = (candidate: GovernanceFoundationOutcome) =>
			!unique.where || String(column(candidate, unique.where.column)) === unique.where.equals;
		if (!applies(row)) continue;
		const winner = ledger.find(
			(existing) =>
				applies(existing) &&
				unique.columns.every((name) => column(existing, name) === column(row, name)),
		);
		if (winner) return Object.freeze({ constraint: unique.name, winner });
	}
	return undefined;
}

export type GovernanceFoundationOutcomeInsert =
	| {
			readonly ok: true;
			readonly ledger: GovernanceFoundationOutcomeLedger;
			readonly row: GovernanceFoundationOutcome;
	  }
	/** The same `(execution_key, attempt)` row already exists: the loser re-reads the winner. */
	| {
			readonly ok: false;
			readonly reason: "attempt_taken";
			readonly winner: GovernanceFoundationOutcome;
	  }
	/** A receipt already exists for this execution key under another attempt. */
	| {
			readonly ok: false;
			readonly reason: "receipt_exists";
			readonly winner: GovernanceFoundationOutcome;
	  }
	/** Attempt n > 0 requires a durable void at attempt n - 1. */
	| { readonly ok: false; readonly reason: "prior_attempt_not_void" }
	| { readonly ok: false; readonly reason: "invalid" };

/**
 * Insert one outcome row under the specification's constraints: unique
 * `(tenant, execution_key, attempt)` regardless of kind, at most one receipt per execution key,
 * and attempt n > 0 only after a durable void at n - 1.
 */
export function insertGovernanceFoundationOutcome(
	ledger: GovernanceFoundationOutcomeLedger,
	value: {
		readonly tenantId: unknown;
		readonly executionKey: unknown;
		readonly attempt: unknown;
		readonly kind: unknown;
		readonly requestId: unknown;
		readonly payloadDigest: unknown;
	},
): GovernanceFoundationOutcomeInsert {
	const input = take(value, [
		"tenantId",
		"executionKey",
		"attempt",
		"kind",
		"requestId",
		"payloadDigest",
	]);
	if (!input) return Object.freeze({ ok: false, reason: "invalid" });
	const { tenantId, executionKey, attempt, kind, requestId, payloadDigest } = input;
	if (
		!governanceFoundationOpaqueId(tenantId) ||
		!governanceFoundationOpaqueId(executionKey) ||
		!governanceFoundationOpaqueId(requestId) ||
		typeof payloadDigest !== "string" ||
		!/^[0-9a-f]{64}$/.test(payloadDigest) ||
		!safeInteger(attempt, 0, GOVERNANCE_FOUNDATION_LIMITS.maxAttempt) ||
		(kind !== "receipt" && kind !== "void") ||
		executionKey === requestId
	)
		return Object.freeze({ ok: false, reason: "invalid" });
	const row: GovernanceFoundationOutcome = Object.freeze({
		tenantId,
		executionKey,
		attempt,
		kind: kind as GovernanceFoundationOutcomeKind,
		requestId,
		payloadDigest,
	});
	const violation = uniqueViolation(ledger, row);
	if (violation)
		return Object.freeze({
			ok: false,
			reason:
				violation.constraint === "governance_outcome_attempt" ? "attempt_taken" : "receipt_exists",
			winner: violation.winner,
		});
	if (attempt > 0) {
		const previous = ledger.find(
			(existing) =>
				existing.tenantId === tenantId &&
				existing.executionKey === executionKey &&
				existing.attempt === attempt - 1,
		);
		if (!previous || previous.kind !== "void")
			return Object.freeze({ ok: false, reason: "prior_attempt_not_void" });
	}
	return Object.freeze({ ok: true, ledger: Object.freeze([...ledger, row]), row });
}

/* ------------------------------------------------------------------------------------------ */
/* Restore admission                                                                            */
/* ------------------------------------------------------------------------------------------ */

const ADMISSIONS = new WeakSet<object>();

export interface GovernanceFoundationAdmission {
	readonly tenantId: string;
	readonly epoch: string;
}

/**
 * Admit outcome lookups for a tenant against the externally held restore epoch. `externalEpoch`
 * must come from a gate outside the (possibly restored) database; `"pending"` or anything
 * malformed is unavailable. Every outcome lookup and replay requires the returned token.
 */
export function admitGovernanceFoundationRestore(value: {
	readonly tenantId: unknown;
	readonly externalEpoch: unknown;
}):
	| { readonly ok: true; readonly admission: GovernanceFoundationAdmission }
	| { readonly ok: false; readonly code: "RESTORE_ADMISSION_PENDING" } {
	const { tenantId, externalEpoch } = take(value, ["tenantId", "externalEpoch"]) ?? {};
	if (!governanceFoundationOpaqueId(tenantId) || !governanceFoundationOpaqueId(externalEpoch))
		return Object.freeze({ ok: false, code: "RESTORE_ADMISSION_PENDING" });
	const admission = Object.freeze({ tenantId, epoch: externalEpoch });
	ADMISSIONS.add(admission);
	return Object.freeze({ ok: true, admission });
}

function admitted(
	admission: GovernanceFoundationAdmission,
	request: GovernanceFoundationRequest,
): boolean {
	return (
		ADMISSIONS.has(admission) &&
		admission.tenantId === request.tenantId &&
		admission.epoch === request.restoreEpoch
	);
}

/**
 * Look up the outcome row for a request's current attempt. Without a valid admission token for the
 * request's tenant and restore epoch this answers unavailable and reads nothing.
 */
export function lookupGovernanceFoundationOutcome(
	admission: GovernanceFoundationAdmission,
	request: GovernanceFoundationRequest,
	ledger: GovernanceFoundationOutcomeLedger,
):
	| { readonly ok: true; readonly outcome: GovernanceFoundationOutcome | undefined }
	| { readonly ok: false; readonly code: "RESTORE_ADMISSION_PENDING" } {
	if (!admitted(admission, request) || !request.execution)
		return Object.freeze({ ok: false, code: "RESTORE_ADMISSION_PENDING" });
	const { executionKey, attempt } = request.execution;
	return Object.freeze({
		ok: true,
		outcome: ledger.find(
			(row) =>
				row.tenantId === request.tenantId &&
				row.executionKey === executionKey &&
				row.attempt === attempt,
		),
	});
}

/* ------------------------------------------------------------------------------------------ */
/* Resolve and public mapping                                                                   */
/* ------------------------------------------------------------------------------------------ */

export type GovernanceFoundationCallerRelation = "requester" | "approver_of_record" | "outsider";

/** Relation of an authenticated, tenant-eligible caller to a request. */
export function governanceFoundationCallerRelation(
	request: GovernanceFoundationRequest,
	caller: unknown,
	tenantId: unknown,
): GovernanceFoundationCallerRelation {
	const ref = captureGovernanceFoundationRef(caller);
	if (!ref || tenantId !== request.tenantId) return "outsider";
	if (sameGovernanceFoundationRef(ref, request.requester)) return "requester";
	if (request.decisions.some((record) => sameGovernanceFoundationRef(record.approver, ref)))
		return "approver_of_record";
	return "outsider";
}

/**
 * Fixed public status. An outsider, or a caller whose tenant eligibility is not confirmed, gets
 * `UNKNOWN_REQUEST` exactly as for a request that does not exist. Nothing else is disclosed.
 */
export function governanceFoundationPublicStatus(
	request: GovernanceFoundationRequest | undefined,
	relation: GovernanceFoundationCallerRelation,
	callerEligibility: "eligible" | "ineligible" | "unavailable",
): GovernanceFoundationPublicStatus {
	if (callerEligibility === "unavailable") return "UNAVAILABLE";
	if (!request || relation === "outsider" || callerEligibility !== "eligible")
		return "UNKNOWN_REQUEST";
	switch (request.state) {
		case "open":
			return "PENDING";
		case "sealed":
			return "APPROVED";
		case "applied":
			return "APPLIED";
		case "void":
			return "VOID";
		case "rejected":
			return "REJECTED";
		case "cancelled":
		case "refused":
			return "REFUSED";
	}
}

export interface GovernanceFoundationResolution {
	readonly status: GovernanceFoundationPublicStatus;
	readonly request: GovernanceFoundationRequest | undefined;
	readonly ledger: GovernanceFoundationOutcomeLedger;
}

/**
 * Resolve a request's outcome. Order: restore admission (before anything is read) → caller
 * relation and eligibility → request epoch → outcome lookup → void-if-absent after the deadline.
 * It never executes the command and needs no current resource permission. A receipt answers
 * `APPLIED`; a void answers `VOID`; before the deadline with no outcome it answers the request's
 * status and writes nothing. If its void loses the race to a receipt, it reports the receipt.
 */
export function resolveGovernanceFoundationRequest(input: {
	readonly externalEpoch: unknown;
	readonly request: GovernanceFoundationRequest | undefined;
	readonly ledger: GovernanceFoundationOutcomeLedger;
	readonly caller: unknown;
	readonly callerTenantId: unknown;
	readonly callerEligibility: "eligible" | "ineligible" | "unavailable";
	readonly now: GovernanceFoundationClockReading;
}): GovernanceFoundationResolution {
	const { request, ledger } = input;
	const answer = (
		status: GovernanceFoundationPublicStatus,
		nextRequest = request,
		nextLedger = ledger,
	): GovernanceFoundationResolution =>
		Object.freeze({ status, request: nextRequest, ledger: nextLedger });
	const gate = admitGovernanceFoundationRestore({
		tenantId: input.callerTenantId,
		externalEpoch: input.externalEpoch,
	});
	if (!gate.ok) return answer("UNAVAILABLE");
	if (input.callerEligibility === "unavailable") return answer("UNAVAILABLE");
	const relation = request
		? governanceFoundationCallerRelation(request, input.caller, input.callerTenantId)
		: "outsider";
	if (!request || relation === "outsider" || input.callerEligibility !== "eligible")
		return answer("UNKNOWN_REQUEST");
	const lookup = lookupGovernanceFoundationOutcome(gate.admission, request, ledger);
	if (!lookup.ok) return answer("UNAVAILABLE");
	const settle = (
		outcome: GovernanceFoundationOutcome,
		nextLedger: GovernanceFoundationOutcomeLedger,
	) => {
		if (outcome.requestId !== request.requestId || outcome.payloadDigest !== request.payloadDigest)
			return answer("UNAVAILABLE");
		const state = outcome.kind === "receipt" ? "applied" : "void";
		const settled =
			request.state === state
				? request
				: Object.freeze({ ...request, state, revision: request.revision + 1 } as const);
		return answer(outcome.kind === "receipt" ? "APPLIED" : "VOID", settled, nextLedger);
	};
	if (lookup.outcome) return settle(lookup.outcome, ledger);
	const now = authorityMillis(input.now);
	if (now === undefined) return answer("UNAVAILABLE");
	const observed = governanceFoundationAttemptObservation(request);
	if (observed !== undefined && now < observed) return answer("UNAVAILABLE");
	if (governanceFoundationDeadlineDecision(request.deadline, now) === "before_deadline")
		return answer(governanceFoundationPublicStatus(request, relation, input.callerEligibility));
	// Terminal states that never sealed have no effect to void and answer their own status.
	if (request.state !== "open" && request.state !== "sealed")
		return answer(governanceFoundationPublicStatus(request, relation, input.callerEligibility));
	const execution = request.execution;
	if (!execution || execution.executionKey === request.requestId) return answer("UNAVAILABLE");
	const inserted = insertGovernanceFoundationOutcome(ledger, {
		tenantId: request.tenantId,
		executionKey: execution.executionKey,
		attempt: execution.attempt,
		kind: "void",
		requestId: request.requestId,
		payloadDigest: request.payloadDigest,
	});
	if (inserted.ok) return settle(inserted.row, inserted.ledger);
	if (inserted.reason === "attempt_taken" || inserted.reason === "receipt_exists")
		return settle(inserted.winner, ledger);
	return answer("UNAVAILABLE");
}

/**
 * Record the effect's receipt for a sealed request's current attempt, only strictly before the
 * deadline. This models the outcome half of the atomic effect; it applies no Sharing mutation.
 */
export function recordGovernanceFoundationReceipt(input: {
	readonly admission: GovernanceFoundationAdmission;
	readonly request: GovernanceFoundationRequest;
	readonly ledger: GovernanceFoundationOutcomeLedger;
	readonly now: GovernanceFoundationClockReading;
}):
	| {
			readonly ok: true;
			readonly request: GovernanceFoundationRequest;
			readonly ledger: GovernanceFoundationOutcomeLedger;
	  }
	| {
			readonly ok: false;
			readonly reason:
				| "restore_admission_pending"
				| "not_sealed"
				| "owner_consent_invalid"
				| "clock_unavailable"
				| "expired"
				| "lost_to_existing_outcome"
				| "prior_attempt_not_void"
				| "invalid";
	  } {
	const { admission, request, ledger, now } = input;
	const lookup = lookupGovernanceFoundationOutcome(admission, request, ledger);
	if (!lookup.ok) return Object.freeze({ ok: false, reason: "restore_admission_pending" });
	if (request.state !== "sealed" || !request.execution)
		return Object.freeze({ ok: false, reason: "not_sealed" });
	// A sealed request rehydrated with an invalidated, mismatched, missing or stray consent never
	// progresses to a receipt; the integration must invalidate it terminally instead.
	const consent = governanceFoundationConsentStanding(request);
	if (consent !== "valid" && consent !== "not_applicable")
		return Object.freeze({ ok: false, reason: "owner_consent_invalid" });
	const instant = authorityMillis(now);
	if (instant === undefined) return Object.freeze({ ok: false, reason: "clock_unavailable" });
	if (request.execution.executionKey === request.requestId)
		return Object.freeze({ ok: false, reason: "invalid" });
	// An outcome already stored for this attempt wins, including over a regressing clock or a
	// later deadline. A new receipt may not move the attempt clock backwards.
	if (lookup.outcome !== undefined)
		return Object.freeze({ ok: false, reason: "lost_to_existing_outcome" });
	const observed = governanceFoundationAttemptObservation(request);
	if (observed !== undefined && instant < observed)
		return Object.freeze({ ok: false, reason: "clock_unavailable" });
	if (governanceFoundationDeadlineDecision(request.deadline, instant) === "expired")
		return Object.freeze({ ok: false, reason: "expired" });
	const inserted = insertGovernanceFoundationOutcome(ledger, {
		tenantId: request.tenantId,
		executionKey: request.execution.executionKey,
		attempt: request.execution.attempt,
		kind: "receipt",
		requestId: request.requestId,
		payloadDigest: request.payloadDigest,
	});
	if (!inserted.ok)
		return Object.freeze({
			ok: false,
			reason:
				inserted.reason === "attempt_taken" || inserted.reason === "receipt_exists"
					? "lost_to_existing_outcome"
					: inserted.reason,
		});
	return Object.freeze({
		ok: true,
		request: Object.freeze({ ...request, state: "applied", revision: request.revision + 1 }),
		ledger: inserted.ledger,
	});
}
