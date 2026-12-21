import type { ResourceRef } from "@rolebook/core";
import { readAdapterCapabilities } from "./capabilities.js";
import {
	type CapturedSharingCommand,
	parseInvitationRecipient,
	parseRecipientSubject,
	validOpaqueId,
} from "./commands.js";
import { validEpochMs } from "./epoch.js";
import {
	createFactExpiryObservation,
	observedFactExpiries,
	sealPrincipalFactExpiries,
} from "./fact-expiry-seal.js";
import { contributingDirectEncoding, GROUP_LINEAGE_FACT_TYPE } from "./group-graph-facts.js";
import {
	boundInvocationActive,
	MembershipBridgeError,
	type MembershipParticipant,
} from "./membership-bridge.js";
import { sameRef } from "./refs.js";
import {
	assertTokenSafeInvitationId,
	constantTimeEqual,
	formatInvitationToken,
	parseInvitationToken,
} from "./tokens.js";
import type {
	AdapterMutation,
	InvitationRecipient,
	InvitationTokenProtector,
	SharingAuditEvent,
	SharingClock,
	SharingIdGenerator,
	SharingInvitation,
	SharingMutationResult,
	SharingResourceConfiguration,
	TenantContext,
	TenantIdentityAdapter,
	TenantPrincipal,
} from "./types.js";

type CommandOf<TKind extends CapturedSharingCommand["kind"]> = Extract<
	CapturedSharingCommand,
	{ readonly kind: TKind }
>;
type InvalidMutation = Extract<SharingMutationResult, { readonly ok: false }>;

/** Local to one execution. Never retain the attempt's authorization or mutable dates. */
export interface InvitationCandidate {
	credentials?: { readonly id: string; readonly token: string; readonly digest: string };
}

export interface PreparedMutation {
	readonly ok: true;
	readonly mutation: AdapterMutation;
	readonly now: Date;
	readonly invitation?: { readonly id: string; readonly token: string };
	/** A grant or role change whose resolved target is a group principal. */
	readonly targetGroup?: true;
	readonly recipientLiveEnds?: readonly number[];
	/**
	 * The stored invitation behind a first consumption, whose creator's authority is rechecked at
	 * acceptance. Absent for a retry of an already consumed invitation, which only the adapter's
	 * idempotency replay can complete.
	 */
	readonly acceptance?: {
		readonly createdBy: ResourceRef;
		readonly role: string;
		readonly membershipEnd: number;
	};
	/**
	 * Membership-bound runtimes only: the stored parties a prepared invitation effect depends on.
	 * The creator of a consumed invitation (a negative witness once consumed), and the issuer and
	 * recipient of a revoked one (negative witnesses).
	 */
	readonly boundParties?: {
		readonly creator?: { readonly subject: ResourceRef; readonly positive: boolean };
		readonly issuer?: ResourceRef;
		readonly recipient?: ResourceRef;
	};
}

type RevisionCheck = () => Promise<SharingMutationResult | undefined>;

type PreparationResult = PreparedMutation | InvalidMutation;

/**
 * The I/O the ordinary preparation performs. An enrolled writer passes its transaction-bound ports
 * (fenced local projections, locked rows); the SAME planner code runs either way.
 */
export interface PreparationPorts {
	readonly resolvePrincipal: (
		context: TenantContext,
		subject: ResourceRef,
	) => Promise<TenantPrincipal | undefined>;
	readonly readInvitation: (input: {
		readonly configuration: SharingResourceConfiguration;
		readonly tenantId: string;
		readonly resourceId: string;
		readonly invitationId: string;
	}) => Promise<SharingInvitation | undefined>;
	readonly matchesInvitationRecipient: (input: {
		readonly tenantId: string;
		readonly principal: TenantPrincipal;
		readonly recipient: InvitationRecipient;
	}) => Promise<boolean>;
}

interface MutationPreparationOptions {
	readonly invitationTokens: InvitationTokenProtector;
	readonly identity: TenantIdentityAdapter;
	readonly clock: SharingClock;
	readonly ids: SharingIdGenerator;
	readonly maxInvitationTtlMs: number;
	readonly resolvePrincipal: (
		context: TenantContext,
		subject: ResourceRef,
	) => Promise<TenantPrincipal | undefined>;
}

export function invalidMutation(code: InvalidMutation["code"]): InvalidMutation {
	return Object.freeze({ ok: false, code });
}

// Only loss of recipient eligibility permits replay after a FORBIDDEN preparation.
export const ineligibleInvitationRecipient = invalidMutation("FORBIDDEN");

function validInvitationForAcceptance(
	invitation: SharingInvitation,
	invitationId: string,
): boolean {
	return (
		!!invitation &&
		validOpaqueId(invitation.id) &&
		invitation.id === invitationId &&
		parseInvitationRecipient(invitation.recipient) !== undefined &&
		typeof invitation.tokenDigest === "string" &&
		invitation.tokenDigest.length > 0 &&
		invitation.tokenDigest.length <= 512 &&
		invitation.expiresAt instanceof Date &&
		Number.isFinite(invitation.expiresAt.getTime()) &&
		(invitation.membershipExpiresAt === undefined ||
			(invitation.membershipExpiresAt instanceof Date &&
				invitation.membershipExpiresAt.getTime() > invitation.expiresAt.getTime())) &&
		parseRecipientSubject(invitation.createdBy) !== undefined
	);
}

/**
 * The adapter mutation of a grant or role change, carrying its membership expiry. A grant's
 * absent expiry is a permanent membership; a role change's absent expiry keeps the stored one,
 * and its `null` clears it.
 */
function memberRoleMutation(
	command: CommandOf<"grantRole" | "changeRole">,
	subject: ResourceRef,
): AdapterMutation {
	const { role, expiresAt } = command;
	if (command.kind === "grantRole") {
		return {
			kind: "grantRole",
			subject,
			role,
			...(typeof expiresAt === "number" ? { expiresAt: new Date(expiresAt) } : {}),
		};
	}
	return {
		kind: "changeRole",
		subject,
		role,
		...(expiresAt === undefined
			? {}
			: { expiresAt: expiresAt === null ? null : new Date(expiresAt) }),
	};
}

/** Resolve and canonicalize targets whose eligibility is part of the mutation preflight. */
function createTargetMutationPreparation() {
	async function memberRole(
		command: CommandOf<"grantRole" | "changeRole">,
		context: TenantContext,
		now: Date,
		ports: Pick<PreparationPorts, "resolvePrincipal">,
	): Promise<PreparationResult> {
		// A membership expiry must lie in the future. It is judged against the attempt's clock
		// reading before the target is resolved, so a refused expiry calls no identity callback.
		const expiresAt = command.expiresAt;
		if (typeof expiresAt === "number" && !(expiresAt > now.getTime())) {
			return invalidMutation("MEMBERSHIP_EXPIRY_INVALID");
		}
		const target = await ports.resolvePrincipal(context, command.subject);
		if (!target) return invalidMutation("NOT_TENANT_MEMBER");
		return {
			ok: true,
			now,
			mutation: memberRoleMutation(command, target.subject),
			...(target.group === true ? { targetGroup: true } : {}),
		};
	}

	async function transferOwnership(
		command: CommandOf<"transferOwnership">,
		context: TenantContext,
		now: Date,
		ports: Pick<PreparationPorts, "resolvePrincipal">,
	): Promise<PreparationResult> {
		const target = await ports.resolvePrincipal(context, command.to);
		if (!target) return invalidMutation("NOT_TENANT_MEMBER");
		// A group principal can hold memberships but never ownership.
		if (target.group === true) return invalidMutation("GROUP_CANNOT_OWN");
		return {
			ok: true,
			now,
			mutation: {
				kind: "transferOwnership",
				to: target.subject,
				...(command.formerOwnerRole ? { formerOwnerRole: command.formerOwnerRole } : {}),
			},
		};
	}

	return Object.freeze({ memberRole, transferOwnership });
}

function prepareDirectMutation(
	command: CommandOf<"revokeMember" | "revokeInvitation">,
	principal: TenantPrincipal,
	now: Date,
): PreparedMutation {
	if (command.kind === "revokeMember") {
		return { ok: true, now, mutation: { kind: "revokeMember", subject: command.subject } };
	}
	return {
		ok: true,
		now,
		mutation: {
			kind: "revokeInvitation",
			invitationId: command.invitationId,
			revokedAt: now,
			revokedBy: principal.subject,
		},
	};
}

/** Prepare command effects after authorization. Storage still owns the atomic commit and fences. */
export function createMutationPreparation(options: MutationPreparationOptions) {
	const targetMutations = createTargetMutationPreparation();
	const generic: PreparationPorts = Object.freeze({
		resolvePrincipal: options.resolvePrincipal,
		readInvitation: ({ configuration, tenantId, resourceId, invitationId }) =>
			configuration.adapter.readInvitation({ tenantId, resourceId, invitationId }),
		matchesInvitationRecipient: (input) => options.identity.matchesInvitationRecipient(input),
	} satisfies PreparationPorts);
	async function acceptInvitation(
		command: CommandOf<"acceptInvitation">,
		context: TenantContext,
		principal: TenantPrincipal,
		configuration: SharingResourceConfiguration,
		now: Date,
		ports: PreparationPorts,
		checkRevision: RevisionCheck,
	): Promise<PreparationResult | SharingMutationResult> {
		const parsed = parseInvitationToken(command.token);
		if (!parsed) return invalidMutation("INVITATION_UNAVAILABLE");
		// Digest before the read so a missing invitation and a wrong secret take the same work.
		const digest = options.invitationTokens.digest(parsed.secret);
		const invitation = await ports.readInvitation({
			configuration,
			tenantId: context.tenantId,
			resourceId: command.resource.id,
			invitationId: parsed.invitationId,
		});
		// Prove possession of the secret before any other outcome. An invitation ID alone must not
		// reveal whether the invitation exists, has expired, was revoked, or was created by the caller.
		if (
			!invitation ||
			!validInvitationForAcceptance(invitation, parsed.invitationId) ||
			!constantTimeEqual(digest, invitation.tokenDigest)
		) {
			return invalidMutation("INVITATION_UNAVAILABLE");
		}
		if (invitation.revokedAt || !Object.hasOwn(configuration.memberRoles, invitation.role)) {
			return invalidMutation("INVITATION_UNAVAILABLE");
		}
		const recipient = parseInvitationRecipient(invitation.recipient);
		if (!recipient) return invalidMutation("INVITATION_UNAVAILABLE");
		if (boundInvocationActive() && recipient.type === "email")
			throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "emailInvitation");
		if (sameRef(invitation.createdBy, principal.subject)) return invalidMutation("SELF_PROMOTION");
		// The already-consumed fast path compares consumedBy with principal.subject only, on purpose.
		// An invitation accepted on a team's behalf records the team as consumedBy, so a retry never
		// takes this path: it goes through matchInvitationRecipient (the actor must still be in the
		// team) and then the adapter's idempotency replay.
		// A versioned instance replays a committed key
		// before this point (§6.10 of the custom-roles spec), so there a team-on-behalf retry answers
		// ALREADY_APPLIED even after the actor left the team; a plain instance still reaches
		// matchInvitationRecipient and fails closed.
		if (
			invitation.consumedAt &&
			invitation.consumedBy &&
			sameRef(invitation.consumedBy, principal.subject)
		) {
			const precondition = await checkRevision();
			if (precondition) {
				// Preserve committed replay of this exact command; a fresh key with a stale revision
				// cannot accept an already-consumed invitation and must not learn revision status.
				return precondition.ok || precondition.code === "CONFLICT"
					? precondition
					: invalidMutation("INVITATION_UNAVAILABLE");
			}
			return preparedConsumeInvitation(invitation, digest, recipient, principal.subject, now);
		}
		if (!invitation.consumedAt && invitation.expiresAt.getTime() <= now.getTime()) {
			return invalidMutation("INVITATION_EXPIRED");
		}
		const matched = await matchInvitationRecipient(
			invitation,
			recipient,
			digest,
			context,
			principal,
			now,
			ports,
		);
		if (!matched.ok) return matched;
		// For an already-consumed invitation (team-on-behalf retry), preserve committed replay and
		// hide revision status from fresh keys. For a first acceptance, execution checks revision
		// after verifying that the invitation's creator still holds authority to issue it.
		if (invitation.consumedAt) {
			const precondition = await checkRevision();
			if (precondition) {
				return precondition.ok || precondition.code === "CONFLICT"
					? precondition
					: invalidMutation("INVITATION_UNAVAILABLE");
			}
		}
		return matched;
	}

	function preparedConsumeInvitation(
		invitation: SharingInvitation,
		tokenDigest: string,
		recipient: InvitationRecipient,
		subject: ResourceRef,
		now: Date,
	): PreparationResult {
		// A first consumption carries its creator, whose authority execution rechecks. The creator
		// was validated with the invitation, so a missing one here only fails closed. A bound runtime
		// always carries the creator: a positive participant on first consumption, an exact inactive
		// witness of an already consumed invitation.
		const createdBy = parseRecipientSubject(invitation.createdBy);
		const bound = boundInvocationActive();
		if ((bound || !invitation.consumedAt) && !createdBy)
			return invalidMutation("INVITATION_UNAVAILABLE");
		return {
			ok: true,
			now,
			mutation: {
				kind: "consumeInvitation",
				invitationId: invitation.id,
				tokenDigest,
				recipient,
				subject,
				consumedAt: now,
			},
			...(bound && createdBy
				? {
						boundParties: Object.freeze({
							creator: Object.freeze({ subject: createdBy, positive: !invitation.consumedAt }),
						}),
					}
				: {}),
			...(invitation.consumedAt || !createdBy
				? {}
				: {
						acceptance: Object.freeze({
							createdBy,
							role: invitation.role,
							membershipEnd:
								invitation.membershipExpiresAt === undefined
									? Infinity
									: invitation.membershipExpiresAt.getTime(),
						}),
					}),
		};
	}

	async function matchInvitationRecipient(
		invitation: SharingInvitation,
		recipient: InvitationRecipient,
		digest: string,
		context: TenantContext,
		principal: TenantPrincipal,
		now: Date,
		ports: PreparationPorts,
	): Promise<PreparationResult> {
		const matches = await ports.matchesInvitationRecipient({
			tenantId: context.tenantId,
			principal,
			recipient,
		});
		if (!matches) return invalidMutation("INVITATION_RECIPIENT_MISMATCH");
		// The flat recipient callback can span the token deadline. Fence freshness separately
		// from the authorization instant; the enrolled writer supplies its own transaction seal.
		if (
			ports === generic &&
			!invitation.consumedAt &&
			!(options.clock.now().getTime() < invitation.expiresAt.getTime())
		)
			return invalidMutation("INVITATION_EXPIRED");
		// An invitation addressed to one of the accepting member's current groups is accepted on the
		// group's behalf: the membership belongs to the group, so every current member inherits it.
		const recipientGroup =
			recipient.type === "subject"
				? (principal.groups ?? []).find((group) => sameRef(group, recipient.subject))
				: undefined;

		if (
			!Number.isFinite(now.getTime()) ||
			(!invitation.consumedAt && invitation.expiresAt.getTime() <= now.getTime())
		) {
			return invalidMutation("INVITATION_EXPIRED");
		}
		return preparedConsumeInvitation(
			invitation,
			digest,
			recipient,
			recipientGroup ?? principal.subject,
			now,
		);
	}

	function issueInvitation(
		command: CommandOf<"issueInvitation">,
		principal: TenantPrincipal,
		now: Date,
		preview = false,
		candidate: InvitationCandidate = {},
	): PreparationResult {
		const recipient = command.recipient;
		if (recipient.type === "subject" && sameRef(recipient.subject, principal.subject)) {
			return invalidMutation("SELF_PROMOTION");
		}
		const expiresAt = command.expiresAt;
		if (
			!Number.isFinite(expiresAt) ||
			expiresAt <= now.getTime() ||
			expiresAt - now.getTime() > options.maxInvitationTtlMs
		) {
			return invalidMutation("INVITATION_EXPIRED");
		}
		// The accepted membership must outlive the invitation: one whose membership would already be
		// over by the time the invitation lapses is refused, so acceptance never creates a dead row.
		const membershipExpiresAt = command.membershipExpiresAt;
		if (membershipExpiresAt !== undefined && !(membershipExpiresAt > expiresAt)) {
			return invalidMutation("MEMBERSHIP_EXPIRY_INVALID");
		}
		if (preview) {
			// A preview validates exactly as above and stops: it must not allocate or publish an
			// invitation token or ID, so neither generator is called. The placeholder mutation is
			// discarded by the preview gate and never reaches an adapter.
			const placeholder: SharingInvitation = Object.freeze({
				id: "preview-invitation",
				recipient,
				role: command.role,
				tokenDigest: "preview",
				expiresAt: new Date(expiresAt),
				createdAt: now,
				createdBy: principal.subject,
				...(membershipExpiresAt === undefined
					? {}
					: { membershipExpiresAt: new Date(membershipExpiresAt) }),
			});
			return { ok: true, now, mutation: { kind: "issueInvitation", invitation: placeholder } };
		}
		if (!candidate.credentials) {
			const { secret, digest } = options.invitationTokens.issue();
			const id = options.ids.next();
			assertTokenSafeInvitationId(id);
			candidate.credentials = Object.freeze({
				id,
				token: formatInvitationToken(id, secret),
				digest,
			});
		}
		const { id, token, digest } = candidate.credentials;
		const invitation: SharingInvitation = Object.freeze({
			id,
			recipient,
			role: command.role,
			tokenDigest: digest,
			expiresAt: new Date(expiresAt),
			createdAt: now,
			createdBy: principal.subject,
			...(membershipExpiresAt === undefined
				? {}
				: { membershipExpiresAt: new Date(membershipExpiresAt) }),
		});
		return {
			ok: true,
			now,
			mutation: { kind: "issueInvitation", invitation },
			invitation: Object.freeze({ id, token }),
		};
	}

	/**
	 * A membership-bound revocation carries the stored invitation's immutable parties, read under
	 * the attempt: its issuer and subject recipient as exact inactive witnesses. An email recipient
	 * is refused; a stored row without a well-formed creator fails closed. A missing invitation
	 * keeps the ordinary outcome, with the invitation ID still pinned.
	 */
	async function boundRevokeInvitation(
		command: CommandOf<"revokeInvitation">,
		context: TenantContext,
		principal: TenantPrincipal,
		configuration: SharingResourceConfiguration,
		now: Date,
		ports: PreparationPorts,
	): Promise<PreparationResult> {
		const prepared = prepareDirectMutation(command, principal, now);
		const invitation = await ports.readInvitation({
			configuration,
			tenantId: context.tenantId,
			resourceId: command.resource.id,
			invitationId: command.invitationId,
		});
		if (invitation === undefined) return prepared;
		return {
			...prepared,
			boundParties: boundInvitationParties(invitation, command.invitationId),
		};
	}

	return async function prepareMutation(
		command: CapturedSharingCommand,
		context: TenantContext,
		principal: TenantPrincipal,
		configuration: SharingResourceConfiguration,
		now: Date,
		/** An enrolled writer's transaction-bound ports; the ordinary I/O otherwise. */
		bound: PreparationPorts | undefined,
		checkRevision: RevisionCheck,
		/** Preview only: validate an `issueInvitation` without allocating its token or ID. */
		preview = false,
		candidate?: InvitationCandidate,
	): Promise<PreparationResult | SharingMutationResult> {
		const ports = bound ?? generic;
		switch (command.kind) {
			case "acceptInvitation":
				return acceptInvitation(
					command,
					context,
					principal,
					configuration,
					now,
					ports,
					checkRevision,
				);
			case "grantRole":
			case "changeRole":
				return targetMutations.memberRole(command, context, now, ports);
			case "transferOwnership":
				return targetMutations.transferOwnership(command, context, now, ports);
			case "issueInvitation":
				if (readAdapterCapabilities(configuration.adapter)?.requiresEligibleUserInvitation) {
					const { recipient } = command;
					if (recipient.type !== "subject" || recipient.subject.type !== "user")
						return invalidMutation("FORBIDDEN");
					const target = await ports.resolvePrincipal(context, recipient.subject);
					if (!target || target.group === true) return ineligibleInvitationRecipient;
					if (preview) {
						const sealed = sealPrincipalFactExpiries(target, createFactExpiryObservation());
						const recipientLiveEnds = [
							...(target.assignmentExpiries ?? []),
							...(observedFactExpiries(sealed.principal) ?? []),
						].filter(
							(end): end is number => end != null && validEpochMs(end) && end > now.getTime(),
						);
						const prepared = issueInvitation(command, principal, now, preview, candidate);
						return prepared.ok ? { ...prepared, recipientLiveEnds } : prepared;
					}
				}
				return issueInvitation(command, principal, now, preview, candidate);
			case "leave":
				// Keep the storage operation (including its governance gate) a member removal.
				return { ok: true, now, mutation: { kind: "revokeMember", subject: context.actor } };
			case "revokeInvitation":
				if (!preview && boundInvocationActive())
					return boundRevokeInvitation(command, context, principal, configuration, now, ports);
				return prepareDirectMutation(command, principal, now);
			case "revokeMember":
				return prepareDirectMutation(command, principal, now);
		}
	};
}

export function mutationSubject(mutation: AdapterMutation): ResourceRef | undefined {
	if ("subject" in mutation) return mutation.subject;
	if (mutation.kind === "transferOwnership") return mutation.to;
	return undefined;
}

function auditDetails(
	mutation: AdapterMutation,
): Pick<SharingAuditEvent, "action" | "subject" | "invitationId"> {
	switch (mutation.kind) {
		case "grantRole":
			return { action: "member.granted", subject: mutation.subject };
		case "changeRole":
			return { action: "member.role_changed", subject: mutation.subject };
		case "revokeMember":
			return { action: "member.revoked", subject: mutation.subject };
		case "transferOwnership":
			return { action: "ownership.transferred", subject: mutation.to };
		case "issueInvitation":
			return { action: "invitation.issued", invitationId: mutation.invitation.id };
		case "consumeInvitation":
			return {
				action: "invitation.consumed",
				subject: mutation.subject,
				invitationId: mutation.invitationId,
			};
		case "revokeInvitation":
			return { action: "invitation.revoked", invitationId: mutation.invitationId };
	}
}

export function mutationAuditEvent(
	id: string,
	context: TenantContext,
	command: CapturedSharingCommand,
	principal: TenantPrincipal,
	prepared: PreparedMutation,
): SharingAuditEvent {
	const details =
		command.kind === "leave"
			? { action: "member.left" as const, subject: context.actor }
			: auditDetails(prepared.mutation);
	const lineageFact = principal.authorizationFacts?.find(
		(fact) => fact.type === GROUP_LINEAGE_FACT_TYPE && fact.group === undefined,
	);
	const invitation =
		details.action === "invitation.issued" || details.action === "invitation.consumed";
	const invitedGroup =
		invitation && lineageFact
			? command.kind === "issueInvitation" && command.recipient.type === "subject"
				? command.recipient.subject
				: prepared.mutation.kind === "consumeInvitation"
					? prepared.mutation.subject
					: undefined
			: undefined;
	const contributors =
		invitedGroup && lineageFact && invitedGroup.type === lineageFact.values.groupType
			? contributingDirectEncoding(lineageFact, invitedGroup)
			: undefined;
	const lineageDirect =
		invitation && contributors !== undefined
			? contributors
			: invitation &&
				  typeof lineageFact?.values.direct === "string" &&
				  (invitedGroup === undefined || invitedGroup.type !== lineageFact.values.groupType)
				? lineageFact.values.direct
				: undefined;
	const lineageWitness =
		invitation && typeof lineageFact?.values.lineage === "string"
			? lineageFact.values.lineage
			: undefined;
	return Object.freeze({
		id,
		tenantId: context.tenantId,
		resourceType: command.resource.type,
		resourceId: command.resource.id,
		actor: principal.subject,
		// Detached from `prepared.now`: mutating that `Date` (or a mutation
		// timestamp aliasing it) cannot move the audit instant.
		occurredAt: new Date(prepared.now.getTime()),
		idempotencyKey: command.idempotencyKey,
		...details,
		...(lineageDirect === undefined ? {} : { lineageDirect }),
		...(lineageWitness === undefined ? {} : { lineageWitness }),
	});
}

/** A membership-bound participant vector, or the uniform refusal of an unsupported shape. */
export type BoundMutationPlan =
	| {
			readonly participants: readonly MembershipParticipant[];
			readonly invitationId?: string;
	  }
	| "refused";

function participant(
	role: MembershipParticipant["role"],
	subject: ResourceRef,
	positive = true,
): MembershipParticipant {
	return Object.freeze({
		role,
		subject: Object.freeze({ type: subject.type, id: subject.id }),
		positive,
	});
}

/** Capture the same stored revocation witnesses for execution and both preview brackets. */
export function boundInvitationParties(invitation: SharingInvitation, invitationId: string) {
	const issuer = parseRecipientSubject(invitation.createdBy);
	const recipient = parseInvitationRecipient(invitation.recipient);
	if (!issuer || !recipient || invitation.id !== invitationId)
		throw new MembershipBridgeError("EVIDENCE_MISSING", "invitation parties");
	if (recipient.type !== "subject")
		throw new MembershipBridgeError("UNSUPPORTED_ROUTE", "emailInvitation");
	return Object.freeze({ issuer, recipient: recipient.subject });
}

/**
 * The complete role-labelled participant vector of one prepared mutation on a membership-bound
 * runtime: the actor always, plus every party the effect depends on. `mutationSubject()` misses the
 * nested issue recipient and the old owner, so this is a separate extractor. Positive participants
 * must be currently eligible; a removed member is an exact inactive witness only. Email recipients,
 * a prepared subject that differs from the command, self-issue and a foreign creator are refused.
 */
export function boundMutationPlan(input: {
	readonly command: CapturedSharingCommand;
	readonly actor: ResourceRef;
	readonly owner: ResourceRef;
	readonly mutation: AdapterMutation;
	/** The stored creator of a consumed invitation; positive on first acceptance. */
	readonly creator?: ResourceRef | undefined;
	/** Whether the creator is a positive participant (first acceptance); default `true`. */
	readonly creatorPositive?: boolean | undefined;
	/** A revoked invitation's stored issuer and subject recipient: inactive witnesses. */
	readonly invitationParties?:
		| { readonly issuer?: ResourceRef; readonly recipient?: ResourceRef }
		| undefined;
}): BoundMutationPlan {
	const { command, actor, owner, mutation } = input;
	const parties: MembershipParticipant[] = [participant("actor", actor)];
	switch (mutation.kind) {
		case "grantRole":
		case "changeRole":
			if (command.kind !== mutation.kind || !sameRef(command.subject, mutation.subject))
				return "refused";
			parties.push(participant("target", mutation.subject));
			break;
		case "revokeMember":
			if (
				command.kind === "leave"
					? !sameRef(mutation.subject, actor)
					: command.kind !== "revokeMember" || !sameRef(command.subject, mutation.subject)
			)
				return "refused";
			parties.push(participant("removedMember", mutation.subject, false));
			break;
		case "transferOwnership":
			parties.push(participant("formerOwner", owner), participant("destination", mutation.to));
			break;
		case "issueInvitation": {
			const recipient = mutation.invitation.recipient;
			if (
				command.kind !== "issueInvitation" ||
				recipient.type !== "subject" ||
				command.recipient.type !== "subject" ||
				!sameRef(recipient.subject, command.recipient.subject) ||
				sameRef(recipient.subject, actor) ||
				!sameRef(mutation.invitation.createdBy, actor)
			)
				return "refused";
			parties.push(participant("issuer", actor), participant("recipient", recipient.subject));
			return Object.freeze({
				participants: Object.freeze(parties),
				invitationId: mutation.invitation.id,
			});
		}
		case "consumeInvitation": {
			const recipient = mutation.recipient;
			if (
				recipient.type !== "subject" ||
				!sameRef(recipient.subject, actor) ||
				!sameRef(mutation.subject, actor)
			)
				return "refused";
			parties.push(participant("acceptor", actor), participant("recipient", recipient.subject));
			if (input.creator) {
				if (sameRef(input.creator, actor)) return "refused";
				parties.push(participant("creator", input.creator, input.creatorPositive !== false));
			}
			return Object.freeze({
				participants: Object.freeze(parties),
				invitationId: mutation.invitationId,
			});
		}
		case "revokeInvitation": {
			if (command.kind !== "revokeInvitation" || command.invitationId !== mutation.invitationId)
				return "refused";
			const stored = input.invitationParties;
			if (stored?.issuer) parties.push(participant("issuer", stored.issuer, false));
			if (stored?.recipient) parties.push(participant("recipient", stored.recipient, false));
			return Object.freeze({
				participants: Object.freeze(parties),
				invitationId: mutation.invitationId,
			});
		}
	}
	return Object.freeze({ participants: Object.freeze(parties) });
}

/**
 * The participants a captured command names before anything is read: the actor and the command's
 * own subject, destination or subject recipient. Sealed at the start of every attempt (replay and
 * preflight routes), then replaced by `boundMutationPlan` once the prepared effect is known.
 */
export function boundCommandParticipants(
	command: CapturedSharingCommand,
	actor: ResourceRef,
): readonly MembershipParticipant[] {
	const parties: MembershipParticipant[] = [participant("actor", actor)];
	if (command.kind === "grantRole" || command.kind === "changeRole")
		parties.push(participant("target", command.subject));
	else if (command.kind === "revokeMember")
		parties.push(participant("removedMember", command.subject, false));
	else if (command.kind === "leave") parties.push(participant("removedMember", actor, false));
	else if (command.kind === "transferOwnership")
		parties.push(participant("destination", command.to));
	else if (command.kind === "issueInvitation" && command.recipient.type === "subject")
		parties.push(participant("recipient", command.recipient.subject));
	return Object.freeze(parties);
}

/**
 * The opening plan of a captured command: its participants and, for an invitation revocation, the
 * invitation ID, pinned from the first bracket on.
 */
export function boundCommandPlan(
	command: CapturedSharingCommand,
	actor: ResourceRef,
): {
	readonly participants: readonly MembershipParticipant[];
	readonly invitationId?: string;
	readonly resource: ResourceRef;
	readonly idempotencyKey: string;
} {
	return Object.freeze({
		resource: command.resource,
		idempotencyKey: command.idempotencyKey,
		participants: boundCommandParticipants(command, actor),
		...(command.kind === "revokeInvitation" ? { invitationId: command.invitationId } : {}),
	});
}

/**
 * The participant vector of a controlled lifecycle operation (initialization, deletion, move): the
 * actor and the owner, even when equal, plus every other required subject, all positive.
 */
export function boundLifecycleParticipants(input: {
	readonly actor: ResourceRef;
	readonly owner: ResourceRef;
	readonly required?: readonly ResourceRef[];
}): readonly MembershipParticipant[] {
	return Object.freeze([
		participant("actor", input.actor),
		participant("owner", input.owner),
		...(input.required ?? []).map((subject) => participant("subject", subject)),
	]);
}
