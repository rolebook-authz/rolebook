import { createHash } from "node:crypto";
import { canonicalValueJson, type ResourceRef, type RoleAssignment } from "@rolebook/core";
import {
	ConsistencyUnavailableError,
	parseCounter,
	validOpaqueId,
	type TenantPrincipal,
} from "@rolebook/sharing";
import {
	type CommandLocalProjectionIssuer,
	commandLocalProjectionIssuer,
	type QueryIdentityResolver,
	type QueryPrincipalResolution,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	type PostgresAuthorizationFactFence,
	type PostgresEligibilityFence,
	type PostgresEligibilityReader,
	withReadOnlyEligibility,
} from "./eligibility.js";
import type { TransactionalTenantIdentityResolver } from "./protected-authority.js";
import { quoteIdentifier, type QualifiedIdentifier } from "./schema.js";
import type { ParameterizedSqlExecutor } from "./sql.js";

const compareRefs = (a: ResourceRef, b: ResourceRef): number => {
	const left = canonicalValueJson([a.type, a.id]);
	const right = canonicalValueJson([b.type, b.id]);
	return left < right ? -1 : left > right ? 1 : 0;
};
const FACT_TYPE = "rolebook.postgres.local-projection.v1";
const digest = (value: unknown) =>
	createHash("sha256").update(canonicalValueJson(value)).digest("hex");
/**
 * Concrete complete LOCAL identity projection adapter. This table is authoritative
 * for this application; no remote-provider freshness is implied. Required columns:
 * tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes,
 * expires_at (timestamptz). JSON columns are NOT NULL; revision advances for every change, including
 * empty-to-nonempty sets. expires_at is the earliest validity boundary of ALL facts.
 * Source writers update this same row; its SHARE lock protects absent groups/roles.
 */
export function createPostgresLocalIdentityProjection(options: {
	readonly table: QualifiedIdentifier;
	/** Restrict every identity read and fence to one server-configured tenant. */
	readonly tenantId?: string;
	readonly groupSubjectTypes?: readonly string[];
}): {
	/**
	 * `resolvePrincipalInTransaction` judges expiry by `transaction_timestamp()`, as it always has.
	 * The additive `resolveQueryPrincipalInTransaction` (named queries) judges every expiry by the
	 * supplied `evaluatedAt` instead, and otherwise returns the same complete local projection.
	 */
	readonly identity: TransactionalTenantIdentityResolver &
		QueryIdentityResolver<ParameterizedSqlExecutor>;
	readonly lockEligibleSubjects: PostgresEligibilityFence;
	/**
	 * The read-only equivalent of `lockEligibleSubjects` (the rows unlocked, expiry judged at the
	 * page's instant), for an adapter whose `lockEligibleSubjects` wraps this projection's fence:
	 * pass it, wrapped the same way, as `readEligibleSubjects`.
	 */
	readonly readEligibleSubjects: PostgresEligibilityReader;
	readonly revalidateAuthorizationFacts: PostgresAuthorizationFactFence;
} {
	const table = quoteIdentifier(Array.isArray(options.table) ? [...options.table] : options.table);
	const pinned = options.tenantId;
	if ((pinned !== undefined || Object.hasOwn(options, "tenantId")) && !validOpaqueId(pinned))
		throw new TypeError("Expected a non-empty local identity tenant ID");
	const source = digest({ table });
	const groupTypes = new Set(options.groupSubjectTypes ?? ["team"]);
	/**
	 * `at` is the instant expiry is judged against: `undefined` for `transaction_timestamp()` (the
	 * existing methods), or a supplied ISO 8601 UTC instant: a captured millisecond one for named
	 * queries, or whatever the caller of `readEligibleSubjects` passes, microseconds included. It is
	 * bound as `text`: postgres.js would send a `timestamptz` parameter through a JavaScript `Date`
	 * and judge an account that expired within that millisecond as still eligible.
	 */
	const read = async (
		executor: ParameterizedSqlExecutor,
		tenantId: string,
		subject: ResourceRef,
		lock: boolean,
		at?: string,
	) => {
		const now = at === undefined ? "transaction_timestamp()" : "$4::text::timestamptz";
		const result = await executor.query(
			`SELECT tenant_id, subject_type, id, eligible, revision::text AS revision,
 assignments, groups, attributes, (expires_at IS NOT NULL AND expires_at <= ${now}) AS expired, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expiry
 FROM ${table} WHERE tenant_id = $1 AND subject_type = $2 AND id = $3${lock ? " FOR SHARE" : ""}`,
			at === undefined
				? [tenantId, subject.type, subject.id]
				: [tenantId, subject.type, subject.id, at],
		);
		if (result.rows.length === 0) return undefined;
		const row = result.rows[0];
		if (
			result.rows.length !== 1 ||
			!row ||
			row.tenant_id !== tenantId ||
			row.subject_type !== subject.type ||
			row.id !== subject.id ||
			typeof row.eligible !== "boolean" ||
			typeof row.expired !== "boolean" ||
			parseCounter(row.revision) === undefined ||
			!Array.isArray(row.assignments) ||
			!Array.isArray(row.groups) ||
			!row.attributes ||
			typeof row.attributes !== "object" ||
			Array.isArray(row.attributes) ||
			(row.expiry !== null && typeof row.expiry !== "string")
		)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		const captured = JSON.parse(canonicalValueJson(row)) as typeof row;
		return { row: captured, fingerprint: digest(captured) };
	};
	const resolve = async (
		executor: ParameterizedSqlExecutor,
		tenantId: string,
		subject: ResourceRef,
		at?: string,
	): Promise<QueryPrincipalResolution> => {
		const current =
			pinned !== undefined && tenantId !== pinned
				? undefined
				: await read(executor, tenantId, subject, false, at);
		if (!current)
			return {
				principal: {
					eligible: false,
					subject,
					tenantScope: { type: "tenant", id: tenantId },
					assignments: [],
				},
				authority: "complete-local-projection",
				revisions: [],
				expiryDependencies: [],
			};
		const { row, fingerprint } = current;
		const groups = row.groups as readonly ResourceRef[];
		const values = { source, revision: String(row.revision), fingerprint };
		const fact = {
			type: FACT_TYPE,
			tenantId,
			subject: { type: subject.type, id: subject.id },
			values,
		};
		const principal: TenantPrincipal = {
			eligible: row.eligible === true && row.expired === false,
			subject: {
				type: subject.type,
				id: subject.id,
				attributes: row.attributes as Record<string, unknown>,
			},
			tenantScope: { type: "tenant", id: tenantId },
			assignments: row.assignments as readonly RoleAssignment[],
			groups,
			authorizationFacts: [fact, ...groups.map((group) => ({ ...fact, group }))],
			...(groupTypes.has(subject.type) ? { group: true } : {}),
		};
		return {
			principal,
			authority: "complete-local-projection",
			revisions: [
				{
					domain: "identityProjection",
					scope: `pg-identity:${digest([source, tenantId, subject.type, subject.id])}`,
					revision: String(row.revision),
				},
			],
			expiryDependencies: row.expiry === null ? [] : [String(row.expiry)],
		};
	};
	const identity = Object.freeze({
		resolvePrincipalInTransaction: ({
			executor,
			tenantId,
			subject,
		}: Parameters<TransactionalTenantIdentityResolver["resolvePrincipalInTransaction"]>[0]) =>
			resolve(executor, tenantId, subject),
		async resolveQueryPrincipalInTransaction({
			executor,
			tenantId,
			subject,
			evaluatedAt,
		}: Parameters<
			QueryIdentityResolver<ParameterizedSqlExecutor>["resolveQueryPrincipalInTransaction"]
		>[0]) {
			// The supplied instant governs every expiry; it must be the exact captured form.
			const at = typeof evaluatedAt === "string" ? Date.parse(evaluatedAt) : Number.NaN;
			if (!Number.isFinite(at) || new Date(at).toISOString() !== evaluatedAt)
				throw new ConsistencyUnavailableError("dependency_unavailable");
			return resolve(executor, tenantId, subject, evaluatedAt);
		},
	});
	// The same answer for a strict listing page: the rows unlocked, expiry judged at the page's
	// instant, and each eligible row's expiry as evidence (an expiry only ever ends eligibility, so
	// an ineligible answer has none). Independent of whether the page's identity is this projection.
	const readEligibleSubjects: PostgresEligibilityReader = async ({
		executor,
		tenantId,
		subjects,
		evaluatedAt,
	}) => {
		if (pinned !== undefined && tenantId !== pinned)
			return { eligible: false, expiryDependencies: [] };
		const expiryDependencies: string[] = [];
		for (const subject of subjects) {
			const current = await read(executor, tenantId, subject, false, evaluatedAt);
			if (!current || current.row.eligible !== true || current.row.expired !== false)
				return { eligible: false, expiryDependencies: [] };
			if (current.row.expiry !== null) expiryDependencies.push(String(current.row.expiry));
		}
		return { eligible: true, expiryDependencies };
	};
	const lockEligibleSubjects: PostgresEligibilityFence = async ({
		executor,
		tenantId,
		subjects,
		ownerCandidates,
	}) => {
		if (pinned !== undefined && tenantId !== pinned) return false;
		for (const subject of [...subjects].sort(compareRefs)) {
			const current = await read(executor, tenantId, subject, true);
			if (
				!current ||
				current.row.eligible !== true ||
				current.row.expired !== false ||
				ownerCandidates?.some(
					(owner) =>
						owner.type === subject.type && owner.id === subject.id && groupTypes.has(subject.type),
				)
			)
				return false;
		}
		return true;
	};
	const revalidateAuthorizationFacts: PostgresAuthorizationFactFence = async ({
		executor,
		tenantId,
		facts,
	}) => {
		if (pinned !== undefined && tenantId !== pinned) return false;
		const seen = new Map<string, Awaited<ReturnType<typeof read>>>();
		for (const fact of [...facts].sort((a, b) => compareRefs(a.subject, b.subject))) {
			if (fact.type !== FACT_TYPE || fact.tenantId !== tenantId || fact.values.source !== source)
				return false;
			const key = canonicalValueJson(fact.subject);
			if (!seen.has(key)) seen.set(key, await read(executor, tenantId, fact.subject, true));
			const current = seen.get(key);
			if (
				!current ||
				current.row.revision !== fact.values.revision ||
				current.fingerprint !== fact.values.fingerprint
			)
				return "conflict";
		}
		return true;
	};
	const projected = Object.freeze({
		identity,
		lockEligibleSubjects: withReadOnlyEligibility(lockEligibleSubjects, readEligibleSubjects),
		readEligibleSubjects,
		revalidateAuthorizationFacts,
	});
	localProjections.add(projected);
	// Its exact qualified relation (bootstrap integrity: the bootstrap can never alias an E/I row).
	projectionRelations.set(identity, table);
	// Protocol-1 command issuer: keyed by THIS exact identity object (module-private registry).
	commandIssuers.set(
		identity,
		commandLocalProjectionIssuer({
			engine: "postgres",
			factType: FACT_TYPE,
			source,
			fences: {
				lockEligibleSubjects: projected.lockEligibleSubjects as never,
				revalidateAuthorizationFacts: revalidateAuthorizationFacts as never,
			},
			groupSubjectTypes: [...groupTypes],
		}),
	);
	return projected;
}

const localProjections = new WeakSet<object>();
const commandIssuers = new WeakMap<object, CommandLocalProjectionIssuer>();

/** True only for the object `createPostgresLocalIdentityProjection` returned. */
export function isPostgresLocalIdentityProjection(value: unknown): boolean {
	return typeof value === "object" && value !== null && localProjections.has(value);
}
const projectionRelations = new WeakMap<object, string>();

/** The quoted relation of a first-party projection's `identity` object (internal). */
export function postgresLocalProjectionRelation(identity: unknown): string | undefined {
	return identity !== null && typeof identity === "object"
		? projectionRelations.get(identity)
		: undefined;
}

/**
 * The registered protocol-1 command issuer of a first-party projection's `identity` object, or
 * undefined (custom/wrapped resolvers). Internal: not a package export.
 */
export function postgresLocalProjectionIssuer(
	identity: unknown,
): CommandLocalProjectionIssuer | undefined {
	return identity !== null && typeof identity === "object"
		? commandIssuers.get(identity)
		: undefined;
}
