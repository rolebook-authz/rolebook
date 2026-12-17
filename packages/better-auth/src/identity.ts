import { createHash } from "node:crypto";
import type { ResourceRef } from "@rolebook/core";
import type { AuthorityRevision, TenantIdentityAdapter, TenantPrincipal } from "@rolebook/sharing";
import {
	type BetterAuthIdentityAdapterOptions,
	createBetterAuthIdentityAdapter,
} from "@rolebook/sharing-better-auth";
import { createBetterAuthSqlDirectory, type QueryExecutor } from "./directory.js";
import type { KitTeams } from "./optional-teams.js";
import type { ResolvedBetterAuthTables } from "./tables.js";

/** What a page resolver answers: the existing complete local projection contract. */
export interface KitPageResolution {
	readonly principal: TenantPrincipal;
	readonly authority: "complete-local-projection";
	readonly expiryDependencies: readonly string[];
	readonly revisions: readonly AuthorityRevision[];
}

export interface KitPageResolver {
	resolveQueryPrincipalInTransaction(input: {
		readonly executor: QueryExecutor;
		readonly tenantId: string;
		readonly subject: ResourceRef;
		readonly evaluatedAt: string;
	}): Promise<KitPageResolution>;
}

export interface KitIdentity {
	/** The Sharing identity adapter: every operation resolves through the kit's executor. */
	readonly identity: TenantIdentityAdapter;
	/** The same resolution, read through a strict listing page's transaction. */
	readonly resolver: KitPageResolver;
}

/** Which executor an identity read went through: the kit's own, or a strict page's transaction. */
export type IdentityReadPath = "kit" | "page";

type IdentityObserver = (read: {
	readonly path: IdentityReadPath;
	readonly sql: string;
}) => void | Promise<void>;

let observer: IdentityObserver | undefined;

/**
 * Internal test seam (not a package export): observe every identity read, labelled with the
 * executor it went through, after it returns. A returned promise is awaited before the read's
 * result is used, so a test can interleave a concurrent commit. Unset in production.
 */
export function observeIdentityReads(next: IdentityObserver | undefined): void {
	observer = next;
}

function observed(executor: QueryExecutor, path: IdentityReadPath): QueryExecutor {
	return {
		async query(sql, values) {
			const result = await executor.query(sql, values);
			const watch = observer;
			if (watch !== undefined) await watch({ path, sql });
			return result as never;
		},
	};
}

const MAX_DEPTH = 12;
const MAX_ITEMS = 10_000;

/**
 * A deterministic, fail-closed copy of `value`: only `null`, booleans, finite numbers, strings,
 * bigints, valid `Date`s, arrays and plain records of own enumerable data properties (no getters;
 * every property is read once, through its descriptor), within fixed depth and size bounds. Keys are
 * sorted; an absent optional property (`undefined` value) is dropped. Anything else throws a
 * `TypeError`, which a strict page reports as missing identity evidence, never as a revision.
 */
export function canonicalCopy(value: unknown, depth = 0, budget = { items: 0 }): unknown {
	if (++budget.items > MAX_ITEMS || depth > MAX_DEPTH)
		throw new TypeError("identity evidence exceeds its bounds");
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new TypeError("identity evidence holds a non-finite number");
		return value;
	}
	if (typeof value === "bigint") return Object.freeze({ $bigint: value.toString() });
	if (typeof value !== "object") throw new TypeError(`identity evidence holds a ${typeof value}`);
	if (value instanceof Date) {
		const time = value.getTime();
		if (!Number.isFinite(time)) throw new TypeError("identity evidence holds an invalid date");
		return Object.freeze({ $date: new Date(time).toISOString() });
	}
	if (Array.isArray(value)) {
		const descriptors = Object.getOwnPropertyDescriptors(value);
		const out: unknown[] = [];
		for (let index = 0; index < value.length; index++) {
			const descriptor = descriptors[index];
			if (descriptor === undefined || !("value" in descriptor))
				throw new TypeError("identity evidence holds a sparse or accessor array");
			out.push(canonicalCopy(descriptor.value, depth + 1, budget));
		}
		return Object.freeze(out);
	}
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null)
		throw new TypeError("identity evidence holds a non-plain object");
	const descriptors = Object.getOwnPropertyDescriptors(value);
	if (Object.getOwnPropertySymbols(descriptors).length > 0)
		throw new TypeError("identity evidence holds a symbol key");
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(descriptors).sort()) {
		const descriptor = descriptors[key] as PropertyDescriptor;
		if (!("value" in descriptor) || descriptor.enumerable !== true)
			throw new TypeError("identity evidence holds an accessor or hidden property");
		if (descriptor.value === undefined) continue;
		out[key] = canonicalCopy(descriptor.value, depth + 1, budget);
	}
	return Object.freeze(out);
}

/**
 * The kit's identity over Better Auth's own tables. One resolution function, bound to an executor:
 * Better Auth's `member` and `user` rows through the Rolebook SQL directory
 * (`createBetterAuthIdentityAdapter`), and, with teams, Better Auth's `team`/`teamMember` rows
 * through the team directory (`withTeams`). Operations bind it to the kit's executor; a strict
 * listing page binds the very same construction to its read-only transaction only, so the page
 * principal is the operation principal, read from the same authoritative rows in the page snapshot.
 *
 * The page answer is a complete local projection. Every read the resolution made (SQL, parameters,
 * returned rows) and the resolved principal are copied once, fail closed (`canonicalCopy`); an
 * eligible actor's `identityProjection` revision is the SHA-256 of that canonical envelope, so a
 * change to any member, user or team row the principal came from, or to what the application's
 * `mapWorkspaceAssignments` makes of them, is a different revision. An ineligible actor carries no
 * revision. Better Auth's member, user and team rows hold no expiry, so the answer has no expiry
 * dependency and `evaluatedAt` filters nothing.
 */
export function createKitIdentity(options: {
	readonly executor: QueryExecutor;
	readonly tables: ResolvedBetterAuthTables;
	readonly dialect: "postgres" | "sqlite";
	readonly mapWorkspaceAssignments?: BetterAuthIdentityAdapterOptions["mapWorkspaceAssignments"];
	readonly teams?: KitTeams;
}): KitIdentity {
	const { tables, dialect, teams } = options;
	const bind = (executor: QueryExecutor): TenantIdentityAdapter => {
		const base = createBetterAuthIdentityAdapter({
			directory: createBetterAuthSqlDirectory(executor, tables, dialect),
			...(options.mapWorkspaceAssignments === undefined
				? {}
				: { mapWorkspaceAssignments: options.mapWorkspaceAssignments }),
		});
		if (teams === undefined) return base;
		return teams.withTeams(base, {
			teams: teams.createBetterAuthTeamDirectory({ executor, ...teams.tableOptions }),
		});
	};
	const identity = bind(observed(options.executor, "kit"));
	const resolver: KitPageResolver = Object.freeze({
		async resolveQueryPrincipalInTransaction(input: {
			readonly executor: QueryExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
			readonly evaluatedAt: string;
		}): Promise<KitPageResolution> {
			if (typeof input.evaluatedAt !== "string" || input.evaluatedAt.length === 0)
				throw new TypeError("evaluatedAt is required");
			if (typeof input.executor?.query !== "function")
				throw new TypeError("a page transaction executor is required");
			const trace: unknown[] = [];
			// Only the page transaction: the kit's executor is not reachable from here.
			const page = observed(input.executor, "page");
			const recording: QueryExecutor = {
				async query(sql, values) {
					const result = await page.query(sql, values);
					// Copied once, as read: a later change to the driver's objects changes nothing.
					trace.push(canonicalCopy({ sql, values: values ?? [], rows: result.rows }));
					return result as never;
				},
			};
			const resolved = await bind(recording).resolvePrincipal({
				tenantId: input.tenantId,
				subject: input.subject,
			});
			const principal = canonicalCopy(resolved) as TenantPrincipal;
			const revisions: AuthorityRevision[] =
				principal.eligible === true
					? [
							{
								domain: "identityProjection",
								scope: JSON.stringify([
									"better-auth",
									input.tenantId,
									input.subject.type,
									input.subject.id,
								]),
								revision: createHash("sha256")
									.update(JSON.stringify(canonicalCopy({ trace, principal })))
									.digest("hex"),
							},
						]
					: [];
			return Object.freeze({
				principal,
				authority: "complete-local-projection" as const,
				expiryDependencies: Object.freeze([]),
				revisions: Object.freeze(revisions.map((revision) => Object.freeze(revision))),
			});
		},
	});
	return Object.freeze({ identity, resolver });
}

/** The binding evidence one bound read verified: the subject's generation and incarnations. */
export interface BoundIdentityEvidence {
	readonly generation: bigint;
	readonly membershipIncarnation?: string;
	readonly userIncarnation?: string;
}

/** The read verifier a bound identity reads through (structural: no membership module loads here). */
export interface BoundIdentityVerifier {
	verify(input: {
		readonly purpose: "read";
		readonly executor: QueryExecutor;
		readonly tenantId: string;
		readonly subjects: readonly { readonly type: string; readonly id: string }[];
	}): Promise<
		| {
				readonly verified: true;
				readonly evidence: { readonly subjects: readonly BoundIdentityEvidence[] };
		  }
		| { readonly verified: false; readonly reason: string }
	>;
}

const BOUND_PROJECTION_DOMAIN = "rolebook/tenancy/bound-identity-projection/v1";

/** A deep-frozen principal: the requested subject, the tenant scope, no assignment or fact. */
function boundPrincipal(
	eligible: boolean,
	subject: ResourceRef,
	tenantId: string,
): TenantPrincipal {
	return Object.freeze({
		eligible,
		subject: Object.freeze({ type: subject.type, id: subject.id }),
		tenantScope: Object.freeze({ type: "workspace", id: tenantId }),
		assignments: Object.freeze([]),
	});
}

/**
 * The bound kit's identity: one verified binding read per resolution, never Better Auth's member
 * rows, workspace roles, groups or mutable attributes. An eligible principal carries no assignment;
 * every permission comes from Sharing's own grants. A refusal is an ineligible principal with the
 * requested subject and the actual tenant scope; a driver failure propagates.
 *
 * Operations read through the kit's executor; a strict page reads through its own transaction only
 * and answers a complete local projection whose one `identityProjection` revision is a
 * domain-separated SHA-256 over the deployment, the source and catalog identity, the mode, the
 * tenant, the subject, the decimal generation and both incarnations with explicit absence.
 * Incarnations appear only inside that digest: never in the principal or its diagnostics.
 * `onPageEvidence`, when given, sees each verified page answer before it is returned (the kit binds
 * its scope there). In `single` mode a different tenant is ineligible before any read.
 */
export function createBoundKitIdentity(options: {
	readonly verifier: BoundIdentityVerifier;
	readonly executor: QueryExecutor;
	readonly deploymentId: string;
	readonly mode: "single" | "membership-table";
	readonly tenantId?: string;
	readonly sourceIdentity: string;
	readonly catalogIdentity: string;
	readonly onPageEvidence?: (
		answer: KitPageResolution,
		input: {
			readonly executor: QueryExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
		},
		evidence: BoundIdentityEvidence,
	) => void | Promise<void>;
}): KitIdentity {
	const { verifier, deploymentId, mode, tenantId: pinned } = options;
	const read = async (
		executor: QueryExecutor,
		tenantId: string,
		subject: ResourceRef,
	): Promise<BoundIdentityEvidence | undefined> => {
		if (subject.type !== "user" || (pinned !== undefined && tenantId !== pinned)) return undefined;
		const answer = await verifier.verify({
			purpose: "read",
			executor,
			tenantId,
			subjects: [{ type: "user", id: subject.id }],
		});
		return answer.verified ? answer.evidence.subjects[0] : undefined;
	};
	const identity: TenantIdentityAdapter = Object.freeze({
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<TenantPrincipal> {
			const evidence = await read(observed(options.executor, "kit"), input.tenantId, input.subject);
			return boundPrincipal(evidence !== undefined, input.subject, input.tenantId);
		},
		async matchesInvitationRecipient(input: {
			readonly tenantId: string;
			readonly principal: TenantPrincipal;
			readonly recipient: import("@rolebook/sharing").InvitationRecipient;
		}): Promise<boolean> {
			// Subject invitations only: an email recipient never matches a bound principal.
			const { principal, recipient } = input;
			return (
				principal.eligible === true &&
				recipient.type === "subject" &&
				recipient.subject.type === principal.subject.type &&
				recipient.subject.id === principal.subject.id
			);
		},
	});
	const resolver: KitPageResolver = Object.freeze({
		async resolveQueryPrincipalInTransaction(input: {
			readonly executor: QueryExecutor;
			readonly tenantId: string;
			readonly subject: ResourceRef;
			readonly evaluatedAt: string;
		}): Promise<KitPageResolution> {
			if (typeof input.evaluatedAt !== "string" || input.evaluatedAt.length === 0)
				throw new TypeError("evaluatedAt is required");
			if (typeof input.executor?.query !== "function")
				throw new TypeError("a page transaction executor is required");
			// Only the page transaction: the kit's executor is not reachable from here.
			const evidence = await read(observed(input.executor, "page"), input.tenantId, input.subject);
			const principal = boundPrincipal(evidence !== undefined, input.subject, input.tenantId);
			const revisions: AuthorityRevision[] =
				evidence === undefined
					? []
					: [
							Object.freeze({
								domain: "identityProjection" as const,
								scope: JSON.stringify([
									"better-auth-bound",
									input.tenantId,
									input.subject.type,
									input.subject.id,
								]),
								revision: createHash("sha256")
									.update(
										JSON.stringify([
											BOUND_PROJECTION_DOMAIN,
											deploymentId,
											options.sourceIdentity,
											options.catalogIdentity,
											mode,
											input.tenantId,
											input.subject.type,
											input.subject.id,
											evidence.generation.toString(),
											evidence.membershipIncarnation ?? null,
											evidence.userIncarnation ?? null,
										]),
									)
									.digest("hex"),
							}),
						];
			const answer: KitPageResolution = Object.freeze({
				principal,
				authority: "complete-local-projection" as const,
				expiryDependencies: Object.freeze([]),
				revisions: Object.freeze(revisions),
			});
			if (evidence !== undefined) await options.onPageEvidence?.(answer, input, evidence);
			return answer;
		},
	});
	return Object.freeze({ identity, resolver });
}
