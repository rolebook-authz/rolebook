import type { ResourceRef } from "@rolebook/core";
import type {
	InvitationRecipientFenceInput,
	TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import { single } from "./rows.js";
import { type QualifiedIdentifier, quoteIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor, SqlRow } from "./sql.js";

/*
 * Every fence here matches identity rows in SQL and then verifies, in JavaScript, that the row it
 * found names exactly the identity requested. The SQL `=` compares with the identity column's own
 * type and collation, which the application chose: a `citext` column or a nondeterministic
 * (case-insensitive) collation also matches another spelling of the value, and a `uuid` or
 * `integer` column another input form of it. A membership reassigned from `bob` to the distinct
 * subject `BOB` after preflight would then still satisfy the fence for `bob`. So each fence selects
 * the columns it matched on as the database's text (`::text` keeps a text column's collation, which
 * is why the comparison is not made in SQL) and accepts the row only when every value is the exact
 * requested string; a different spelling, a second row, a `NULL`, or any non-string fails closed.
 * The identity adapter supplies the canonical spelling the database reports, so a value the
 * application would store differently (an upper-case uuid, a zero-padded integer) is not the
 * identity the row names.
 */

/** Whether `row` holds exactly `expected`, as a string, under `column`. */
function exactly(row: SqlRow, column: string, expected: string): boolean {
	return row[column] === expected;
}

export interface PostgresMembershipEligibilityDescriptor {
	/** Authoritative workspace-membership table, including an optional schema. */
	readonly table: QualifiedIdentifier;
	readonly tenantColumn: string;
	readonly subjectIdColumn: string;
	readonly subjectType?: string;
}

/**
 * What a strict listing page needs from the adapter's tenant eligibility authority: the answer at
 * the page's `evaluatedAt`, and every instant after which that answer could change on its own.
 */
export interface PostgresEligibilityEvidence {
	/** Only a literal `true` makes the subjects eligible. */
	readonly eligible: boolean;
	/**
	 * Every instant (ISO 8601 UTC, three or six fractional digits) at which a time-sensitive fact
	 * the answer used changes it: a membership or projection expiry, and equally the expiry of a
	 * refusing (deny-like) condition. Empty only when the answer depends on no time at all. The page
	 * seals all of them: one passing before the page is sealed refuses it.
	 */
	readonly expiryDependencies: readonly string[];
}

/**
 * The read-only equivalent of a `PostgresEligibilityFence`, for strict listing pages
 * (ROLEBOOK-33): the same authority's answer, read through `executor` (the page's SERIALIZABLE
 * READ ONLY transaction) without locking or writing anything, judged at `evaluatedAt` (never
 * another clock), with complete expiry evidence.
 */
export type PostgresEligibilityReader = (input: {
	readonly executor: ParameterizedSqlExecutor;
	readonly tenantId: string;
	readonly subjects: readonly ResourceRef[];
	readonly evaluatedAt: string;
}) => Promise<PostgresEligibilityEvidence>;

/** First-party fences and their read-only equivalents, by provenance (never by shape). */
const readOnlyTwins = new WeakMap<PostgresEligibilityFence, PostgresEligibilityReader>();

/** Internal: register `reader` as the read-only equivalent of the first-party `fence`. */
export function withReadOnlyEligibility(
	fence: PostgresEligibilityFence,
	reader: PostgresEligibilityReader,
): PostgresEligibilityFence {
	readOnlyTwins.set(fence, reader);
	return fence;
}

/** Internal: the read-only equivalent of a first-party fence, or `undefined`. */
export function readOnlyEligibilityOf(fence: unknown): PostgresEligibilityReader | undefined {
	return typeof fence === "function"
		? readOnlyTwins.get(fence as PostgresEligibilityFence)
		: undefined;
}

export type PostgresEligibilityFence = (input: {
	readonly executor: ParameterizedSqlExecutor;
	readonly tenantId: string;
	readonly subjects: readonly ResourceRef[];
	/**
	 * The subjects in `subjects` that would hold or keep ownership: the intended owner on
	 * initialization, the recipient of an ownership transfer, and the retained owner of a move.
	 * Absent for every other check. A team-aware fence must refuse any group principal listed here,
	 * so "teams never own" holds even when the adapter's `groupSubjectTypes` is misconfigured.
	 * Fences that do not know about groups may ignore it.
	 */
	readonly ownerCandidates?: readonly ResourceRef[];
}) => Promise<boolean>;

export interface PostgresWorkspaceRoleAuthorizationFactDescriptor extends PostgresMembershipEligibilityDescriptor {
	/** The provider-specific `TransactionalAuthorizationFact.type` emitted by the identity adapter. */
	readonly factType: string;
	/** Stable authoritative membership-row identifier carried in `fact.values.memberId`. */
	readonly memberIdColumn: string;
	/** Authoritative role label carried in `fact.values.role`. */
	readonly roleColumn: string;
}

/**
 * What an authorization-fact fence reports. `true` is the only success: every fact still holds.
 * `"conflict"` means the facts changed in a way the mutation must be authorized again for, such as
 * a team the actor joined after preflight: the mutation rolls back with nothing written, the adapter
 * returns `conflict`, and the sharing module resolves the principal again and retries. Anything else
 * fails closed as `identity_ineligible`.
 */
export type PostgresAuthorizationFactFenceResult = boolean | "conflict";

export type PostgresAuthorizationFactFence = (input: {
	readonly executor: ParameterizedSqlExecutor;
	readonly tenantId: string;
	readonly facts: readonly TransactionalAuthorizationFact[];
}) => Promise<PostgresAuthorizationFactFenceResult>;

/**
 * A database-local fence for an email invitation recipient. It runs inside the sharing
 * SERIALIZABLE transaction and must lock every mutable identity row it relies on. It cannot be
 * implemented safely by a remote identity API: use a subject invitation there instead.
 */
export type PostgresInvitationRecipientFence = (input: {
	readonly executor: ParameterizedSqlExecutor;
	readonly verification: InvitationRecipientFenceInput;
}) => Promise<boolean>;

export interface PostgresEmailInvitationRecipientFenceDescriptor {
	/** Authoritative tenant-membership table, including an optional schema. */
	readonly membershipTable: QualifiedIdentifier;
	readonly membershipTenantColumn: string;
	readonly membershipSubjectIdColumn: string;
	/** Authoritative identity-user table, including an optional schema. */
	readonly userTable: QualifiedIdentifier;
	readonly userIdColumn: string;
	readonly userEmailColumn: string;
	readonly userEmailVerifiedColumn: string;
	readonly subjectType?: string;
	/**
	 * `lower_trim` matches the Better Auth adapter default. Use `exact` only when the authoritative
	 * column and invitation recipient have already been normalized by the same trusted process.
	 */
	readonly emailNormalization?: "lower_trim" | "exact";
}

/**
 * Build a transaction-level membership fence. Each authoritative member row is locked FOR SHARE,
 * so a concurrent deletion or update (including a non-key userId change on an id-keyed table)
 * either commits first (the mutation fails) or waits until the already-authorized mutation commits.
 * The row must name exactly the requested tenant and subject (see the note at the top of this
 * module). Configure the table/columns to Better Auth's actual schema.
 */
export function createPostgresMembershipEligibilityFence(
	descriptor: PostgresMembershipEligibilityDescriptor,
): PostgresEligibilityFence {
	const table = quoteIdentifier(descriptor.table);
	const tenant = quoteIdentifier(descriptor.tenantColumn);
	const subjectId = quoteIdentifier(descriptor.subjectIdColumn);
	const subjectType = descriptor.subjectType ?? "user";
	const check = async (
		input: Parameters<PostgresEligibilityReader>[0] | Parameters<PostgresEligibilityFence>[0],
		lock: boolean,
	): Promise<boolean> => {
		for (const subject of input.subjects) {
			if (subject.type !== subjectType) return false;
			const result = await input.executor.query<SqlRow>(
				`SELECT ${tenant}::text AS tenant_id, ${subjectId}::text AS subject_id FROM ${table}
WHERE ${tenant} = $1 AND ${subjectId} = $2${lock ? " FOR SHARE" : ""}`,
				[input.tenantId, subject.id],
			);
			const row = single(result);
			if (
				!row ||
				!exactly(row, "tenant_id", input.tenantId) ||
				!exactly(row, "subject_id", subject.id)
			)
				return false;
		}
		return true;
	};
	// The same rows, unlocked, for a strict listing page's read-only snapshot. Row existence
	// depends on no time: the evidence has no expiry.
	return withReadOnlyEligibility(
		(input) => check(input, true),
		async (input) => ({ eligible: await check(input, false), expiryDependencies: [] }),
	);
}

/**
 * Revalidate workspace-role authority after taking a lock that conflicts with both member
 * deletion and role updates. Facts compare the exact tenant, subject, membership-row ID, and role,
 * each read back as the database's text and compared in JavaScript (see the note at the top of
 * this module).
 *
 * The lock is `FOR SHARE`: it conflicts with every `UPDATE` (a demotion or a member-ID rewrite,
 * key or not) and `DELETE` of the row, so either the change commits first (the fact fails) or it
 * waits until the authorized mutation commits. It does not conflict with another mutation's
 * `FOR SHARE` of the same row, which the membership eligibility fence has usually taken already in
 * this transaction: upgrading that share lock to `FOR UPDATE` here would make two concurrent
 * mutations by the same actor wait on each other's share lock and deadlock.
 */
export function createPostgresWorkspaceRoleAuthorizationFactFence(
	descriptor: PostgresWorkspaceRoleAuthorizationFactDescriptor,
): PostgresAuthorizationFactFence {
	const table = quoteIdentifier(descriptor.table);
	const tenant = quoteIdentifier(descriptor.tenantColumn);
	const subjectId = quoteIdentifier(descriptor.subjectIdColumn);
	const memberId = quoteIdentifier(descriptor.memberIdColumn);
	const role = quoteIdentifier(descriptor.roleColumn);
	const subjectType = descriptor.subjectType ?? "user";
	return async (input) => {
		for (const fact of input.facts) {
			const expectedMemberId = fact.values.memberId;
			const expectedRole = fact.values.role;
			if (
				fact.type !== descriptor.factType ||
				// A workspace-role fact is about the subject itself; a group-tagged one is malformed.
				fact.group !== undefined ||
				fact.tenantId !== input.tenantId ||
				fact.subject.type !== subjectType ||
				typeof expectedMemberId !== "string" ||
				typeof expectedRole !== "string"
			)
				return false;
			const result = await input.executor.query<SqlRow>(
				`SELECT ${tenant}::text AS tenant_id, ${subjectId}::text AS subject_id, ${memberId}::text AS member_id, ${role}::text AS member_role FROM ${table}
WHERE ${tenant} = $1 AND ${subjectId} = $2 FOR SHARE`,
				[input.tenantId, fact.subject.id],
			);
			const row = single(result);
			if (
				!row ||
				!exactly(row, "tenant_id", input.tenantId) ||
				!exactly(row, "subject_id", fact.subject.id) ||
				!exactly(row, "member_id", expectedMemberId) ||
				!exactly(row, "member_role", expectedRole)
			)
				return false;
		}
		return true;
	};
}

/**
 * Build the recipient half of an invitation-consumption fence. `FOR SHARE` protects both the
 * tenant membership and user email/verification rows through the commit, so a concurrent removal
 * or email/verification update serializes with consumption. The row must name exactly the
 * requested tenant and subject, on the membership and on the user row it joined, and hold exactly
 * the requested address (see the note at the top of this module). Under `lower_trim` the
 * database normalizes the requested address too and both normalized forms are compared here:
 * `LOWER` follows the server's locale, which JavaScript's `toLowerCase()` need not reproduce.
 */
export function createPostgresEmailInvitationRecipientFence(
	descriptor: PostgresEmailInvitationRecipientFenceDescriptor,
): PostgresInvitationRecipientFence {
	const memberTable = quoteIdentifier(descriptor.membershipTable);
	const memberTenant = quoteIdentifier(descriptor.membershipTenantColumn);
	const memberSubjectId = quoteIdentifier(descriptor.membershipSubjectIdColumn);
	const userTable = quoteIdentifier(descriptor.userTable);
	const userId = quoteIdentifier(descriptor.userIdColumn);
	const userEmail = quoteIdentifier(descriptor.userEmailColumn);
	const userEmailVerified = quoteIdentifier(descriptor.userEmailVerifiedColumn);
	const subjectType = descriptor.subjectType ?? "user";
	const emailNormalization = descriptor.emailNormalization ?? "lower_trim";
	// Any other value would silently compare as `lower_trim`; refuse it, as the SQLite fence does.
	if (emailNormalization !== "lower_trim" && emailNormalization !== "exact") {
		throw new Error('emailNormalization must be "lower_trim" or "exact"');
	}
	const normalizedEmail =
		emailNormalization === "exact"
			? `identity.${userEmail}`
			: `LOWER(BTRIM(identity.${userEmail}))`;
	const normalizedParameter =
		emailNormalization === "exact" ? "$3::text" : "LOWER(BTRIM($3::text))";
	return async ({ executor, verification }) => {
		if (verification.subject.type !== subjectType) return false;
		if (verification.recipient.type === "subject") {
			return (
				verification.recipient.subject.type === verification.subject.type &&
				verification.recipient.subject.id === verification.subject.id
			);
		}
		const result = await executor.query<SqlRow>(
			`SELECT membership.${memberTenant}::text AS tenant_id, membership.${memberSubjectId}::text AS subject_id,
  identity.${userId}::text AS identity_id, (${normalizedEmail})::text AS email, (${normalizedParameter})::text AS expected_email
FROM ${memberTable} AS membership
JOIN ${userTable} AS identity ON identity.${userId} = membership.${memberSubjectId}
WHERE membership.${memberTenant} = $1 AND membership.${memberSubjectId} = $2
  AND identity.${userEmailVerified} = TRUE AND ${normalizedEmail} = ${normalizedParameter}
FOR SHARE`,
			[verification.tenantId, verification.subject.id, verification.recipient.email],
		);
		const row = single(result);
		if (!row) return false;
		// With `exact`, the stored address must be the requested one as given; otherwise the one
		// the database normalized, which `expected_email` carries back as a string or not at all.
		const expectedEmail =
			emailNormalization === "exact" ? verification.recipient.email : row.expected_email;
		return (
			exactly(row, "tenant_id", verification.tenantId) &&
			exactly(row, "subject_id", verification.subject.id) &&
			exactly(row, "identity_id", verification.subject.id) &&
			typeof expectedEmail === "string" &&
			exactly(row, "email", expectedEmail)
		);
	};
}
