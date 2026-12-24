import type { ApplyMutationRequest } from "@rolebook/sharing";

/** A copy of a valid `Date`. Drivers disagree on anything else, so nothing else reaches one. */
export function validDate(value: unknown): Date {
	const milliseconds = value instanceof Date ? value.getTime() : Number.NaN;
	if (!Number.isFinite(milliseconds)) throw new RangeError("Expected a valid Date");
	return new Date(milliseconds);
}

/**
 * Refuse a mutation with a date that is not a valid `Date`, before the store reads anything. The
 * type says so already, but a caller without types can pass text, which each store would read in its
 * own way. An absent optional date keeps its meaning, and `null` is only `changeRole`'s "never
 * expires". The memory, PostgreSQL and SQLite stores apply the same rule.
 */
export function assertMutationDates({ mutation, audit }: ApplyMutationRequest): void {
	const optional = (value: unknown) => value === undefined || validDate(value);
	validDate(audit.occurredAt);
	switch (mutation.kind) {
		case "grantRole":
			optional(mutation.expiresAt);
			break;
		case "changeRole":
			if (mutation.expiresAt !== null) optional(mutation.expiresAt);
			break;
		case "issueInvitation": {
			const { invitation } = mutation;
			validDate(invitation.expiresAt);
			validDate(invitation.createdAt);
			optional(invitation.membershipExpiresAt);
			optional(invitation.consumedAt);
			optional(invitation.revokedAt);
			break;
		}
		case "consumeInvitation":
			validDate(mutation.consumedAt);
			break;
		case "revokeInvitation":
			validDate(mutation.revokedAt);
			break;
	}
}
