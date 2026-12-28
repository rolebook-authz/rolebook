import { types } from "node:util";
import {
	createDecisionEvent,
	createAuthorizer,
	definePolicy,
	trustedResource,
	type DecisionEvent,
	type ResourceRef,
	type RoleAssignment,
	type RolebookPolicy,
	type Subject,
	type TrustedResource,
} from "@rolebook/core";
import { parseRecipientSubject } from "./commands.js";
/**
 * Public delegated check helper: captures immutable snapshots of policy, resource and
 * tuple once upfront, discovers the grant chain unlocked, acquires earlier-rank identity and
 * eligibility fences BEFORE locking the chain root-to-leaf inside the caller's authority
 * transaction, revalidates fenced identities and every named anchor's tenant provenance and live
 * incarnation, runs the static `sessionFactFree` fact-class gate, loads and verifies only the
 * gate-approved durable context loaders and per-party Core bindings, and combines every delegate's
 * deny-only Core decision with the represented subject's Core decision.
 */
import { isDecisionSession, rollbackDecisionSession } from "./decision-store.js";
import {
	combinePartyDecisions,
	type DelegatedDecision,
	type DelegationTuple,
} from "./delegated-authority-types.js";
import { captureUntrusted } from "./delegated-capture.js";
import { expiryFailure, type DelegatedExpiryEvidence } from "./delegated-expiry.js";
import {
	getInternalDelegationResolver,
	isRetryableTransactionError,
	validTupleShape,
	type DelegationAnchorResolver,
	type DelegationEligibility,
	type DelegationGrantService,
	type DelegationGrantSession,
} from "./delegated-grant-service.js";
import {
	concreteField,
	concretePermission,
	DELEGATION_TUPLE_CAPTURE_NODES,
} from "./delegated-grants.js";
import type { DelegationFactClass } from "./delegation-fact-registry.js";
import type { AdmittedRestoreEpochGate } from "./restore-epoch.js";

export { DELEGATION_DURABLE_CONTEXT_CAPTURE_NODES } from "./delegation-fact-registry.js";
/** Explicit bounded capture limit for a trusted resource snapshot, matching Core's runtime bound. */
const DELEGATION_RESOURCE_CAPTURE_NODES = 1_024;

/** Fact requirements reported by the static fact-class gate for a locked chain. */
export interface DelegatedCheckFacts {
	readonly classes: readonly DelegationFactClass[];
	readonly loaders: readonly string[];
	readonly registryDigest: string;
}

/** Authoritative Core binding loaded for one chain party (delegate or represented subject). */
export interface DelegatedCheckPartyBinding {
	readonly subject: Subject;
	readonly principals?: readonly ResourceRef[];
	readonly assignments: readonly RoleAssignment[];
}

export interface DelegatedCheckInput {
	readonly expiry?: DelegatedExpiryEvidence;
	readonly decisionAudit?: {
		readonly mode: "strict";
		readonly session: import("./decision-store.js").DecisionEventSession;
	};
	readonly service: DelegationGrantService;
	readonly session: DelegationGrantSession;
	readonly tenantId: string;
	/** Authenticated caller from trusted authentication, never from the request body. */
	readonly trustedActor: ResourceRef;
	/** Caller-supplied dispatch selector (`mode: "delegated"`). Malformed or direct refuses. */
	readonly dispatch: unknown;
	/** Exact tenant policy evaluated inside this transaction. */
	readonly policy: RolebookPolicy;
	/** Concrete permission, resource, incarnation, ancestry and optional field being checked. */
	readonly tuple: DelegationTuple;
	/** Trusted Core resource snapshot matching `tuple.resource` and `tuple.ancestry`. */
	readonly resource: TrustedResource;
	/**
	 * Live tenant eligibility fence for every chain party (`[representedSubject, ...delegates]`).
	 * Runs AFTER unlocked chain discovery and BEFORE `lockChain()` acquires row locks.
	 * Literal `true` permits; `false` refuses; anything else or throwing is `UNAVAILABLE`.
	 */
	readonly eligible: DelegationEligibility;
	/**
	 * Trusted, transaction-bound lookup verifying tenant provenance and live incarnation for EVERY
	 * anchor named on the grant chain as well as `tuple.resource` and every `tuple.ancestry` entry.
	 */
	readonly resolveAnchor: DelegationAnchorResolver;
	/**
	 * Loads the authoritative Core binding for one party (each delegate root-to-leaf, then the
	 * represented subject), given the exact fact classes approved by the static fact-class gate.
	 */
	readonly loadPartyBinding: (
		party: ResourceRef,
		facts: DelegatedCheckFacts,
	) => Promise<DelegatedCheckPartyBinding | undefined>;
	/**
	 * Loads transactional durable-context facts for the exact loaders reported by the static
	 * fact-class gate (`facts.loaders`), under their commit fences. Required whenever
	 * `facts.loaders` is non-empty; omitted context when no loaders are needed prevents session
	 * or request-derived context from reaching Core. Every required loader's registered prefix
	 * must be present in the returned object.
	 */
	readonly loadDurableContext?: (
		loaders: readonly string[],
	) => Promise<Readonly<Record<string, unknown>>>;
}

const refused = (): DelegatedDecision =>
	Object.freeze({ allowed: false as const, code: "REFUSED" as const });
const unavailable = (): DelegatedDecision =>
	Object.freeze({ allowed: false as const, code: "UNAVAILABLE" as const });

const sameParty = (left: ResourceRef, right: ResourceRef) =>
	left.type === right.type && left.id === right.id;

/** A trusted resource captured once and frozen, or `undefined`. */
export function captureFrozenResource(raw: unknown): TrustedResource | undefined {
	const captured = captureUntrusted(raw, { maxNodes: DELEGATION_RESOURCE_CAPTURE_NODES });
	if (
		captured === undefined ||
		captured === null ||
		typeof captured !== "object" ||
		Array.isArray(captured)
	)
		return undefined;
	const keys = Object.keys(captured);
	if (
		keys.length !== 3 ||
		!Object.hasOwn(captured, "ref") ||
		!Object.hasOwn(captured, "ancestors") ||
		!Object.hasOwn(captured, "attributes")
	)
		return undefined;
	const candidate = captured as unknown as {
		readonly ref: ResourceRef;
		readonly ancestors: readonly ResourceRef[];
		readonly attributes: Readonly<Record<string, unknown>>;
	};
	try {
		return trustedResource(candidate.ref, candidate.ancestors, candidate.attributes);
	} catch {
		return undefined;
	}
}

function resourceMatchesTuple(resource: TrustedResource, tuple: DelegationTuple): boolean {
	if (
		resource.ref.type !== tuple.resource.type ||
		resource.ref.id !== tuple.resource.id ||
		resource.ancestors.length !== tuple.ancestry.length
	)
		return false;
	for (let index = 0; index < tuple.ancestry.length; index += 1) {
		const ancestor = resource.ancestors[index];
		const expected = tuple.ancestry[index];
		if (!ancestor || !expected || ancestor.type !== expected.type || ancestor.id !== expected.id)
			return false;
	}
	return true;
}

/** Explicit bounded capture limit for a party binding snapshot returned by `loadPartyBinding`. */
const DELEGATION_PARTY_BINDING_CAPTURE_NODES = 4_096;

/**
 * Captures a party binding once using own non-accessor data properties, rejecting getters/proxies
 * and returning an immutable snapshot whose `subject` is verified to match `party` so Core
 * evaluates the exact identity validated here.
 */
export function capturePartyBinding(
	raw: unknown,
	party: ResourceRef,
): DelegatedCheckPartyBinding | undefined {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw) || types.isProxy(raw))
		return undefined;
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null) return undefined;
	const ownData = (
		key: string,
	): { readonly present: boolean; readonly value: unknown } | undefined => {
		const desc = Object.getOwnPropertyDescriptor(raw, key);
		if (!desc) return { present: false, value: undefined };
		if ("get" in desc || "set" in desc || !("value" in desc)) return undefined;
		return { present: true, value: desc.value };
	};
	const subjectProp = ownData("subject");
	const assignmentsProp = ownData("assignments");
	const principalsProp = ownData("principals");
	if (!subjectProp?.present || !assignmentsProp?.present || !principalsProp) return undefined;
	const capturedSubject = captureUntrusted(subjectProp.value, {
		maxNodes: DELEGATION_PARTY_BINDING_CAPTURE_NODES,
	});
	if (
		capturedSubject === undefined ||
		capturedSubject === null ||
		typeof capturedSubject !== "object" ||
		Array.isArray(capturedSubject)
	)
		return undefined;
	const subject = capturedSubject as Partial<Subject>;
	if (subject.type !== party.type || subject.id !== party.id) return undefined;
	const capturedAssignments = captureUntrusted(assignmentsProp.value, {
		maxNodes: DELEGATION_PARTY_BINDING_CAPTURE_NODES,
	});
	if (!Array.isArray(capturedAssignments)) return undefined;
	let principals: readonly ResourceRef[] | undefined;
	if (principalsProp.present && principalsProp.value !== undefined) {
		const capturedPrincipals = captureUntrusted(principalsProp.value, {
			maxNodes: DELEGATION_PARTY_BINDING_CAPTURE_NODES,
		});
		if (!Array.isArray(capturedPrincipals)) return undefined;
		principals = capturedPrincipals as readonly ResourceRef[];
	}
	return Object.freeze({
		subject: capturedSubject as unknown as Subject,
		...(principals !== undefined ? { principals } : {}),
		assignments: capturedAssignments as unknown as readonly RoleAssignment[],
	});
}

/**
 * Evaluates a delegated `check` request fail-closed inside the caller's authority transaction.
 *
 * Returns only the closed public codes `ALLOWED` (with its non-authoritative `witness`),
 * `REFUSED`, or `UNAVAILABLE`. Retryable database serialization/busy errors propagate so an
 * outer `withSerializableRetry` / `withImmediateRetry` wrapper can retry the transaction.
 */
export async function checkDelegated(input: DelegatedCheckInput): Promise<DelegatedDecision> {
	return evaluateDelegated(input);
}

/**
 * The restore epoch lease does not cover a gated check: it closed, or it names another tenant.
 * Thrown to roll the transaction back, so no decision event is recorded; the strict check answers
 * `UNAVAILABLE` without reporting it.
 */
export class RestoreEpochClosed extends Error {
	constructor() {
		super("Restore epoch lease does not cover this check");
		this.name = "RestoreEpochClosed";
	}
}

/** Internal capture callback for adapter-owned, post-commit telemetry. */
export async function evaluateDelegated(
	input: DelegatedCheckInput,
	capture?: (event: DecisionEvent) => void,
	checkpoint?: () => void,
	epochGate?: AdmittedRestoreEpochGate,
): Promise<DelegatedDecision> {
	if (input === null || typeof input !== "object") return refused();

	// Read every input property synchronously ONCE before any `await`, and snapshot/freeze
	// tuple, resource, and policy immediately so mutations during pending callbacks cannot alter
	// `sessionFactFree()`, `resourceMatchesTuple()`, or Core evaluation.
	let expiry: DelegatedExpiryEvidence | undefined;
	let audit: DelegatedCheckInput["decisionAudit"];
	let service: DelegationGrantService;
	let session: DelegationGrantSession;
	let tenantId: string;
	let trustedActor: ResourceRef;
	let dispatch: unknown;
	let rawPolicy: unknown;
	let rawTuple: unknown;
	let rawResource: unknown;
	let eligible: DelegationEligibility;
	let resolveAnchor: DelegationAnchorResolver;
	let loadPartyBinding: DelegatedCheckInput["loadPartyBinding"];
	let loadDurableContext: DelegatedCheckInput["loadDurableContext"];
	try {
		const configured = capture ? undefined : input.decisionAudit;
		if (configured !== undefined) {
			if (configured?.mode !== "strict") return unavailable();
			audit = { mode: "strict", session: configured.session };
		}
		expiry = input.expiry;
		service = input.service;
		session = input.session;
		tenantId = input.tenantId;
		const actor = input.trustedActor;
		if (audit || capture) {
			const captured = parseRecipientSubject(actor);
			if (audit && !captured) return unavailable();
			trustedActor = captured ?? actor;
			if (!captured) capture = undefined;
		} else trustedActor = actor;
		dispatch = input.dispatch;
		rawPolicy = input.policy;
		rawTuple = input.tuple;
		rawResource = input.resource;
		eligible = input.eligible;
		resolveAnchor = input.resolveAnchor;
		loadPartyBinding = input.loadPartyBinding;
		loadDurableContext = input.loadDurableContext;
	} catch {
		return unavailable();
	}

	// A genuine lease says nothing about another tenant's epoch. Refuse it before reading any grant.
	if (epochGate && epochGate.lease.authority.tenant !== tenantId) throw new RestoreEpochClosed();
	if (audit !== undefined && !isDecisionSession(session, audit.session)) return unavailable();
	const resolver = getInternalDelegationResolver(service);
	if (!resolver) return unavailable();

	const capturedTuple = captureUntrusted(rawTuple, {
		maxNodes: DELEGATION_TUPLE_CAPTURE_NODES,
	}) as DelegationTuple | undefined;

	const capturedResource = captureFrozenResource(rawResource);

	let canonicalPolicy: RolebookPolicy | undefined;
	let authorizer: ReturnType<typeof createAuthorizer> | undefined;
	try {
		canonicalPolicy = definePolicy(rawPolicy as Parameters<typeof definePolicy>[0]);
		authorizer = createAuthorizer(canonicalPolicy);
	} catch {
		canonicalPolicy = undefined;
		authorizer = undefined;
	}

	let evaluatedAt: number | undefined;
	let represented: ResourceRef | undefined;
	let chain: import("@rolebook/core").DecisionEvent["delegationChain"];
	const evaluate = async (): Promise<DelegatedDecision> => {
		// Stage 1: unlocked leaf discovery (refuses malformed/direct/unknown/wrong-actor/wrong-audience).
		let discovered: Awaited<ReturnType<typeof resolver.discoverChain>>;
		try {
			discovered = await resolver.discoverChain({
				session,
				tenantId,
				trustedActor,
				dispatch,
				profile: "check",
			});
		} catch (error) {
			if (isRetryableTransactionError(error)) throw error;
			return unavailable();
		}
		checkpoint?.();
		if (!discovered.ok) return refused();
		represented = discovered.selection.representedSubject;
		if (capturedTuple === undefined || !validTupleShape(capturedTuple)) return refused();
		if (
			capturedResource === undefined ||
			canonicalPolicy === undefined ||
			authorizer === undefined ||
			typeof eligible !== "function" ||
			typeof resolveAnchor !== "function" ||
			typeof loadPartyBinding !== "function"
		)
			return unavailable();

		if (!resourceMatchesTuple(capturedResource, capturedTuple)) return unavailable();

		// Stage 2: acquire earlier-rank identity and eligibility fences BEFORE locking grant rows.
		const fencedSubject = discovered.selection.representedSubject;
		const fencedDelegates = discovered.selection.delegates;
		const fencedParties = Object.freeze([fencedSubject, ...fencedDelegates]);
		let partiesEligible: unknown;
		try {
			partiesEligible = await eligible(fencedParties);
		} catch (error) {
			if (isRetryableTransactionError(error)) throw error;
			return unavailable();
		}
		checkpoint?.();
		if (partiesEligible === false) return refused();
		if (partiesEligible !== true) return unavailable();

		// Stage 3: lock chain root-to-leaf FOR SHARE, revalidate fenced identities, verify every
		// anchor and tuple/ancestor incarnation, validate bounds, and run the static fact-class gate
		// against the exact snapshotted canonicalPolicy.
		let locked: Awaited<ReturnType<typeof resolver.lockChain>>;
		try {
			locked = await resolver.lockChain({
				session,
				selection: discovered.selection,
				tuples: [capturedTuple],
				policy: canonicalPolicy,
				resolveAnchor,
			});
		} catch (error) {
			if (isRetryableTransactionError(error)) throw error;
			return unavailable();
		}
		checkpoint?.();
		evaluatedAt = locked.startedAt;
		if (!locked.ok) return locked.code === "REFUSED" ? refused() : unavailable();

		chain = locked.witness.chain.map(({ id, incarnation, revision }) => ({
			grantId: id,
			incarnation,
			revision,
		}));
		// Defense-in-depth revalidation that the locked chain parties match the fenced identities.
		if (
			!sameParty(locked.representedSubject, fencedSubject) ||
			locked.delegates.length !== fencedDelegates.length ||
			locked.delegates.some((delegate, index) => {
				const expected = fencedDelegates[index];
				return expected === undefined || !sameParty(delegate, expected);
			})
		)
			return unavailable();

		// Stage 4: load and verify completeness + bounds of gate-approved durable context.
		let durableContext: Readonly<Record<string, unknown>> | undefined;
		try {
			durableContext = await locked.loadContext(loadDurableContext);
		} catch (error) {
			if (isRetryableTransactionError(error)) throw error;
			return unavailable();
		}

		checkpoint?.();
		const checkRequest = Object.freeze({
			permission: capturedTuple.permission,
			resource: capturedResource,
			...(capturedTuple.field !== undefined ? { field: capturedTuple.field } : {}),
		});

		const evaluateParty = async (party: ResourceRef): Promise<string | undefined> => {
			checkpoint?.();
			let binding: DelegatedCheckPartyBinding | undefined;
			try {
				const rawBinding = await loadPartyBinding(party, locked.facts);
				binding = capturePartyBinding(rawBinding, party);
			} catch (error) {
				if (isRetryableTransactionError(error)) throw error;
				return undefined;
			}
			if (!binding) return undefined;
			try {
				return authorizer
					.bind({
						subject: binding.subject,
						...(binding.principals !== undefined ? { principals: binding.principals } : {}),
						assignments: binding.assignments,
						...(durableContext !== undefined ? { context: durableContext } : {}),
					})
					.check(checkRequest).code;
			} catch {
				return undefined;
			}
		};

		const delegateCodes: (string | undefined)[] = [];
		for (const delegate of locked.delegates) {
			delegateCodes.push(await evaluateParty(delegate));
		}
		const subjectCode = await evaluateParty(locked.representedSubject);

		const expired = expiryFailure(expiry, locked.startedAt);
		if (expired) return expired === "REFUSED" ? refused() : unavailable();
		const combined = combinePartyDecisions(delegateCodes, subjectCode, locked.delegates.length);
		if (combined === "ALLOWED") {
			return Object.freeze({
				allowed: true as const,
				code: "ALLOWED" as const,
				witness: locked.witness,
			});
		}
		return combined === "REFUSED" ? refused() : unavailable();
	};
	const decision = await evaluate();
	checkpoint?.();
	// Before the append and outside its `try`, so the refusal is never mistaken for an audit
	// failure. The instant read here also dates an event whose evaluation stopped before locking.
	let gateAt: number | undefined;
	if (epochGate) {
		gateAt = await session.sealInstant();
		if (
			!(await epochGate.admitted()) ||
			!epochGate.validAt(evaluatedAt ?? gateAt) ||
			!epochGate.validAt(gateAt)
		)
			throw new RestoreEpochClosed();
	}
	if (audit || capture) {
		try {
			const resource = capturedResource?.ref ?? parseRecipientSubject(capturedTuple?.resource);
			const event = createDecisionEvent({
				tenantId,
				actor: trustedActor,
				surface: "sharing.checkDelegated",
				guarantee: audit ? "strict" : "best-effort",
				evaluatedAt: evaluatedAt ?? gateAt ?? (await session.sealInstant()),
				code: decision.code,
				outcome: decision.allowed
					? "allowed"
					: decision.code === "REFUSED"
						? "denied"
						: "unavailable",
				operation: concretePermission(capturedTuple?.permission) ? capturedTuple.permission : "",
				...(resource && { resource }),
				...(concreteField(capturedTuple?.field) && { field: capturedTuple.field }),
				...(represented && { subject: represented }),
				...(chain && { delegationChain: chain }),
				...(canonicalPolicy?.version && { policyVersion: canonicalPolicy.version }),
			});
			checkpoint?.();
			if (audit) await audit.session.append(event);
			else capture?.(event);
		} catch (error) {
			if (!audit) return decision;
			if (isRetryableTransactionError(error)) throw error;
			rollbackDecisionSession(session, error);
			return unavailable();
		}
	}
	return decision;
}
