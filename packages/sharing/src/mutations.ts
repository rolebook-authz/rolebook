import type { ResourceRef } from "@rolebook/core";
import {
	type CapturedSharingCommand,
	parseInvitationRecipient,
	parseRecipientSubject,
	validOpaqueId,
} from "./commands.js";
import { contributingDirectEncoding, GROUP_LINEAGE_FACT_TYPE } from "./group-graph-facts.js";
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

export interface PreparedMutation {
	readonly ok: true;
	readonly mutation: AdapterMutation;
	readonly now: Date;
	readonly invitation?: { readonly id: string; readonly token: string };
	/** A grant or role change whose resolved target is a group principal. */
	readonly targetGroup?: true;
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
): PreparationResult {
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
		// was validated with the invitation, so a missing one here only fails closed.
		const createdBy = parseRecipientSubject(invitation.createdBy);
		if (!invitation.consumedAt && !createdBy) return invalidMutation("INVITATION_UNAVAILABLE");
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
		const token = options.invitationTokens.issue();
		const id = options.ids.next();
		assertTokenSafeInvitationId(id);
		const invitation: SharingInvitation = Object.freeze({
			id,
			recipient,
			role: command.role,
			tokenDigest: token.digest,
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
			invitation: Object.freeze({ id, token: formatInvitationToken(id, token.secret) }),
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
				return issueInvitation(command, principal, now, preview);
			case "leave":
				// Keep the storage operation (including its governance gate) a member removal.
				return { ok: true, now, mutation: { kind: "revokeMember", subject: context.actor } };
			case "revokeMember":
			case "revokeInvitation":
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
