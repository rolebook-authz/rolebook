/**
 * ROLEBOOK-76 prototype grant writes: issue, narrow and revoke, split into a validating `prepare`
 * (what a writer reads and checks) and a `commit` guarded by compare-and-set on the revisions it
 * read. The split lets the tests pin interleavings. Test-only research code.
 */
import {
	type Anchor,
	type Grant,
	type GrantMode,
	type Ref,
	type World,
	type WorldSubject,
	sameRef,
} from "./model.js";
import { boundsWithin } from "./resolver.js";

export const WRITE_REJECTIONS = Object.freeze([
	"clock_unavailable",
	"unknown_reference",
	"cross_tenant",
	"malformed_grant",
	"writer_not_issuer",
	"issuer_not_subject",
	"issuer_not_parent_delegate",
	"subject_mismatch",
	"no_grant",
	"parent_revoked",
	"expired",
	"not_yet_valid",
	"chain_too_long",
	"amplification",
	"party_ineligible",
	"revoked",
	"revoke_not_permitted",
	"conflict",
] as const);
export type WriteRejection = (typeof WRITE_REJECTIONS)[number];

export interface IssueGrant {
	readonly id: string;
	readonly parentId: string | null;
	readonly rootSubject: Ref;
	readonly issuer: Ref;
	readonly delegate: Ref;
	readonly audience: string;
	readonly permissions: readonly string[];
	readonly modes: readonly GrantMode[];
	readonly anchors: readonly Anchor[];
	readonly notBefore: number;
	readonly expiresAt: number;
	readonly maxOnwardHops: 0 | 1 | null;
}

export interface NarrowBounds {
	readonly permissions: readonly string[];
	readonly modes: readonly GrantMode[];
	readonly anchors: readonly Anchor[];
	readonly notBefore: number;
	readonly expiresAt: number;
}

/** `tenant`, `clock` and `writer` come from the trusted server, never from the request body. */
export type WriteRequest = {
	readonly tenant: string;
	readonly clock: number | null;
	readonly writer: Ref;
} & (
	| { readonly op: "issue"; readonly grant: IssueGrant; readonly expectedParentRevision?: number }
	| {
			readonly op: "narrow";
			readonly grantId: string;
			readonly expectedRevision: number;
			readonly bounds: NarrowBounds;
	  }
	| { readonly op: "revoke"; readonly grantId: string }
);

/** The rows a commit re-reads and the revisions it expects to find. */
export interface WritePlan {
	readonly expect: readonly { readonly id: string; readonly revision: number }[];
	/** Ids that must still be unused at commit. */
	readonly fresh: readonly string[];
	readonly apply: (grants: readonly Grant[]) => readonly Grant[];
}

export type Prepared =
	| { readonly ok: true; readonly plan: WritePlan }
	| { readonly ok: false; readonly reason: WriteRejection };

export type WriteResult =
	| { readonly ok: true; readonly world: World }
	| { readonly ok: false; readonly reason: WriteRejection };

/** Compare-and-set: may the plan commit against the rows now stored? */
export type CompareAndSet = (tenant: string, grants: readonly Grant[], plan: WritePlan) => boolean;

export const realCompareAndSet: CompareAndSet = (tenant, grants, plan) =>
	plan.expect.every((expected) =>
		grants.some(
			(grant) =>
				grant.tenant === tenant && grant.id === expected.id && grant.revision === expected.revision,
		),
	) &&
	plan.fresh.every((id) => !grants.some((grant) => grant.tenant === tenant && grant.id === id));

function subjectIn(
	world: World,
	tenant: string,
	ref: Ref,
): WorldSubject | "unknown_reference" | "cross_tenant" {
	const subject = world.subjects.find((candidate) => sameRef(candidate, ref));
	if (subject === undefined) return "unknown_reference";
	return subject.tenant === tenant ? subject : "cross_tenant";
}

function referenceProblem(
	world: World,
	tenant: string,
	refs: readonly Ref[],
	anchors: readonly Anchor[],
): "unknown_reference" | "cross_tenant" | undefined {
	for (const ref of refs) {
		const subject = subjectIn(world, tenant, ref);
		if (typeof subject === "string") return subject;
	}
	for (const anchor of anchors) {
		const resource = world.resources.find((candidate) => sameRef(candidate, anchor.resource));
		if (resource === undefined) return "unknown_reference";
		if (resource.tenant !== tenant) return "cross_tenant";
	}
	return undefined;
}

/** A grant never delegates to its own issuer or represented subject. */
export function distinctParties(
	grant: Pick<Grant, "rootSubject" | "issuer" | "delegate">,
): boolean {
	return !sameRef(grant.delegate, grant.issuer) && !sameRef(grant.delegate, grant.rootSubject);
}

function boundsWellFormed(bounds: NarrowBounds): boolean {
	return (
		bounds.permissions.length > 0 &&
		bounds.modes.length > 0 &&
		bounds.anchors.length > 0 &&
		!bounds.permissions.some((permission) => permission.includes("*")) &&
		bounds.notBefore < bounds.expiresAt
	);
}

function findGrant(world: World, tenant: string, id: string): Grant | undefined {
	return world.grants.find((grant) => grant.tenant === tenant && grant.id === id);
}

function bump(
	grants: readonly Grant[],
	tenant: string,
	id: string,
	change: Partial<Grant>,
): readonly Grant[] {
	return grants.map((grant) =>
		grant.tenant === tenant && grant.id === id
			? { ...grant, ...change, revision: grant.revision + 1 }
			: grant,
	);
}

function prepareIssue(
	world: World,
	request: WriteRequest & { op: "issue" },
	clock: number,
): Prepared {
	const { tenant, writer, grant } = request;
	const problem = referenceProblem(
		world,
		tenant,
		[writer, grant.rootSubject, grant.issuer, grant.delegate],
		grant.anchors,
	);
	if (problem !== undefined) return { ok: false, reason: problem };
	if (!boundsWellFormed(grant) || !distinctParties(grant))
		return { ok: false, reason: "malformed_grant" };
	if (!sameRef(writer, grant.issuer)) return { ok: false, reason: "writer_not_issuer" };
	// A grant that is already over can never be used; issuing it is refused, as in the foundation.
	if (clock >= grant.expiresAt) return { ok: false, reason: "expired" };
	const parties = [grant.issuer, grant.delegate].map(
		(ref) => subjectIn(world, tenant, ref) as WorldSubject,
	);
	const candidate: Grant = { ...grant, tenant, revision: 1, revoked: false };
	if (grant.parentId === null) {
		if (grant.maxOnwardHops !== 0 && grant.maxOnwardHops !== 1)
			return { ok: false, reason: "malformed_grant" };
		// Administrator issuance for another subject is an open owner decision; refused until decided.
		if (!sameRef(grant.issuer, grant.rootSubject))
			return { ok: false, reason: "issuer_not_subject" };
		if (parties.some((party) => !party.eligible)) return { ok: false, reason: "party_ineligible" };
		return {
			ok: true,
			plan: { expect: [], fresh: [grant.id], apply: (grants) => [...grants, candidate] },
		};
	}
	if (grant.maxOnwardHops !== null) return { ok: false, reason: "malformed_grant" };
	const parent = findGrant(world, tenant, grant.parentId);
	if (parent === undefined) return { ok: false, reason: "no_grant" };
	if (parent.parentId !== null || parent.maxOnwardHops !== 1)
		return { ok: false, reason: "chain_too_long" };
	if (parent.revoked) return { ok: false, reason: "parent_revoked" };
	if (clock >= parent.expiresAt) return { ok: false, reason: "expired" };
	if (clock < parent.notBefore) return { ok: false, reason: "not_yet_valid" };
	if (!sameRef(grant.issuer, parent.delegate))
		return { ok: false, reason: "issuer_not_parent_delegate" };
	if (!sameRef(grant.rootSubject, parent.rootSubject))
		return { ok: false, reason: "subject_mismatch" };
	if (!boundsWithin(world, candidate, parent)) return { ok: false, reason: "amplification" };
	const root = subjectIn(world, tenant, parent.rootSubject);
	if (typeof root === "string" || !root.eligible || parties.some((party) => !party.eligible))
		return { ok: false, reason: "party_ineligible" };
	// The plan is bound to the parent revision this preparation observed and validated against; a
	// caller naming any other revision conflicts here, never at a later commit.
	if (
		request.expectedParentRevision !== undefined &&
		request.expectedParentRevision !== parent.revision
	)
		return { ok: false, reason: "conflict" };
	return {
		ok: true,
		plan: {
			// Issuing a child bumps the parent's revision, so a concurrent narrowing of the parent and
			// this issuance cannot both commit against the same parent revision.
			expect: [{ id: parent.id, revision: parent.revision }],
			fresh: [grant.id],
			apply: (grants) => [...bump(grants, tenant, parent.id, {}), candidate],
		},
	};
}

function prepareNarrow(world: World, request: WriteRequest & { op: "narrow" }): Prepared {
	const { tenant, writer, bounds } = request;
	const writerProblem = referenceProblem(world, tenant, [writer], bounds.anchors);
	if (writerProblem !== undefined) return { ok: false, reason: writerProblem };
	const grant = findGrant(world, tenant, request.grantId);
	if (grant === undefined) return { ok: false, reason: "no_grant" };
	if (!sameRef(writer, grant.issuer)) return { ok: false, reason: "writer_not_issuer" };
	if (grant.revoked) return { ok: false, reason: "revoked" };
	if (!boundsWellFormed(bounds)) return { ok: false, reason: "malformed_grant" };
	if (!boundsWithin(world, { ...grant, ...bounds }, grant))
		return { ok: false, reason: "amplification" };
	// Bound to the revision this preparation validated against, never the caller's number alone.
	if (request.expectedRevision !== grant.revision) return { ok: false, reason: "conflict" };
	return {
		ok: true,
		plan: {
			expect: [{ id: grant.id, revision: grant.revision }],
			fresh: [],
			apply: (grants) => bump(grants, tenant, grant.id, bounds),
		},
	};
}

/**
 * Revocation only ever removes authority, so it never conflicts and is idempotent. The grant's
 * issuer and its represented subject (the issuer of the root) may revoke.
 */
function prepareRevoke(world: World, request: WriteRequest & { op: "revoke" }): Prepared {
	const { tenant, writer } = request;
	const writerProblem = referenceProblem(world, tenant, [writer], []);
	if (writerProblem !== undefined) return { ok: false, reason: writerProblem };
	const grant = findGrant(world, tenant, request.grantId);
	if (grant === undefined) return { ok: false, reason: "no_grant" };
	// Under the chain limit every issuer above a grant is its represented subject. A delegate's own
	// renunciation is an open owner decision; like the foundation, the prototype refuses it.
	const permitted: Ref[] = [grant.issuer, grant.rootSubject];
	if (!permitted.some((ref) => sameRef(ref, writer)))
		return { ok: false, reason: "revoke_not_permitted" };
	return {
		ok: true,
		plan: {
			expect: [],
			fresh: [],
			// Inspects the row current at commit, so a second concurrently prepared revocation changes
			// nothing and leaves the revision where the first one put it.
			apply: (grants) =>
				grants.some((row) => row.tenant === tenant && row.id === grant.id && row.revoked)
					? grants
					: bump(grants, tenant, grant.id, { revoked: true }),
		},
	};
}

export function prepareWrite(world: World, request: WriteRequest): Prepared {
	const clock = request.clock;
	if (clock === null || !Number.isFinite(clock)) return { ok: false, reason: "clock_unavailable" };
	if (request.op === "issue") return prepareIssue(world, request, clock);
	if (request.op === "narrow") return prepareNarrow(world, request);
	return prepareRevoke(world, request);
}

export function commitWrite(
	world: World,
	tenant: string,
	plan: WritePlan,
	compareAndSet: CompareAndSet = realCompareAndSet,
): WriteResult {
	if (!compareAndSet(tenant, world.grants, plan)) return { ok: false, reason: "conflict" };
	return { ok: true, world: { ...world, grants: plan.apply(world.grants) } };
}

/** One serialized write: prepare and commit with nothing in between. */
export function writeGrant(world: World, request: WriteRequest): WriteResult {
	const prepared = prepareWrite(world, request);
	return prepared.ok ? commitWrite(world, request.tenant, prepared.plan) : prepared;
}

/** Invariant: every stored child is within its stored parent. Used by the race control. */
export function attenuationHolds(world: World): boolean {
	return world.grants.every((grant) => {
		if (grant.parentId === null) return true;
		const parent = findGrant(world, grant.tenant, grant.parentId);
		return parent !== undefined && boundsWithin(world, grant, parent);
	});
}
