/**
 * ROLEBOOK-76 prototype resolver: `resolveDelegation(world, request)`.
 *
 * Deterministic and pure. Every Core decision comes from the real Core
 * (`createAuthorizer(policy).check`); this file holds no copy of Core's rules. The precedence is
 * fixed (decision record, section 5): request-level unavailability, grant selection and every check
 * the leaf alone answers, the clock, the chain walk and structure, delegation denial, the fact gate,
 * then Core. Test-only research code.
 */
import { createHash } from "node:crypto";
import {
	canonicalValueJson,
	createAuthorizer,
	type DecisionCode,
	trustedResource,
} from "@rolebook/core";
import {
	createDelegationFactRegistry,
	sessionFactFree,
} from "../../../sharing/src/delegation-fact-registry.js";
import {
	type Anchor,
	type DelegatedDispatch,
	type DelegationRequest,
	type DeniedReason,
	type Grant,
	MAX_CHAIN_LENGTH,
	type Party,
	type Ref,
	type Resolution,
	type UnavailableReason,
	type World,
	type WorldResource,
	type WorldSubject,
	refKey,
	sameRef,
} from "./model.js";

/**
 * The prototype's trusted fact-class registry, built by the foundation's own constructor. Subject
 * identity and `resource` paths are built in. The prototype loads no other subject or resource
 * attributes, so it registers no admissible prefix; session and request-derived prefixes are never
 * admissible, and an unregistered path is unavailable.
 */
export const FACT_REGISTRY = createDelegationFactRegistry({
	version: "prototype-v1",
	entries: [
		{ prefix: "subject.session", class: "session" },
		{ prefix: "context.request", class: "requestDerived" },
	],
});

const DECISION_CODES: ReadonlySet<string> = new Set<DecisionCode>([
	"ALLOWED",
	"NOT_GRANTED",
	"EXPLICIT_DENY",
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
]);

/** Evaluates one party's binding. Injectable only so the fail-closed matrix can force codes. */
export type CoreEvaluator = (
	world: World,
	subject: WorldSubject,
	permission: string,
	resource: WorldResource,
) => string;

export const realCore: CoreEvaluator = (world, subject, permission, resource) =>
	createAuthorizer(world.policy).check({
		subject: { type: subject.type, id: subject.id },
		assignments: subject.assignments,
		...(subject.principals === undefined ? {} : { principals: subject.principals }),
		permission,
		resource: trustedResource(
			{ type: resource.type, id: resource.id },
			resource.ancestors.map((ancestor) => ({ type: ancestor.type, id: ancestor.id })),
		),
	}).code;

/**
 * A delegate (the actor or an intermediate) can only refuse: `ALLOWED` and `NOT_GRANTED` both
 * continue, `EXPLICIT_DENY` refuses, and every other value means its binding is unavailable.
 */
export function delegateOutcome(code: string): "continue" | "refuse" | "unavailable" {
	if (code === "ALLOWED" || code === "NOT_GRANTED") return "continue";
	if (code === "EXPLICIT_DENY") return "refuse";
	return "unavailable";
}

/** The represented subject supplies the only positive allow. */
export function subjectOutcome(code: string): "allow" | "refuse" | "unavailable" {
	if (code === "ALLOWED") return "allow";
	if (code === "NOT_GRANTED" || code === "EXPLICIT_DENY") return "refuse";
	return "unavailable";
}

function findSubject(world: World, ref: Ref): WorldSubject | undefined {
	return world.subjects.find((subject) => sameRef(subject, ref));
}

function findResource(world: World, ref: Ref): WorldResource | undefined {
	return world.resources.find((resource) => sameRef(resource, ref));
}

/** The store lookup is tenant-scoped: a grant in another tenant is simply not found. */
function findGrant(world: World, tenant: string, id: string): Grant | undefined {
	return world.grants.find((grant) => grant.tenant === tenant && grant.id === id);
}

type Chain =
	| { readonly ok: true; readonly chain: readonly Grant[] }
	| { readonly ok: false; readonly reason: UnavailableReason | "chain_too_long" };

/**
 * Walks leaf to root through the tenant's store, reading at most one grant past the chain limit;
 * returns the chain root first.
 */
function loadChain(world: World, tenant: string, leaf: Grant): Chain {
	const chain: Grant[] = [leaf];
	const seen = new Set([leaf.id]);
	let current = leaf;
	while (current.parentId !== null) {
		const parent = findGrant(world, tenant, current.parentId);
		if (parent === undefined) return { ok: false, reason: "dangling_parent" };
		if (seen.has(parent.id)) return { ok: false, reason: "cycle" };
		if (chain.length === MAX_CHAIN_LENGTH) return { ok: false, reason: "chain_too_long" };
		seen.add(parent.id);
		chain.push(parent);
		current = parent;
	}
	return { ok: true, chain: chain.reverse() };
}

function wellFormed(grant: Grant, parent: Grant | undefined): boolean {
	if (grant.permissions.length === 0 || grant.modes.length === 0 || grant.anchors.length === 0)
		return false;
	if (grant.permissions.some((permission) => permission.includes("*"))) return false;
	if (!(grant.notBefore < grant.expiresAt)) return false;
	if (sameRef(grant.delegate, grant.issuer) || sameRef(grant.delegate, grant.rootSubject))
		return false;
	if (parent === undefined)
		return (
			(grant.maxOnwardHops === 0 || grant.maxOnwardHops === 1) &&
			sameRef(grant.issuer, grant.rootSubject)
		);
	return (
		grant.maxOnwardHops === null &&
		sameRef(grant.issuer, parent.delegate) &&
		sameRef(grant.rootSubject, parent.rootSubject)
	);
}

/** Every party and anchor of a grant must exist and live in the request's tenant. */
function grantReferences(
	world: World,
	tenant: string,
	grant: Grant,
): UnavailableReason | undefined {
	const refs: Ref[] = [grant.rootSubject, grant.issuer, grant.delegate];
	for (const ref of refs) {
		const subject = findSubject(world, ref);
		if (subject === undefined) return "unknown_reference";
		if (subject.tenant !== tenant) return "cross_tenant";
	}
	for (const anchor of grant.anchors) {
		const resource = findResource(world, anchor.resource);
		if (resource === undefined) return "unknown_reference";
		if (resource.tenant !== tenant) return "cross_tenant";
	}
	return undefined;
}

export function anchorCovers(anchor: Anchor, resource: WorldResource): boolean {
	if (sameRef(anchor.resource, resource)) return true;
	return (
		anchor.appliesTo === "descendants" &&
		resource.ancestors.some((ancestor) => sameRef(ancestor, anchor.resource))
	);
}

/** Is `inner` contained in `outer` for every resource? Checked against the stored hierarchy. */
function anchorWithin(world: World, inner: Anchor, outer: Anchor): boolean {
	if (sameRef(inner.resource, outer.resource))
		return outer.appliesTo === "descendants" || inner.appliesTo === "self";
	const resource = findResource(world, inner.resource);
	return (
		outer.appliesTo === "descendants" &&
		resource !== undefined &&
		resource.ancestors.some((ancestor) => sameRef(ancestor, outer.resource))
	);
}

/** Attenuation: a child never exceeds its parent in any bound. */
export function boundsWithin(world: World, child: Grant, parent: Grant): boolean {
	return (
		child.audience === parent.audience &&
		child.permissions.every((permission) => parent.permissions.includes(permission)) &&
		child.modes.every((mode) => parent.modes.includes(mode)) &&
		child.anchors.every((inner) =>
			parent.anchors.some((outer) => anchorWithin(world, inner, outer)),
		) &&
		child.notBefore >= parent.notBefore &&
		child.expiresAt <= parent.expiresAt
	);
}

function deniedReason(
	world: World,
	request: DelegationRequest,
	chain: readonly Grant[],
	resource: WorldResource,
	clock: number,
): DeniedReason | undefined {
	const root = chain[0] as Grant;
	const leaf = chain[chain.length - 1] as Grant;
	if (chain.length - 1 > (root.maxOnwardHops ?? 0)) return "chain_too_long";
	if (leaf.revoked) return "revoked";
	if (chain.some((grant) => grant.revoked)) return "parent_revoked";
	if (chain.some((grant) => clock >= grant.expiresAt)) return "expired";
	if (chain.some((grant) => clock < grant.notBefore)) return "not_yet_valid";
	for (let index = 1; index < chain.length; index += 1)
		if (!boundsWithin(world, chain[index] as Grant, chain[index - 1] as Grant))
			return "amplification";
	const parties = [root.rootSubject, ...chain.map((grant) => grant.delegate)];
	if (parties.some((party) => findSubject(world, party)?.eligible !== true))
		return "party_ineligible";
	if (chain.some((grant) => !grant.permissions.includes(request.permission)))
		return "permission_not_delegated";
	if (chain.some((grant) => !grant.anchors.some((anchor) => anchorCovers(anchor, resource))))
		return "resource_out_of_scope";
	return undefined;
}

/**
 * Every record the decision read, except the clock, canonicalized and hashed: the policy, the
 * chain, every party, the requested resource, every resource a chain anchor names (their ancestry
 * decides attenuation), and the request's permission, use and trusted audience.
 */
export function dependencyDigest(
	world: World,
	request: DelegationRequest,
	chain: readonly Grant[],
): string {
	const parties = [chain[0]?.rootSubject, ...chain.map((grant) => grant.delegate)]
		.filter((party): party is Ref => party !== undefined)
		.map((party) => findSubject(world, party) ?? refKey(party));
	const anchors = chain
		.flatMap((grant) => grant.anchors)
		.map((anchor) => findResource(world, anchor.resource) ?? refKey(anchor.resource));
	const read = {
		policy: world.policy,
		chain,
		parties,
		resource: findResource(world, request.resource) ?? refKey(request.resource),
		anchors,
		permission: request.permission,
		mode: request.mode,
		audience: request.audience,
	};
	return createHash("sha256").update(canonicalValueJson(read)).digest("hex");
}

function unavailable(reason: UnavailableReason, party?: Party): Resolution {
	return party === undefined
		? { kind: "unavailable", reason }
		: { kind: "unavailable", reason, party };
}

export function resolveDelegation(
	world: World,
	request: DelegationRequest,
	core: CoreEvaluator = realCore,
): Resolution {
	const actor = findSubject(world, request.actor);
	const resource = findResource(world, request.resource);
	if (actor === undefined || resource === undefined) return unavailable("unknown_reference");
	if (actor.tenant !== request.tenant || resource.tenant !== request.tenant)
		return unavailable("cross_tenant");

	if (request.dispatch.mode === "direct") {
		const code = core(world, actor, request.permission, resource);
		return code === "ALLOWED"
			? { kind: "decision", allowed: true, code, delegated: false }
			: { kind: "decision", allowed: false, code, delegated: false };
	}

	const dispatch = request.dispatch;
	const leaf = findGrant(world, request.tenant, dispatch.grantId);
	if (leaf === undefined) return { kind: "delegation_denied", reason: "no_grant" };
	// The selected leaf must belong to this actor at this trusted audience before anything else is
	// read, so an unrelated caller cannot tell a corrupt chain from a missing one.
	if (!sameRef(request.actor, leaf.delegate))
		return { kind: "delegation_denied", reason: "not_delegate" };
	// As in the foundation's leaf selection, every check the leaf alone answers comes first: the
	// represented subject (shared by the whole chain), the audience and the use.
	if (!sameRef(dispatch.representedSubject, leaf.rootSubject))
		return { kind: "delegation_denied", reason: "subject_mismatch" };
	if (leaf.audience !== request.audience || dispatch.audience !== request.audience)
		return { kind: "delegation_denied", reason: "audience_mismatch" };
	if (!leaf.modes.includes(request.mode))
		return { kind: "delegation_denied", reason: "mode_not_delegated" };
	// The clock is read only after the leaf is selected, as the foundation's discovery refuses a
	// wrong selector without reading one.
	const clock = request.clock;
	if (clock === null || !Number.isFinite(clock)) return unavailable("clock_unavailable");
	const loaded = loadChain(world, request.tenant, leaf);
	if (!loaded.ok)
		return loaded.reason === "chain_too_long"
			? { kind: "delegation_denied", reason: "chain_too_long" }
			: unavailable(loaded.reason);
	const chain = loaded.chain;
	for (let index = 0; index < chain.length; index += 1) {
		const grant = chain[index] as Grant;
		const problem = grantReferences(world, request.tenant, grant);
		if (problem !== undefined) return unavailable(problem);
		if (!wellFormed(grant, chain[index - 1])) return unavailable("malformed_grant");
	}

	const denied = deniedReason(world, request, chain, resource, clock);
	if (denied !== undefined) return { kind: "delegation_denied", reason: denied };

	// Fact gate (Q13): no live session of the represented subject exists, and Core reads a missing
	// fact under `exists: false` as true, so any reachable rule reading a session, request-derived
	// or unregistered fact makes the request unavailable before Core runs.
	if (!sessionFactFree(world.policy, [{ permission: request.permission }], FACT_REGISTRY).ok)
		return unavailable("fact_unavailable");

	// Core stage: delegates root to leaf, then the represented subject. First refusal or
	// unavailability wins, in that order.
	for (let index = 0; index < chain.length; index += 1) {
		const party: Party = index === chain.length - 1 ? "actor" : "intermediate";
		const delegate = findSubject(world, (chain[index] as Grant).delegate) as WorldSubject;
		const code = core(world, delegate, request.permission, resource);
		const outcome = delegateOutcome(code);
		if (outcome === "unavailable") return unavailable("core_unavailable", party);
		if (outcome === "refuse")
			return { kind: "decision", allowed: false, code, delegated: true, blockedBy: party };
	}
	const subject = findSubject(world, (chain[0] as Grant).rootSubject) as WorldSubject;
	const code = core(world, subject, request.permission, resource);
	const outcome = subjectOutcome(code);
	if (outcome === "unavailable") return unavailable("core_unavailable", "subject");
	if (outcome === "refuse")
		return { kind: "decision", allowed: false, code, delegated: true, blockedBy: "subject" };
	return {
		kind: "decision",
		allowed: true,
		code: "ALLOWED",
		delegated: true,
		witness: {
			chain: chain.map((grant) => ({ id: grant.id, revision: grant.revision })),
			digest: dependencyDigest(world, request, chain),
			window: {
				notBefore: Math.max(...chain.map((grant) => grant.notBefore)),
				expiresAt: Math.min(...chain.map((grant) => grant.expiresAt)),
			},
		},
	};
}

/**
 * Re-reads what an earlier allowed decision depended on. `current` only says nothing it read has
 * changed; `inWindow` says whether the clock is still inside the chain's validity. A use must still
 * re-resolve inside its own transaction.
 */
export function witnessState(
	world: World,
	request: DelegationRequest,
	witness: { readonly digest: string; readonly window: { notBefore: number; expiresAt: number } },
	clock: number,
): { readonly current: boolean; readonly inWindow: boolean } {
	const dispatch = request.dispatch as DelegatedDispatch;
	const leaf = findGrant(world, request.tenant, dispatch.grantId);
	const loaded = leaf === undefined ? undefined : loadChain(world, request.tenant, leaf);
	const digest = loaded?.ok === true ? dependencyDigest(world, request, loaded.chain) : "";
	return {
		current: digest === witness.digest,
		inWindow: clock >= witness.window.notBefore && clock < witness.window.expiresAt,
	};
}

/** Test hook: the closed Core code set the matrix iterates. */
export const CORE_DECISION_CODES: readonly string[] = [...DECISION_CODES];
