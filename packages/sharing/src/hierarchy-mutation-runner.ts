/**
 * The enrolled membership / ownership / invitation writer (map v3 §3–§4), backend-neutral. It runs
 * INSIDE the first-party adapter's one registered writer transaction, after the adapter took
 * B S → A X → H S → R (bootstrap + target + candidate invitation, canonical order) → G S/T S and
 * validated admission, receipt, runtime identity, configuration generation and the bootstrap
 * integrity binding/row. This module then:
 *
 *   1. W1: non-authorizing seed discovery (actor; mutation subject; transfer old/new owner;
 *      invitation creator and subject recipient from the LOCKED row);
 *   2. the adapter fences the seeds' complete local projections with the first-party issuer's own
 *      E/I fences and RE-RESOLVES them (W2 bound 4 × (1 + 64) = 260 keys, enforced by the adapter);
 *   3. runs the EXISTING ordinary planner (`attemptMutation`) with transaction-bound ports that can
 *      only answer from those fenced projections, the adapter's inherited reads and locked rows —
 *      a subject outside the seeds is `identity_unavailable` (refused before P);
 *   4. applies DS (DS-1..DS-4) at an inheriting scope before the adapter's apply (P X, effects, J,
 *      A.membership_revision, commit fences, seal).
 *
 * No caller-attested facts, no generic identity/eligibility callback, no flat fallback. Every
 * non-applied answer is returned to the adapter, which rolls the whole transaction back.
 */
import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import { captureResolvedPrincipal, resourceConfiguration } from "./access.js";
import type { CapturedSharingCommand } from "./commands.js";
import { factDeadlines, membershipEnd, effectiveRules } from "./delegation.js";
import { type ActorMembershipRow, actorAuthorityEvidence } from "./hierarchy-command-runner.js";
import {
	type ActorAuthorityEvidence,
	delegableScopeProof,
	isInheritingScope,
	MAX_PROOF_ASSIGNMENTS,
} from "./hierarchy-inheritance.js";
import {
	type HierarchyReadRuntime,
	inheritedEvidence,
	type LocalIdentityResolution,
} from "./hierarchy-runtime.js";
import {
	DelegationUnavailableError,
	HierarchyUnavailableError,
	InheritedScopeUnsupportedError,
} from "./hierarchy-structure.js";
import { invalidMutation } from "./mutations.js";
import { sameRef } from "./refs.js";
import { authorityExpiryInstant } from "./sql-mutation-fence.js";
import type {
	ApplyMutationRequest,
	ApplyMutationResult,
	InvitationRecipient,
	ReadMutationIdempotencyResult,
	SharingAccessSnapshot,
	SharingInvitation,
	SharingMutationResult,
	SharingResourceConfiguration,
	TenantContext,
	TenantPrincipal,
} from "./types.js";
import { MAX_GROUP_PRINCIPALS } from "./types.js";

/** The natural complete projection bound of one enrolled mutation (W2): four consulted seeds. */
export const MAX_ENROLLED_MUTATION_SEEDS = 4;
export const MAX_ENROLLED_MUTATION_PRINCIPALS =
	MAX_ENROLLED_MUTATION_SEEDS * (1 + MAX_GROUP_PRINCIPALS);

/** The adapter's transaction-bound I/O, available only after the B/A/H/R/G/T prefix. */
export interface EnrolledMutationIO {
	/** The single writer instant (ISO 8601 UTC, ms): every expiry and the seal lifetime anchor. */
	readonly evaluatedAt: string;
	/** The runtime the adapter proved equal to the locked G/T identity and the receipt. */
	readonly hierarchy: HierarchyReadRuntime;
	/** Persisted IN-1 applicability (admission). */
	readonly inheritingTypes: ReadonlySet<string>;
	/** Non-authorizing facts of the locked R rows. */
	readonly locked: {
		readonly owner: ResourceRef | undefined;
		readonly invitation:
			| {
					readonly createdBy: ResourceRef;
					readonly recipient: InvitationRecipient;
					/**
					 * The locked row's `consumed_at` is set. The creator is historical and is not a
					 * seed; the recipient is still available for range checks.
					 */
					readonly consumed?: boolean;
			  }
			| undefined;
	};
	/**
	 * E/I: resolve every seed's complete local projection, fence it with the issuer's own
	 * eligibility and fact fences, then RE-RESOLVE (W1). Keys `JSON([type,id])`; `undefined` value
	 * = a well-formed ineligible projection. Over 260 projection keys ⇒ DELEGATION_UNAVAILABLE.
	 */
	fenceSeeds(
		seeds: readonly { readonly subject: ResourceRef; readonly role: "actor" | "target" }[],
	): Promise<ReadonlyMap<string, LocalIdentityResolution | undefined>>;
	/** The inherited decision state of the TARGET for `actor` (plus `member`'s own target row). */
	readState(
		actor: ResourceRef,
		member: ResourceRef | undefined,
	): Promise<SharingAccessSnapshot | undefined>;
	readReplay(input: {
		readonly idempotencyKey: string;
		readonly idempotencyFingerprint: string;
	}): Promise<ReadMutationIdempotencyResult>;
	/**
	 * DS-4: whether setting `expiresAt` on `subject`'s CURRENT live target row makes it expire
	 * EARLIER (no stored expiry ⇒ any finite one; stored ⇒ strictly earlier), compared by the
	 * database at its stored precision under the held target R row (PostgreSQL microseconds,
	 * SQLite milliseconds) — never a rounded client comparison. No exact row / undecodable answer
	 * ⇒ typed DELEGATION_UNAVAILABLE.
	 */
	memberExpiryShortened(subject: ResourceRef, expiresAt: string): Promise<boolean>;
	/** Only the candidate invitation locked in R; any other id is `undefined`. */
	readInvitation(invitationId: string): Promise<SharingInvitation | undefined>;
	/** DS-5.3/5.4 bounded scan over every registered family; one owner probe per family. */
	readActorRows(input: {
		readonly actor: ResourceRef;
		readonly principals: readonly ResourceRef[];
		readonly limit: number;
	}): Promise<{
		readonly memberships: readonly ActorMembershipRow[];
		readonly ownedTypes: readonly string[];
	}>;
	/** P X (exact keys), effects, J, A.membership_revision, commit fences, seal. */
	apply(
		request: ApplyMutationRequest,
		fence: {
			readonly principals: readonly ResourceRef[];
			readonly expiries: readonly string[];
		},
	): Promise<ApplyMutationResult>;
	/** Read the native direct-governance gate inside the owning writer transaction. */
	governedDirect?(
		request: ApplyMutationRequest,
	): ApplyMutationResult | Promise<ApplyMutationResult | undefined> | undefined;
}

/** A final decision thrown out of a port (DS outcomes that are not adapter rejection reasons). */
class EnrolledDecision extends Error {
	constructor(readonly result: SharingMutationResult) {
		super("Enrolled mutation decided");
		this.name = "EnrolledDecision";
	}
}

const key = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id]);

/** The planner a Sharing instance supplies (its own `attemptMutation` and command validation). */
export interface EnrolledPlanner {
	readonly access: {
		readonly policy: import("@rolebook/core").RolebookPolicy;
		readonly resources: import("./types.js").SharingResourceConfigurations;
		readonly expectedPolicy?: unknown;
	};
	readonly context: TenantContext;
	readonly command: CapturedSharingCommand;
	readonly configuration: SharingResourceConfiguration;
	readonly fingerprint: string;
	/** The ordinary validation (roles, self-promotion) — pure. */
	readonly validate: () => SharingMutationResult | undefined;
	/** The ordinary planner with the given ports (`undefined` ⇒ a revision conflict). */
	readonly attempt: (
		ports: import("./execution.js").MutationPorts,
	) => Promise<SharingMutationResult | undefined>;
	readonly success: (
		replay: Extract<ReadMutationIdempotencyResult, { status: "already_applied" }>,
	) => SharingMutationResult;
}

/** Seeds (W1): non-authorizing; at most four distinct subjects. */
function seedsOf(
	planner: EnrolledPlanner,
	io: EnrolledMutationIO,
): readonly { readonly subject: ResourceRef; readonly role: "actor" | "target" }[] {
	const command = planner.command;
	const seeds: { subject: ResourceRef; role: "actor" | "target" }[] = [
		{ subject: planner.context.actor, role: "actor" },
	];
	const add = (subject: ResourceRef | undefined, role: "actor" | "target") => {
		if (subject && !seeds.some((seed) => sameRef(seed.subject, subject)))
			seeds.push({ subject: { type: subject.type, id: subject.id }, role });
	};
	switch (command.kind) {
		case "grantRole":
		case "changeRole":
		case "revokeMember":
			add(command.subject, "target");
			break;
		case "transferOwnership":
			add(command.to, "target");
			add(io.locked.owner, "target");
			break;
		case "issueInvitation":
			if (command.recipient.type === "subject") add(command.recipient.subject, "target");
			break;
		case "acceptInvitation": {
			const invitation = io.locked.invitation;
			// A consumed invitation's creator is historical. Recipient subjects stay seeds so the
			// range check still runs; an email recipient has no projection and is decided below.
			if (invitation && !invitation.consumed) add(invitation.createdBy, "actor");
			if (invitation?.recipient.type === "subject") add(invitation.recipient.subject, "target");
			break;
		}
		case "leave": // Only the actor seed, already included above.
		case "revokeInvitation":
			break;
	}
	if (seeds.length > MAX_ENROLLED_MUTATION_SEEDS) throw new HierarchyUnavailableError("corrupt");
	return seeds;
}

function liftedDenies(
	policy: import("@rolebook/core").RolebookPolicy,
	current: string,
	next: string | undefined,
): boolean | undefined {
	const before = effectiveRules(policy, current);
	if (!before) return undefined;
	const after = next === undefined ? [] : effectiveRules(policy, next);
	if (!after) return undefined;
	const kept = new Set(after.filter((rule) => rule.effect === "deny").map(canonicalValueJson));
	return before.some((rule) => rule.effect === "deny" && !kept.has(canonicalValueJson(rule)));
}

/** Runs one enrolled mutation; non-applied answers are returned (the adapter rolls back). */
export async function runEnrolledMutation(
	planner: EnrolledPlanner,
	io: EnrolledMutationIO,
): Promise<SharingMutationResult> {
	const { command, configuration, context } = planner;
	const tenantId = context.tenantId;
	// Email recipients have no complete local binding (map v2 §2.6).
	if (command.kind === "issueInvitation" && command.recipient.type !== "subject")
		throw new InheritedScopeUnsupportedError(command.resource.type);
	const projections = await io.fenceSeeds(seedsOf(planner, io));
	// EW2: a STORED email invitation is decided only after the actor's complete-local E/I fence.
	// An unconsumed invitation also fences its creator. A consumed invitation does not. A
	// known-valid ineligible actor gets the ordinary NOT_TENANT_MEMBER; otherwise the uniform
	// INVITATION_UNAVAILABLE. No email-recipient projection exists; nothing after this reads
	// state, runs DS, P or effects.
	if (command.kind === "acceptInvitation" && io.locked.invitation?.recipient.type === "email")
		return projections.get(key(context.actor)) === undefined
			? invalidMutation("NOT_TENANT_MEMBER")
			: invalidMutation("INVITATION_UNAVAILABLE");
	const projection = (subject: ResourceRef): LocalIdentityResolution | undefined => {
		// Planner-discovered subjects outside the fenced seed set refuse before P (W1).
		if (!projections.has(key(subject))) throw new HierarchyUnavailableError("identity_unavailable");
		return projections.get(key(subject));
	};
	const principalOf = (subject: ResourceRef, role: "actor" | "target") => {
		const local = projection(subject);
		return local
			? captureResolvedPrincipal({ tenantId, actor: subject }, subject, local.principal, role)
			: undefined;
	};
	const states = new Map<string, SharingAccessSnapshot>();
	const expiries: string[] = [];
	let precheckedAcceptanceExpiries: readonly string[] | undefined;
	const ports: import("./execution.js").MutationPorts = Object.freeze({
		async principal(_context: TenantContext, subject: ResourceRef, role: "actor" | "target") {
			return principalOf(subject, role);
		},
		async readState(
			_context: TenantContext,
			resource: { readonly type: string; readonly id: string },
			stateConfiguration: SharingResourceConfiguration,
			principal: TenantPrincipal,
			member?: ResourceRef,
		) {
			if (
				stateConfiguration !== configuration ||
				resource.type !== command.resource.type ||
				resource.id !== command.resource.id
			)
				throw new HierarchyUnavailableError("identity_unavailable");
			const state = await io.readState(principal.subject, member);
			if (!state) return undefined;
			// The inherited read's local principal must be exactly the fenced seed projection.
			const evidence = inheritedEvidence(state);
			const fenced = projection(principal.subject);
			if (
				!evidence ||
				!fenced ||
				canonicalValueJson(evidence.principal) !== canonicalValueJson(fenced.principal)
			)
				throw new HierarchyUnavailableError("identity_unavailable");
			const until = evidence.metadata.hierarchy.validUntil;
			if (until) expiries.push(until);
			states.set(key(principal.subject), state);
			return state;
		},
		readReplay: (
			_configuration: SharingResourceConfiguration,
			_context: TenantContext,
			replayCommand: CapturedSharingCommand,
			idempotencyFingerprint: string,
		) => io.readReplay({ idempotencyKey: replayCommand.idempotencyKey, idempotencyFingerprint }),
		async beforeAcceptanceRevision(prepared: {
			readonly mutation: ApplyMutationRequest["mutation"];
		}) {
			if (prepared.mutation.kind !== "consumeInvitation") return;
			precheckedAcceptanceExpiries = await delegation(
				planner,
				io,
				prepared.mutation,
				undefined,
				states,
				principalOf,
			);
		},
		async apply(applyConfiguration: SharingResourceConfiguration, request: ApplyMutationRequest) {
			if (applyConfiguration !== configuration)
				throw new HierarchyUnavailableError("identity_unavailable");
			// The planner may not have discovered a subject outside the fenced seeds (W1: typed
			// unavailable). B4: every REQUIRED eligible subject must also be eligible — a known fenced
			// ineligible projection is the ordinary `identity_ineligible` (NOT_TENANT_MEMBER), decided
			// before DS, P, effects or J. Fact subjects only need a fenced projection.
			let ineligible = false;
			for (const subject of request.requiredEligibleSubjects)
				if (projection(subject) === undefined) ineligible = true;
			for (const fact of request.requiredAuthorizationFacts ?? []) projection(fact.subject);
			if (ineligible) return { status: "invalid", reason: "identity_ineligible" } as const;
			const dsExpiries =
				precheckedAcceptanceExpiries !== undefined && request.mutation.kind === "consumeInvitation"
					? precheckedAcceptanceExpiries
					: await delegation(planner, io, request.mutation, request, states, principalOf);
			const principals = new Map<string, ResourceRef>();
			for (const local of projections.values()) {
				if (!local) continue;
				for (const ref of [local.principal.subject, ...(local.principal.groups ?? [])])
					principals.set(key(ref), { type: ref.type, id: ref.id });
				expiries.push(...local.expiryDependencies);
			}
			// Ineligible seeds still fence their own key (absence/ineligibility).
			for (const [seed, local] of projections)
				if (!local) {
					const [type, id] = JSON.parse(seed) as [string, string];
					principals.set(seed, { type, id });
				}
			return io.apply(request, {
				principals: [...principals.values()],
				expiries: [
					...expiries,
					...dsExpiries,
					...(request.reliedAuthorityExpiries ?? []).map(authorityExpiryInstant),
				],
			});
		},
		preparation: Object.freeze({
			resolvePrincipal: (_context: TenantContext, subject: ResourceRef) =>
				Promise.resolve(principalOf(subject, "target")),
			readInvitation: (input: {
				readonly configuration: SharingResourceConfiguration;
				readonly resourceId: string;
				readonly invitationId: string;
			}) =>
				input.configuration === configuration && input.resourceId === command.resource.id
					? io.readInvitation(input.invitationId)
					: Promise.resolve(undefined),
			async matchesInvitationRecipient(input: {
				readonly principal: TenantPrincipal;
				readonly recipient: InvitationRecipient;
			}) {
				const recipient = input.recipient;
				if (recipient.type !== "subject") return false;
				return (
					sameRef(recipient.subject, input.principal.subject) ||
					(input.principal.groups ?? []).some((group) => sameRef(group, recipient.subject))
				);
			},
		}),
	});
	try {
		const invalid = planner.validate();
		if (invalid) return invalid;
		// Versioned instances replay a committed key first (same order as the generic route).
		if (planner.access.expectedPolicy) {
			const actor = principalOf(context.actor, "actor");
			if (!actor) return invalidMutation("NOT_TENANT_MEMBER");
			const replay = await io.readReplay({
				idempotencyKey: command.idempotencyKey,
				idempotencyFingerprint: planner.fingerprint,
			});
			if (replay.status === "already_applied") return planner.success(replay);
		}
		return (await planner.attempt(ports)) ?? invalidMutation("CONFLICT");
	} catch (error) {
		if (error instanceof EnrolledDecision) return error.result;
		throw error;
	}
}

function governanceRequired(
	result: ApplyMutationResult | undefined,
): result is ApplyMutationResult {
	return (
		!!result &&
		result.status === "invalid" &&
		"reason" in result &&
		result.reason === "governance_required"
	);
}

/**
 * Locked R owner, fenced ownership subject, and a resolved actor projection.
 * The incoming owner and every other actor are not counted.
 */
function qualifiedOriginalOwner(
	planner: EnrolledPlanner,
	io: EnrolledMutationIO,
	states: ReadonlyMap<string, SharingAccessSnapshot>,
	principalOf: (subject: ResourceRef, role: "actor" | "target") => TenantPrincipal | undefined,
): boolean {
	const actorRef = planner.context.actor;
	const locked = io.locked.owner;
	const actorState = states.get(key(actorRef));
	if (!locked || !actorState || !sameRef(locked, actorRef)) return false;
	const ownership = actorState.ownership;
	if (!ownership || !sameRef(ownership.subject, actorRef)) return false;
	const actor = principalOf(actorRef, "actor");
	return actor !== undefined && sameRef(actor.subject, actorRef);
}

async function governedDirectAnswer(
	io: EnrolledMutationIO,
	request: ApplyMutationRequest,
): Promise<SharingMutationResult | undefined> {
	const result = await io.governedDirect?.(request);
	return governanceRequired(result) ? invalidMutation("GOVERNANCE_REQUIRED") : undefined;
}

/**
 * DS-1..DS-4 at an inheriting scope (map v2 §2.8, v3 §4), decided from the fenced projections and
 * the bounded actor evidence of this transaction. Returns the relied DS row expiries.
 */
async function delegation(
	planner: EnrolledPlanner,
	io: EnrolledMutationIO,
	mutation: ApplyMutationRequest["mutation"],
	request: ApplyMutationRequest | undefined,
	states: ReadonlyMap<string, SharingAccessSnapshot>,
	principalOf: (subject: ResourceRef, role: "actor" | "target") => TenantPrincipal | undefined,
): Promise<readonly string[]> {
	const { command, configuration, context } = planner;
	const graph = io.hierarchy.graph;
	const scopeType = command.resource.type;
	if (!isInheritingScope(graph, io.inheritingTypes, scopeType)) return [];
	const accept = mutation.kind === "consumeInvitation";
	const refuse = (code: Parameters<typeof invalidMutation>[0]): never => {
		throw new EnrolledDecision(invalidMutation(accept ? "INVITATION_UNAVAILABLE" : code));
	};
	if (mutation.kind === "transferOwnership") {
		// Only the current owner can observe the rule; an ungoverned transfer keeps its existing refusal.
		if (request && (await qualifiedOriginalOwner(planner, io, states, principalOf))) {
			const governed = await governedDirectAnswer(io, request);
			if (governed) throw new EnrolledDecision(governed);
		}
		throw new InheritedScopeUnsupportedError(scopeType);
	}
	const actorState = states.get(key(context.actor));
	const actorEvidence = actorState && inheritedEvidence(actorState);
	if (!actorState || !actorEvidence) throw new HierarchyUnavailableError("identity_unavailable");
	const chainOfF = actorEvidence.snapshot.chain.map((link) => link.ref);
	const policy = planner.access.policy;
	const ownershipRoleOf = (type: string) =>
		resourceConfiguration(planner.access.resources, type)?.ownershipRole;
	const expiries: string[] = [];
	const handOut = async (
		principal: TenantPrincipal,
		label: string,
		affected: ResourceRef | undefined,
		end: number,
	) => {
		const roleName = Object.hasOwn(configuration.memberRoles, label)
			? configuration.memberRoles[label]
			: undefined;
		if (roleName === undefined) refuse("FORBIDDEN");
		const budget = MAX_PROOF_ASSIGNMENTS - principal.assignments.length;
		if (budget < 0) {
			if (accept) refuse("DELEGATION_UNAVAILABLE");
			throw new DelegationUnavailableError("assignment_cap");
		}
		const principals = [principal.subject, ...(principal.groups ?? [])];
		let captured: ReturnType<typeof actorAuthorityEvidence>;
		try {
			captured = actorAuthorityEvidence({
				principal,
				hierarchy: io.hierarchy,
				rows: await io.readActorRows({ actor: principal.subject, principals, limit: budget + 1 }),
				budget,
				evaluatedAt: io.evaluatedAt,
			});
		} catch (error) {
			if (accept && error instanceof DelegationUnavailableError) refuse("DELEGATION_UNAVAILABLE");
			throw error;
		}
		// B1: step 2 runs on the PRE-state evidence only. When the mutated row is one of the hand-out
		// principal's own principals (e.g. the creator's group accepts), steps 3 (deny) and 4 (bound)
		// run on the ACTUAL post state of the SQL handler — never a blind append, never a replaced
		// live deny:
		//   grantRole: a live row ⇒ `member_exists`, unchanged; absent/expired ⇒ inserted;
		//   consumeInvitation: F's owner or a live member ⇒ unchanged; absent/expired ⇒ inserted.
		// An actor-own or actor-group `changeRole` is refused by the ordinary planner
		// (SELF_PROMOTION) before this runner, so no change-role post state exists on this release's
		// public path. Admitting it later requires an atomic actual-post-state proof
		// and public success/refusal regressions first.
		// (`evidence.memberships` holds live rows only, so an expired row is "absent" here.)
		const pre = captured.evidence.memberships;
		let postMemberships: ActorAuthorityEvidence["memberships"] | undefined;
		if (affected && principals.some((ref) => sameRef(ref, affected))) {
			const atF = (row: (typeof pre)[number]) =>
				sameRef(row.scope, command.resource) && sameRef(row.subject, affected);
			const live = pre.some(atF);
			const row = { scope: command.resource, subject: affected, policyRole: roleName as string };
			if (mutation.kind === "grantRole") postMemberships = live ? pre : [...pre, row];
			else if (mutation.kind === "consumeInvitation")
				postMemberships =
					live || sameRef(actorState.ownership.subject, affected) ? pre : [...pre, row];
		}
		const current =
			mutation.kind === "changeRole"
				? actorState.memberships.find((row) => sameRef(row.subject, mutation.subject))
				: undefined;
		const principalEnd = factDeadlines(principal);
		const state = states.get(key(principal.subject));
		const local = state && inheritedEvidence(state);
		if (!local) throw new HierarchyUnavailableError("identity_unavailable");
		const actorEnd = local.expiryDependencies.reduce(
			(end, at) => Math.min(end, Date.parse(at)),
			principalEnd(principal.subject),
		);
		const proof = delegableScopeProof({
			policy,
			graph,
			inheritingTypes: io.inheritingTypes,
			roleName: roleName as string,
			chainOfF,
			evidence: captured.evidence,
			term: {
				end: sameRef(actorState.ownership.subject, principal.subject) ? -Infinity : end,
				target: affected,
				currentRole:
					current && Object.hasOwn(configuration.memberRoles, current.role)
						? configuration.memberRoles[current.role]
						: undefined,
				currentEnd: current ? membershipEnd(current) : Infinity,
				principalEnd: (subject) => Math.min(actorEnd, principalEnd(subject)),
			},
			ownershipRoleOf,
			...(postMemberships === undefined ? {} : { postMemberships }),
		});
		if (proof === "unavailable") {
			if (accept) refuse("DELEGATION_UNAVAILABLE");
			throw new DelegationUnavailableError("evidence_incomplete");
		}
		if (proof === "forbidden") {
			if (!accept) {
				const replay = await io.readReplay({
					idempotencyKey: command.idempotencyKey,
					idempotencyFingerprint: planner.fingerprint,
				});
				if (replay.status === "already_applied")
					throw new EnrolledDecision(planner.success(replay));
			}
			refuse("FORBIDDEN");
		}
		expiries.push(...captured.expiries);
	};
	const actor = principalOf(context.actor, "actor");
	if (!actor) refuse("NOT_TENANT_MEMBER");
	const isOwner = sameRef(actorState.ownership.subject, context.actor);
	// DS-4 take-away: lifting a deny at an inheriting scope is F's owner's recovery only.
	if (mutation.kind === "revokeMember" || mutation.kind === "changeRole") {
		const current = actorState.memberships.find((member) =>
			sameRef(member.subject, mutation.subject),
		);
		if (current) {
			const currentRole = Object.hasOwn(configuration.memberRoles, current.role)
				? configuration.memberRoles[current.role]
				: undefined;
			const nextRole =
				mutation.kind === "changeRole" && Object.hasOwn(configuration.memberRoles, mutation.role)
					? configuration.memberRoles[mutation.role]
					: undefined;
			if (currentRole === undefined) throw new DelegationUnavailableError("unknown_role");
			let lifted = liftedDenies(policy, currentRole, nextRole);
			if (lifted === undefined) throw new DelegationUnavailableError("unknown_role");
			// DS-4 (corrections v2): SHORTENING a deny-carrying membership's lifetime lifts its denies
			// earlier — no old expiry ⇒ any finite new one; finite ⇒ strictly earlier. Equal, later or
			// removed (`null`) expiry, and an omitted one (kept), are not a shortening. Decided by the
			// database at its own precision; the same owner-only recovery branch below.
			if (!lifted && mutation.kind === "changeRole" && mutation.expiresAt instanceof Date) {
				const rules = effectiveRules(policy, currentRole);
				if (!rules) throw new DelegationUnavailableError("unknown_role");
				if (
					rules.some((rule) => rule.effect === "deny") &&
					(await io.memberExpiryShortened(mutation.subject, mutation.expiresAt.toISOString()))
				)
					lifted = true;
			}
			// The current row's own expiry is a decision dependency of this writer's seal.
			if (current.expiresAt && current.expiresAt.getTime() > Date.parse(io.evaluatedAt))
				expiries.push(current.expiresAt.toISOString());
			// Owner recovery is NOT a DS-2 exemption: a change still runs the hand-out proof below.
			if (lifted && !isOwner) throw new InheritedScopeUnsupportedError(scopeType);
		}
	}
	// DS-2 hand-outs (owner not exempt): grant, change to R (incl. renewal/reinstatement), issue,
	// and the creator recheck of a first acceptance.
	if (mutation.kind === "grantRole" || mutation.kind === "changeRole") {
		const prior =
			mutation.kind === "changeRole" && mutation.expiresAt === undefined
				? actorState.memberships.find((row) => sameRef(row.subject, mutation.subject))
				: undefined;
		await handOut(
			actor as TenantPrincipal,
			mutation.role,
			mutation.subject,
			prior ? membershipEnd(prior) : (mutation.expiresAt?.getTime() ?? Infinity),
		);
	} else if (mutation.kind === "issueInvitation")
		await handOut(
			actor as TenantPrincipal,
			mutation.invitation.role,
			mutation.invitation.recipient.type === "subject"
				? mutation.invitation.recipient.subject
				: undefined,
			mutation.invitation.membershipExpiresAt?.getTime() ?? Infinity,
		);
	else if (accept && !io.locked.invitation?.consumed) {
		const invitation = io.locked.invitation;
		const creator = invitation && principalOf(invitation.createdBy, "actor");
		const consumed = await io.readInvitation(mutation.invitationId);
		if (!invitation || !creator || !consumed) refuse("INVITATION_UNAVAILABLE");
		await handOut(
			creator as TenantPrincipal,
			(consumed as SharingInvitation).role,
			mutation.subject,
			(consumed as SharingInvitation).membershipExpiresAt?.getTime() ?? Infinity,
		);
	}
	return expiries;
}
