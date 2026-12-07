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
import { SQLITE_CLOCK_MS, exactMilliseconds } from "./authorization-clock.js";
import {
	type SqliteAuthorizationFactFence,
	type SqliteEligibilityFence,
	type SqliteEligibilityReader,
	withEligibilityEvidence,
} from "./eligibility.js";
import type { TransactionalTenantIdentityResolver } from "./protected-authority.js";
import { quoteIdentifier, type QualifiedIdentifier } from "./schema.js";
import type { ParameterizedSqliteExecutor } from "./sql.js";

const compareRefs = (a: ResourceRef, b: ResourceRef): number => {
	const left = canonicalValueJson([a.type, a.id]);
	const right = canonicalValueJson([b.type, b.id]);
	return left < right ? -1 : left > right ? 1 : 0;
};
const FACT_TYPE = "rolebook.sqlite.local-projection.v1";
const digest = (value: unknown) =>
	createHash("sha256").update(canonicalValueJson(value)).digest("hex");
/**
 * Concrete complete LOCAL identity projection adapter. This table is authoritative
 * for this application; no remote-provider freshness is implied. Required columns:
 * tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes,
 * expires_at (INTEGER milliseconds). JSON columns are NOT NULL; revision advances for every change, including
 * empty-to-nonempty sets. expires_at is the earliest validity boundary of ALL facts.
 * Source writers update this same row; the owned BEGIN IMMEDIATE lock protects absent groups/roles.
 */
export function createSqliteLocalIdentityProjection(options: {
	readonly table: QualifiedIdentifier;
	readonly groupSubjectTypes?: readonly string[];
}): {
	/**
	 * `resolvePrincipalInTransaction` judges expiry by the database clock (`SQLITE_CLOCK_MS`), as it
	 * always has, and reports expiries as INTEGER milliseconds. The additive
	 * `resolveQueryPrincipalInTransaction` (named queries) judges every expiry by the supplied
	 * `evaluatedAt` instead, never sampling the clock again, reports expiries as ISO 8601 UTC
	 * millisecond strings, and otherwise returns the same complete local projection.
	 */
	readonly identity: TransactionalTenantIdentityResolver &
		QueryIdentityResolver<ParameterizedSqliteExecutor>;
	readonly lockEligibleSubjects: SqliteEligibilityFence;
	/**
	 * The strict-page evidence of `lockEligibleSubjects` (expiry judged at the page's instant, the
	 * eligible rows' expiries as dependencies), for an adapter whose `lockEligibleSubjects` wraps
	 * this projection's fence: pass it, wrapped the same way, as `readEligibleSubjects`.
	 */
	readonly readEligibleSubjects: SqliteEligibilityReader;
	readonly revalidateAuthorizationFacts: SqliteAuthorizationFactFence;
} {
	const parts = Array.isArray(options.table) ? [...options.table] : [options.table];
	if (parts.length > 2 || (parts.length === 2 && parts[0] !== "main"))
		throw new TypeError("Identity projection must be in main");
	const table = quoteIdentifier(parts.length === 1 ? ["main", parts[0] as string] : parts);
	const source = digest({ table });
	const groupTypes = new Set(options.groupSubjectTypes ?? ["team"]);
	/**
	 * `at` is the instant expiry is judged against: `undefined` for the database clock (the existing
	 * methods), or the exact epoch milliseconds of a captured page instant (named queries).
	 */
	const read = async (
		executor: ParameterizedSqliteExecutor,
		tenantId: string,
		subject: ResourceRef,
		_lock: boolean,
		at?: number,
	) => {
		const result = await executor.query(
			`SELECT tenant_id, subject_type, id, eligible, CAST(revision AS TEXT) AS revision, assignments, groups, attributes, expires_at AS expiry, typeof(expires_at) AS expiry_type, (expires_at IS NOT NULL AND expires_at <= (${at === undefined ? SQLITE_CLOCK_MS : "?"})) AS expired FROM ${table} WHERE tenant_id = ? AND subject_type = ? AND id = ?`,
			at === undefined
				? [tenantId, subject.type, subject.id]
				: [at, tenantId, subject.type, subject.id],
		);
		if (result.rows.length === 0) return undefined;
		const stored = result.rows[0];
		if (
			!stored ||
			(stored.eligible !== 0 && stored.eligible !== 1) ||
			(stored.expired !== 0 && stored.expired !== 1)
		)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		if (stored.expiry !== null) {
			if (stored.expiry_type !== "integer")
				throw new ConsistencyUnavailableError("dependency_unavailable");
			exactMilliseconds(stored.expiry);
		}
		const row: Record<string, unknown> = {
			...stored,
			eligible: stored.eligible === 1,
			expired: stored.expired === 1,
			assignments: parseProjectionJson(stored.assignments),
			groups: parseProjectionJson(stored.groups),
			attributes: parseProjectionJson(stored.attributes),
		};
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
			row.groups.some(
				(group) =>
					!group ||
					typeof group !== "object" ||
					!validOpaqueId(group.type) ||
					!validOpaqueId(group.id),
			) ||
			!row.attributes ||
			typeof row.attributes !== "object" ||
			Array.isArray(row.attributes) ||
			(row.expiry !== null && typeof row.expiry !== "number")
		)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		const captured = JSON.parse(canonicalValueJson(row)) as typeof row;
		return { row: captured, fingerprint: digest(captured) };
	};
	const resolve = async (
		executor: ParameterizedSqliteExecutor,
		tenantId: string,
		subject: ResourceRef,
		at?: number,
	) => {
		const current = await read(executor, tenantId, subject, false, at);
		if (!current)
			return {
				principal: {
					eligible: false,
					subject,
					tenantScope: { type: "tenant", id: tenantId },
					assignments: [],
				} satisfies TenantPrincipal,
				authority: "complete-local-projection" as const,
				revisions: [],
				expiry: null,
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
			authority: "complete-local-projection" as const,
			revisions: [
				{
					domain: "identityProjection" as const,
					scope: `sqlite-identity:${digest([source, tenantId, subject.type, subject.id])}`,
					revision: String(row.revision),
				},
			],
			expiry: row.expiry === null ? null : exactMilliseconds(row.expiry),
		};
	};
	const identity = Object.freeze({
		async resolvePrincipalInTransaction({
			executor,
			tenantId,
			subject,
		}: Parameters<TransactionalTenantIdentityResolver["resolvePrincipalInTransaction"]>[0]) {
			const { expiry, ...resolved } = await resolve(executor, tenantId, subject);
			return { ...resolved, expiryDependencies: expiry === null ? [] : [expiry] };
		},
		async resolveQueryPrincipalInTransaction({
			executor,
			tenantId,
			subject,
			evaluatedAt,
		}: Parameters<
			QueryIdentityResolver<ParameterizedSqliteExecutor>["resolveQueryPrincipalInTransaction"]
		>[0]): Promise<QueryPrincipalResolution> {
			// The supplied instant governs every expiry; it must be the exact captured form.
			const at = typeof evaluatedAt === "string" ? Date.parse(evaluatedAt) : Number.NaN;
			if (!Number.isSafeInteger(at) || new Date(at).toISOString() !== evaluatedAt)
				throw new ConsistencyUnavailableError("dependency_unavailable");
			const { expiry, ...resolved } = await resolve(executor, tenantId, subject, at);
			return {
				...resolved,
				expiryDependencies: expiry === null ? [] : [new Date(expiry).toISOString()],
			};
		},
	});
	const lockEligibleSubjects: SqliteEligibilityFence = async ({
		executor,
		tenantId,
		subjects,
		ownerCandidates,
	}) => {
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
	// The same answer for a strict listing page: expiry judged at the page's own instant (never the
	// database's later clock), and each eligible row's expiry as evidence (an expiry only ever ends
	// eligibility, so an ineligible answer has none). Independent of the page's identity source.
	const readEligibleSubjects: SqliteEligibilityReader = async ({
		executor,
		tenantId,
		subjects,
		evaluatedAt,
	}) => {
		const at = Date.parse(evaluatedAt);
		if (!Number.isSafeInteger(at) || new Date(at).toISOString() !== evaluatedAt)
			throw new ConsistencyUnavailableError("dependency_unavailable");
		const expiryDependencies: string[] = [];
		for (const subject of subjects) {
			const current = await read(executor, tenantId, subject, false, at);
			if (!current || current.row.eligible !== true || current.row.expired !== false)
				return { eligible: false, expiryDependencies: [] };
			if (current.row.expiry !== null)
				expiryDependencies.push(new Date(current.row.expiry as number).toISOString());
		}
		return { eligible: true, expiryDependencies };
	};
	const revalidateAuthorizationFacts: SqliteAuthorizationFactFence = async ({
		executor,
		tenantId,
		facts,
	}) => {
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
		lockEligibleSubjects: withEligibilityEvidence(lockEligibleSubjects, readEligibleSubjects),
		readEligibleSubjects,
		revalidateAuthorizationFacts,
	});
	localProjections.add(projected);
	// Its exact relation (bootstrap integrity: the bootstrap can never alias an E/I row).
	projectionRelations.set(identity, table);
	// Protocol-1 command issuer: keyed by THIS exact identity object (module-private registry).
	commandIssuers.set(
		identity,
		commandLocalProjectionIssuer({
			engine: "sqlite",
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

/** True only for the object `createSqliteLocalIdentityProjection` returned. */
export function isSqliteLocalIdentityProjection(value: unknown): boolean {
	return typeof value === "object" && value !== null && localProjections.has(value);
}
const projectionRelations = new WeakMap<object, string>();

/** The quoted relation of a first-party projection's `identity` object (internal). */
export function sqliteLocalProjectionRelation(identity: unknown): string | undefined {
	return identity !== null && typeof identity === "object"
		? projectionRelations.get(identity)
		: undefined;
}

/** The registered protocol-1 command issuer of a projection's `identity` object (internal). */
export function sqliteLocalProjectionIssuer(
	identity: unknown,
): CommandLocalProjectionIssuer | undefined {
	return identity !== null && typeof identity === "object"
		? commandIssuers.get(identity)
		: undefined;
}

function parseProjectionJson(value: unknown): unknown {
	try {
		if (typeof value !== "string") throw new TypeError("Expected JSON text");
		return JSON.parse(value);
	} catch {
		throw new ConsistencyUnavailableError("dependency_unavailable");
	}
}
