import type {
	AdapterMutation,
	ApplyMutationRequest,
	SharingAuditEvent,
	SharingInvitation,
} from "@rolebook/sharing";

/**
 * A copy of a valid `Date`, also one of another realm. Drivers disagree on anything else, so nothing
 * else reaches one. The time is the one the `Date` holds, whatever its own `getTime` answers.
 */
export function validDate(value: unknown): Date {
	let milliseconds = Number.NaN;
	try {
		milliseconds = Date.prototype.getTime.call(value);
	} catch {
		// Not a `Date`: refused below.
	}
	if (!Number.isFinite(milliseconds)) throw new RangeError("Expected a valid Date");
	return new Date(milliseconds);
}

/** `undefined` for an absent date. `null` is refused, as any other value that is not a `Date`. */
function optionalDate(value: unknown): Date | undefined {
	return value === undefined ? undefined : validDate(value);
}

/** Every field of `T`, optional ones included, so a field added to the type must be read here too. */
type EveryField<T> = { readonly [K in keyof Required<T>]: T[K] | undefined };

/** The fields that have a value. An `undefined` one is left out, as if the caller had not set it. */
function present<T extends object>(fields: EveryField<T>): T {
	return Object.fromEntries(
		Object.entries(fields).filter(([, value]) => value !== undefined),
	) as unknown as T;
}

function requireObject(value: unknown, name: string): void {
	if (value === null || typeof value !== "object") throw new TypeError(`Expected ${name}`);
}

/**
 * A copy of the request in which every date is a copy too, taken before the store reads anything. A
 * date that is not a valid `Date` is refused: the type says so already, but a caller without types
 * can pass text, which each store would read in its own way. Each property is read once, so the
 * dates checked here are the dates stored, whatever the caller does with its request afterwards.
 * They are read by name because a spread leaves out inherited and non-enumerable properties, and
 * with them an expiry or a fence. An absent optional date keeps its meaning, and `null` is only
 * `changeRole`'s "never expires". The memory, PostgreSQL and SQLite stores apply the same rule.
 */
export function captureMutationDates(request: ApplyMutationRequest): ApplyMutationRequest {
	requireObject(request, "a mutation request");
	return present<ApplyMutationRequest>({
		tenantId: request.tenantId,
		resourceId: request.resourceId,
		expectedResourceVersion: request.expectedResourceVersion,
		expectedSharingRevision: request.expectedSharingRevision,
		actor: request.actor,
		requiredEligibleSubjects: request.requiredEligibleSubjects,
		requiredAuthorizationFacts: request.requiredAuthorizationFacts,
		mutation: captureMutation(request.mutation),
		audit: captureAudit(request.audit),
		idempotencyKey: request.idempotencyKey,
		idempotencyFingerprint: request.idempotencyFingerprint,
		expectedPolicy: request.expectedPolicy,
		policyVersion: request.policyVersion,
		reliedAuthorityExpiries: request.reliedAuthorityExpiries,
	});
}

function captureAudit(audit: SharingAuditEvent): SharingAuditEvent {
	requireObject(audit, "an audit event");
	return present<SharingAuditEvent>({
		source: audit.source,
		planDigest: audit.planDigest,
		id: audit.id,
		tenantId: audit.tenantId,
		resourceType: audit.resourceType,
		resourceId: audit.resourceId,
		actor: audit.actor,
		action: audit.action,
		subject: audit.subject,
		invitationId: audit.invitationId,
		fromTenantId: audit.fromTenantId,
		toTenantId: audit.toTenantId,
		occurredAt: validDate(audit.occurredAt),
		idempotencyKey: audit.idempotencyKey,
		lineageDirect: audit.lineageDirect,
		lineageWitness: audit.lineageWitness,
	});
}

type MutationOf<K extends AdapterMutation["kind"]> = Extract<AdapterMutation, { readonly kind: K }>;

function captureMutation(mutation: AdapterMutation): AdapterMutation {
	requireObject(mutation, "a mutation");
	const { kind } = mutation;
	switch (kind) {
		case "grantRole":
			return present<MutationOf<"grantRole">>({
				kind,
				subject: mutation.subject,
				role: mutation.role,
				expiresAt: optionalDate(mutation.expiresAt),
			});
		case "changeRole": {
			const { expiresAt } = mutation;
			return present<MutationOf<"changeRole">>({
				kind,
				subject: mutation.subject,
				role: mutation.role,
				expiresAt: expiresAt === null ? null : optionalDate(expiresAt),
			});
		}
		case "revokeMember":
			return present<MutationOf<"revokeMember">>({ kind, subject: mutation.subject });
		case "transferOwnership":
			return present<MutationOf<"transferOwnership">>({
				kind,
				to: mutation.to,
				formerOwnerRole: mutation.formerOwnerRole,
			});
		case "issueInvitation":
			return { kind, invitation: captureInvitation(mutation.invitation) };
		case "consumeInvitation":
			return present<MutationOf<"consumeInvitation">>({
				kind,
				invitationId: mutation.invitationId,
				tokenDigest: mutation.tokenDigest,
				recipient: mutation.recipient,
				subject: mutation.subject,
				consumedAt: validDate(mutation.consumedAt),
			});
		case "revokeInvitation":
			return present<MutationOf<"revokeInvitation">>({
				kind,
				invitationId: mutation.invitationId,
				revokedAt: validDate(mutation.revokedAt),
				revokedBy: mutation.revokedBy,
			});
		default:
			// Its fields are unknown, and a store would record the audit event of a change it did not make.
			kind satisfies never;
			throw new TypeError("Unknown mutation kind");
	}
}

function captureInvitation(invitation: SharingInvitation): SharingInvitation {
	requireObject(invitation, "an invitation");
	return present<SharingInvitation>({
		id: invitation.id,
		recipient: invitation.recipient,
		role: invitation.role,
		tokenDigest: invitation.tokenDigest,
		expiresAt: validDate(invitation.expiresAt),
		createdAt: validDate(invitation.createdAt),
		createdBy: invitation.createdBy,
		consumedAt: optionalDate(invitation.consumedAt),
		consumedBy: invitation.consumedBy,
		revokedAt: optionalDate(invitation.revokedAt),
		revokedBy: invitation.revokedBy,
		membershipExpiresAt: optionalDate(invitation.membershipExpiresAt),
	});
}
