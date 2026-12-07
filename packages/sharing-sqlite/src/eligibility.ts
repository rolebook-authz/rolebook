import type { ResourceRef } from "@rolebook/core";
import type {
	InvitationRecipientFenceInput,
	TransactionalAuthorizationFact,
} from "@rolebook/sharing";
import { single } from "./rows.js";
import { type QualifiedIdentifier, quoteIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor, SqlRow } from "./sql.js";

/*
 * SQLite has no row locks. Each fence runs inside the sharing `BEGIN IMMEDIATE` transaction, which
 * holds the database write lock from its first statement to commit, so no other connection can
 * change the identity rows a fence read until the mutation commits. That holds only for identity
 * tables in the same database file (or a schema ATTACHed on every writing connection).
 *
 * Every fence matches identity rows in SQL and then verifies, in JavaScript, that the row it found
 * names exactly the identity requested. The SQL `=` compares with the identity column's own
 * collation and affinity, which the application chose (the migration probes the sharing tables,
 * never the identity tables): a `TEXT COLLATE NOCASE` column also matches another spelling of the
 * value, and an INTEGER column another input form of it. A membership reassigned from `bob` to the
 * distinct subject `BOB` after preflight would then still satisfy the fence for `bob`. So each
 * fence selects the columns it matched on as text and accepts the row only when every value is the
 * exact requested string; a different spelling, a second row, a `NULL`, or any non-string fails
 * closed. The identity adapter supplies the canonical spelling the database reports, so a value
 * the application would store differently (a zero-padded integer) is not the identity the row
 * names.
 */

/** Whether `row` holds exactly `expected`, as a string, under `column`. */
function exactly(row: SqlRow, column: string, expected: string): boolean {
	return row[column] === expected;
}

export interface SqliteMembershipEligibilityDescriptor {
	/** Authoritative workspace-membership table, optionally qualified by an attached schema. */
	readonly table: QualifiedIdentifier;
	readonly tenantColumn: string;
	readonly subjectIdColumn: string;
	readonly subjectType?: string;
}

/**
 * What a strict listing page needs from the adapter's tenant eligibility authority: the answer at
 * the page's `evaluatedAt`, and every instant after which that answer could change on its own.
 */
export interface SqliteEligibilityEvidence {
	/** Only a literal `true` makes the subjects eligible. */
	readonly eligible: boolean;
	/**
	 * Every instant (ISO 8601 UTC with exactly three fractional digits) at which a time-sensitive
	 * fact the answer used changes it: a membership or projection expiry, and equally the expiry of
	 * a refusing (deny-like) condition. Empty only when the answer depends on no time at all. The
	 * page seals all of them: one passing before the page is sealed refuses it.
	 */
	readonly expiryDependencies: readonly string[];
}

/**
 * The read-only equivalent of a `SqliteEligibilityFence`, for strict listing pages (ROLEBOOK-33):
 * the same authority's answer, read through `executor` (the page's read-only data lease) judged
 * at `evaluatedAt` (never the database's later clock), with complete expiry evidence.
 */
export type SqliteEligibilityReader = (input: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tenantId: string;
	readonly subjects: readonly ResourceRef[];
	readonly evaluatedAt: string;
}) => Promise<SqliteEligibilityEvidence>;

/** First-party fences and their evidence readers, by provenance (never by shape). */
const evidenceTwins = new WeakMap<SqliteEligibilityFence, SqliteEligibilityReader>();

/** Internal: register `reader` as the strict-page evidence of the first-party `fence`. */
export function withEligibilityEvidence(
	fence: SqliteEligibilityFence,
	reader: SqliteEligibilityReader,
): SqliteEligibilityFence {
	evidenceTwins.set(fence, reader);
	return fence;
}

/** Internal: the evidence reader of a first-party fence, or `undefined`. */
export function eligibilityEvidenceOf(fence: unknown): SqliteEligibilityReader | undefined {
	return typeof fence === "function"
		? evidenceTwins.get(fence as SqliteEligibilityFence)
		: undefined;
}

export type SqliteEligibilityFence = (input: {
	readonly executor: ParameterizedSqliteExecutor;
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

export interface SqliteWorkspaceRoleAuthorizationFactDescriptor extends SqliteMembershipEligibilityDescriptor {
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
export type SqliteAuthorizationFactFenceResult = boolean | "conflict";

export type SqliteAuthorizationFactFence = (input: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly tenantId: string;
	readonly facts: readonly TransactionalAuthorizationFact[];
}) => Promise<SqliteAuthorizationFactFenceResult>;

/**
 * A database-local fence for an email invitation recipient. It runs inside the sharing write
 * transaction and must read every mutable identity row it relies on there. It cannot be
 * implemented safely by a remote identity API: use a subject invitation there instead.
 */
export type SqliteInvitationRecipientFence = (input: {
	readonly executor: ParameterizedSqliteExecutor;
	readonly verification: InvitationRecipientFenceInput;
}) => Promise<boolean>;

export interface SqliteEmailInvitationRecipientFenceDescriptor {
	/** Authoritative tenant-membership table, optionally qualified by an attached schema. */
	readonly membershipTable: QualifiedIdentifier;
	readonly membershipTenantColumn: string;
	readonly membershipSubjectIdColumn: string;
	/** Authoritative identity-user table, optionally qualified by an attached schema. */
	readonly userTable: QualifiedIdentifier;
	readonly userIdColumn: string;
	readonly userEmailColumn: string;
	/** Must hold the integer 1 for a verified address, as Better Auth stores SQLite booleans. */
	readonly userEmailVerifiedColumn: string;
	readonly subjectType?: string;
	/**
	 * `lower_trim` applies SQLite's `lower(trim(...))` to both sides. SQLite's `lower()` folds only
	 * ASCII letters; store addresses already normalized when they may contain other letters, and
	 * use `exact` when the authoritative column and invitation recipient are normalized by the same
	 * trusted process.
	 */
	readonly emailNormalization?: "lower_trim" | "exact";
}

/**
 * Build a transaction-level membership fence. Each authoritative member row must exist when the
 * mutation's write transaction reads it, and no other writer can delete it before that commits.
 * The row must name exactly the requested tenant and subject (see the note at the top of this
 * module), and there must be exactly one, as the PostgreSQL fence requires.
 */
export function createSqliteMembershipEligibilityFence(
	descriptor: SqliteMembershipEligibilityDescriptor,
): SqliteEligibilityFence {
	const table = quoteIdentifier(descriptor.table);
	const tenant = quoteIdentifier([descriptor.tenantColumn]);
	const subjectId = quoteIdentifier([descriptor.subjectIdColumn]);
	const subjectType = descriptor.subjectType ?? "user";
	const fence: SqliteEligibilityFence = async (input) => {
		for (const subject of input.subjects) {
			if (subject.type !== subjectType) return false;
			const result = await input.executor.query<SqlRow>(
				`SELECT CAST(${tenant} AS TEXT) AS tenant_id, CAST(${subjectId} AS TEXT) AS subject_id FROM ${table}
WHERE ${tenant} = ? AND ${subjectId} = ?`,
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
	// Row existence depends on no time: a strict page reads the same rows with no expiry evidence.
	return withEligibilityEvidence(fence, async (input) => ({
		eligible: await fence(input),
		expiryDependencies: [],
	}));
}

/**
 * Revalidate workspace-role authority under the write lock. Facts compare the exact tenant,
 * subject, membership-row ID, and role, each read back as text and compared in JavaScript (see
 * the note at the top of this module).
 */
export function createSqliteWorkspaceRoleAuthorizationFactFence(
	descriptor: SqliteWorkspaceRoleAuthorizationFactDescriptor,
): SqliteAuthorizationFactFence {
	const table = quoteIdentifier(descriptor.table);
	const tenant = quoteIdentifier([descriptor.tenantColumn]);
	const subjectId = quoteIdentifier([descriptor.subjectIdColumn]);
	const memberId = quoteIdentifier([descriptor.memberIdColumn]);
	const role = quoteIdentifier([descriptor.roleColumn]);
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
				`SELECT CAST(${tenant} AS TEXT) AS tenant_id, CAST(${subjectId} AS TEXT) AS subject_id, CAST(${memberId} AS TEXT) AS member_id, CAST(${role} AS TEXT) AS member_role FROM ${table}
WHERE ${tenant} = ? AND ${subjectId} = ?`,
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
 * Build the recipient half of an invitation-consumption fence. The tenant membership and the
 * user's email and verification flag are read under the write lock, so a concurrent removal or
 * email/verification update serializes with consumption. The row must name exactly the requested
 * tenant and subject, on the membership and on the user row it joined, and hold exactly the
 * requested address (see the note at the top of this module). Under `lower_trim` the database
 * normalizes the requested address too, in the `requested` CTE, and both normalized forms are
 * compared here: SQLite's `lower()` folds ASCII letters only and `trim()` strips spaces only,
 * which JavaScript's `toLowerCase()` and `trim()` do not reproduce. The address is bound once,
 * first, because the CTE comes before the WHERE clause and `?` parameters bind in order.
 */
export function createSqliteEmailInvitationRecipientFence(
	descriptor: SqliteEmailInvitationRecipientFenceDescriptor,
): SqliteInvitationRecipientFence {
	const memberTable = quoteIdentifier(descriptor.membershipTable);
	const memberTenant = quoteIdentifier([descriptor.membershipTenantColumn]);
	const memberSubjectId = quoteIdentifier([descriptor.membershipSubjectIdColumn]);
	const userTable = quoteIdentifier(descriptor.userTable);
	const userId = quoteIdentifier([descriptor.userIdColumn]);
	const userEmail = quoteIdentifier([descriptor.userEmailColumn]);
	const userEmailVerified = quoteIdentifier([descriptor.userEmailVerifiedColumn]);
	const subjectType = descriptor.subjectType ?? "user";
	const emailNormalization = descriptor.emailNormalization ?? "lower_trim";
	if (emailNormalization !== "lower_trim" && emailNormalization !== "exact") {
		throw new Error('emailNormalization must be "lower_trim" or "exact"');
	}
	const normalizedEmail =
		emailNormalization === "exact" ? `identity.${userEmail}` : `lower(trim(identity.${userEmail}))`;
	const normalizedParameter = emailNormalization === "exact" ? "?" : "lower(trim(?))";
	return async ({ executor, verification }) => {
		if (verification.subject.type !== subjectType) return false;
		if (verification.recipient.type === "subject") {
			return (
				verification.recipient.subject.type === verification.subject.type &&
				verification.recipient.subject.id === verification.subject.id
			);
		}
		const result = await executor.query<SqlRow>(
			`WITH requested AS (SELECT ${normalizedParameter} AS email)
SELECT CAST(membership.${memberTenant} AS TEXT) AS tenant_id, CAST(membership.${memberSubjectId} AS TEXT) AS subject_id,
  CAST(identity.${userId} AS TEXT) AS identity_id, CAST(${normalizedEmail} AS TEXT) AS email, requested.email AS expected_email
FROM ${memberTable} AS membership
JOIN ${userTable} AS identity ON identity.${userId} = membership.${memberSubjectId}
CROSS JOIN requested
WHERE membership.${memberTenant} = ? AND membership.${memberSubjectId} = ?
  AND identity.${userEmailVerified} = 1 AND ${normalizedEmail} = requested.email`,
			[verification.recipient.email, verification.tenantId, verification.subject.id],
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
