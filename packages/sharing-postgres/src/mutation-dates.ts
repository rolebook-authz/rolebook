import type { AdapterMutation, ApplyMutationRequest } from "@rolebook/sharing";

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

/**
 * A copy of the request in which every date is a copy too, taken before the store reads anything. A
 * date that is not a valid `Date` is refused: the type says so already, but a caller without types
 * can pass text, which each store would read in its own way. Each property is read once, so the
 * dates checked here are the dates stored, whatever the caller does with its request afterwards. An
 * absent optional date keeps its meaning, and `null` is only `changeRole`'s "never expires". The
 * memory, PostgreSQL and SQLite stores apply the same rule.
 */
export function captureMutationDates(request: ApplyMutationRequest): ApplyMutationRequest {
	const copy = { ...request };
	const audit = { ...copy.audit };
	return {
		...copy,
		audit: { ...audit, occurredAt: validDate(audit.occurredAt) },
		mutation: captureMutation(copy.mutation),
	};
}

function captureMutation(given: AdapterMutation): AdapterMutation {
	// Rest rather than spread: a missing mutation throws here instead of becoming an empty one.
	const { ...mutation } = given;
	switch (mutation.kind) {
		case "grantRole":
			return {
				...mutation,
				...(mutation.expiresAt === undefined ? {} : { expiresAt: validDate(mutation.expiresAt) }),
			};
		case "changeRole":
			return {
				...mutation,
				...(mutation.expiresAt === undefined || mutation.expiresAt === null
					? {}
					: { expiresAt: validDate(mutation.expiresAt) }),
			};
		case "issueInvitation": {
			const invitation = { ...mutation.invitation };
			const { membershipExpiresAt, consumedAt, revokedAt } = invitation;
			return {
				...mutation,
				invitation: {
					...invitation,
					expiresAt: validDate(invitation.expiresAt),
					createdAt: validDate(invitation.createdAt),
					...(membershipExpiresAt === undefined
						? {}
						: { membershipExpiresAt: validDate(membershipExpiresAt) }),
					...(consumedAt === undefined ? {} : { consumedAt: validDate(consumedAt) }),
					...(revokedAt === undefined ? {} : { revokedAt: validDate(revokedAt) }),
				},
			};
		}
		case "consumeInvitation":
			return { ...mutation, consumedAt: validDate(mutation.consumedAt) };
		case "revokeInvitation":
			return { ...mutation, revokedAt: validDate(mutation.revokedAt) };
		default:
			return mutation;
	}
}
