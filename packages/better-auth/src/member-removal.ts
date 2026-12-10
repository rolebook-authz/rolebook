import type { ResourceRef } from "@rolebook/core";
import { createBetterAuthMemberRemovedHandler } from "@rolebook/sharing-better-auth";
import { RolebookConfigurationError } from "./errors.js";
import {
	type AnyBetterAuthSharingKit,
	BetterAuthRelationMismatchError,
	isKit,
	kitDelegationCleanup,
	kitHasOrganizationMember,
	runWithMemberRemovalAbsenceGuard,
} from "./factory.js";

/** The `ResourceRef.type` of a Better Auth user, as `rolebook(kit)` binds every actor. */
const USER = "user";

/** At most this many candidate resources are read per page. */
const PAGE_LIMIT = 100;

/** What `removeMemberAccess()` did for one removed organization member. */
export interface MemberAccessRemoval {
	/** Direct resource memberships revoked, each through `sharing.execute` (`member.revoked`). */
	readonly revoked: number;
	/**
	 * Resources the removed user owns. Ownership is never revoked here: transfer it with
	 * `transferOwnership`. While the user is not an organization member it grants nothing.
	 */
	readonly owned: number;
	/**
	 * Revocations Sharing refused or skipped (for example because the user already rejoined the
	 * organization (`MEMBER_ACTIVE`), the resource changed concurrently (`SHARING_REVISION_CHANGED`),
	 * the resource's owner left the organization too, or a governed policy holds the change), by
	 * code. The membership is still there.
	 */
	readonly refused: Readonly<Record<string, number>>;
	/**
	 * Present only for a kit with delegated operations: the live delegation grants revoked because
	 * the user was their represented subject, issuer or delegate in the organization, subtrees
	 * included. The cleanup revokes the shallowest such grant as that grant's issuer, again until
	 * none is left: each grant it revokes itself gets one `grant.revoked` audit event attributed to
	 * its issuer (not to whoever removed the member); descendants revoked with a subtree get none.
	 */
	readonly delegationGrantsRevoked?: number;
}

function sameRef(left: ResourceRef, right: ResourceRef): boolean {
	return left.type === right.type && left.id === right.id;
}

/**
 * Revoke every direct resource membership a user holds in an organization, after Better Auth
 * removed them from it. Authorization never depended on this: every Sharing operation already
 * rechecks current organization membership, so a removed user lost access the moment the member
 * row went. This removes the stale membership rows, so that re-adding the same user to the
 * organization later does not silently bring their old resource access back.
 *
 * Each revocation is an ordinary `revokeMember` command executed as the resource's owner, guarded
 * by `expectedSharingRevision` from the snapshot and preceded by a current non-membership check so
 * a delayed cleanup never revokes access granted after the user rejoined the organization. It is
 * audited (`member.revoked`), bumps the sharing revision, and is fenced and delivered like any
 * other revocation. Owned resources are counted, not changed.
 *
 * With delegated operations enabled, it first revokes every live delegation grant in the
 * organization whose represented subject, issuer or delegate is the user, in one transaction that
 * holds `SHARE` on Better Auth's member table (a re-add waits for it) and skips the cleanup
 * (`MEMBER_ACTIVE`) when the user is a member again. Each grant is revoked as its issuer, the
 * shallowest first, so the audit names that issuer; descendants swept with a subtree get no event
 * of their own. Until then the membership fence already refuses the user's delegated operations;
 * the cleanup keeps a later re-add from reviving the grants.
 *
 * A failure on one resource or resource type (for example a transient storage error, or a
 * hierarchy-enrolled tenant where direct flat adapter enumeration throws
 * `HierarchyUnavailableError`) does not abort remaining resources or resource types; after all
 * types have been processed, the function throws an `Error` carrying the underlying failure(s) as
 * `cause` and the partial `MemberAccessRemoval` summary as `result`.
 *
 * A delegated kit with `betterAuthTables.schema` checks, in each of its transactions before any
 * membership read, that the connection resolves Better Auth's `user` and `member` to that schema's
 * relations. The delegation-grant cleanup is the first transaction and commits before the direct
 * revocations start, each of which is a transaction of its own. A transaction that sees a mismatch
 * revokes nothing, and the cleanup stops there, because the user may still be a member in the table
 * Better Auth writes: it throws an `Error` whose `cause` is the mismatch and whose `result` counts
 * what earlier transactions revoked. A mismatch present when the cleanup starts is seen by the
 * grant cleanup, so nothing is revoked; one that first appears partway leaves the revocations
 * already committed in place, and `result` reports them.
 *
 * `rolebook(kit)` calls this after Better Auth's `/organization/remove-member` and
 * `/organization/leave`; call it yourself when a member row is deleted any other way.
 */
export async function removeMemberAccess(
	kit: AnyBetterAuthSharingKit,
	event: { readonly organizationId: string; readonly userId: string },
): Promise<MemberAccessRemoval> {
	if (!isKit(kit))
		throw new RolebookConfigurationError(
			"FOREIGN_KIT",
			"removeMemberAccess() requires a kit built by createBetterAuthSharing()",
		);
	let captured: { readonly organizationId: string; readonly userId: string } | undefined;
	// The same validation as the hook adapter: bounded, non-empty IDs, frozen before any read.
	await createBetterAuthMemberRemovedHandler({
		onMemberRemoved: (removed) => {
			captured = removed;
		},
	})({ organization: { id: event?.organizationId }, member: { userId: event?.userId } });
	const { organizationId: tenantId, userId } = captured as NonNullable<typeof captured>;
	const subject: ResourceRef = Object.freeze({ type: USER, id: userId });
	const sharing = kit.sharing;
	let revoked = 0;
	let owned = 0;
	const refused: Record<string, number> = {};
	const failures: unknown[] = [];
	const summarize = (): MemberAccessRemoval =>
		Object.freeze({
			revoked,
			owned,
			refused: Object.freeze({ ...refused }),
			...(delegationGrantsRevoked === undefined ? {} : { delegationGrantsRevoked }),
		});
	// Better Auth's tables resolved to other relations than the kit names: the kit cannot tell who
	// is still a member, so the cleanup stops here, reported once, with nothing more revoked. What
	// earlier transactions committed stays, and `result` counts it.
	const stop = (mismatch: BetterAuthRelationMismatchError): never => {
		const error = new Error(
			`Member access removal stopped for ${userId} in ${tenantId}: ${mismatch.message}`,
			{ cause: mismatch },
		) as Error & { readonly result: MemberAccessRemoval };
		Object.defineProperty(error, "result", { value: summarize(), enumerable: true });
		throw error;
	};
	const recordRefusal = (code: string) => {
		refused[code] = (refused[code] ?? 0) + 1;
	};
	// Delegation grants first, in one transaction that holds SHARE on Better Auth's member table:
	// a re-add waits for it, and a user who is a member again keeps every grant. Its relation check
	// is the cleanup's first: a mismatch present from the start stops everything before anything is
	// revoked (every delegated kit has this cleanup, and only delegated kits check relations).
	const cleanup = kitDelegationCleanup(kit);
	let delegationGrantsRevoked: number | undefined;
	if (cleanup !== undefined) {
		delegationGrantsRevoked = 0;
		try {
			const outcome = await cleanup(tenantId, userId);
			if (outcome.memberActive) recordRefusal("MEMBER_ACTIVE");
			else delegationGrantsRevoked = outcome.revoked;
		} catch (error) {
			if (error instanceof BetterAuthRelationMismatchError) stop(error);
			failures.push(error);
		}
	}
	for (const [type, adapter] of Object.entries(kit.adapters)) {
		try {
			let cursor: string | undefined;
			for (;;) {
				const page = await adapter.listCandidates({
					tenantId,
					principals: [subject],
					includeAllTenantResources: false,
					resourceIds: [],
					limit: PAGE_LIMIT,
					...(cursor === undefined ? {} : { cursor }),
				});
				const resourceIds = page.candidates.map((candidate) => candidate.resourceId);
				let snapshots: readonly Awaited<ReturnType<typeof adapter.readAccessBatch>>[number][];
				if (resourceIds.length === 0) {
					snapshots = [];
				} else {
					try {
						snapshots = await adapter.readAccessBatch({
							tenantId,
							resourceIds,
							requiredEligibleSubjects: [],
						});
					} catch {
						// One bad resource snapshot must not skip healthy siblings or later pages.
						const recovered: Awaited<ReturnType<typeof adapter.readAccessBatch>>[number][] = [];
						for (const resourceId of resourceIds) {
							try {
								const single = await adapter.readAccessBatch({
									tenantId,
									resourceIds: [resourceId],
									requiredEligibleSubjects: [],
								});
								recovered.push(...single);
							} catch (resourceError) {
								failures.push(resourceError);
							}
						}
						snapshots = recovered;
					}
				}
				for (const snapshot of snapshots) {
					if (sameRef(snapshot.ownership.subject, subject)) {
						owned += 1;
						continue;
					}
					if (!snapshot.memberships.some((membership) => sameRef(membership.subject, subject)))
						continue;
					try {
						// Positively confirm no `member` row exists in Better Auth both before invoking Sharing
						// and inside `applyMutation`'s own transaction boundary so a concurrent rejoin cannot
						// slip in between the pre-check and the revocation commit.
						if (await kitHasOrganizationMember(kit, tenantId, userId)) {
							recordRefusal("MEMBER_ACTIVE");
							continue;
						}
						const { value: result, memberActive } = await runWithMemberRemovalAbsenceGuard(
							kit,
							tenantId,
							userId,
							() =>
								sharing.forTenant({ tenantId, actor: snapshot.ownership.subject }).execute({
									kind: "revokeMember",
									resource: { type, id: snapshot.resourceId },
									subject,
									expectedSharingRevision: snapshot.sharingRevision,
									// A fresh key per removal: a later removal of the same user, after a re-add and a
									// new grant, must revoke again rather than replay this one.
									idempotencyKey: `rolebook-member-removed-${globalThis.crypto.randomUUID()}`,
								} as never),
						);
						if (result.ok) revoked += 1;
						else if (memberActive) recordRefusal("MEMBER_ACTIVE");
						else recordRefusal(result.code);
					} catch (error) {
						if (error instanceof BetterAuthRelationMismatchError) throw error;
						failures.push(error);
					}
				}
				if (page.exhausted || page.nextCursor === undefined) break;
				cursor = page.nextCursor;
			}
		} catch (error) {
			if (error instanceof BetterAuthRelationMismatchError) stop(error);
			failures.push(error);
		}
	}
	const summary = summarize();
	if (failures.length > 0) {
		const cause =
			failures.length === 1
				? failures[0]
				: new AggregateError(
						failures,
						`Member access removal failed across ${failures.length} operations`,
					);
		const error = new Error(
			`Member access removal encountered ${failures.length} error(s) for ${userId} in ${tenantId}`,
			{ cause },
		) as Error & { readonly result: MemberAccessRemoval };
		Object.defineProperty(error, "result", { value: summary, enumerable: true });
		throw error;
	}
	return summary;
}

/**
 * The Better Auth paths after which a member row no longer exists, each served as a `POST`. The
 * plugin's `init` checks that Better Auth routes a `POST` at both to an endpoint with exactly that
 * path, so an upstream rename refuses startup instead of silently disabling the cleanup.
 */
export const MEMBER_REMOVAL_PATHS: ReadonlySet<string> = new Set([
	"/organization/remove-member",
	"/organization/leave",
]);

/**
 * Better Auth's own endpoint keys that `getEndpoints()` (better-auth/api) spreads after the plugin
 * endpoints, so a plugin endpoint under one of these keys is never served.
 */
const CORE_KEYS_AFTER_PLUGINS: readonly string[] = ["ok", "error"];

/**
 * Whether Better Auth's router adds a route that a `POST` request matches for this endpoint, decided
 * as better-call's `createRouter()` (1.4.4 to 1.4.6, the releases Better Auth 1.7.14 to 1.7.30 pin)
 * and rou3 0.9 do: an endpoint without `options` is not routed, and neither is one whose
 * `options.metadata.SERVER_ONLY` is set; each of `options.method` (a string or a list) is added
 * upper-cased, so `"post"` routes `POST`, while `"*"` is a literal method no request has; an
 * undefined method or `""` matches every method. A top-level `method` is not read: Better Auth's
 * `toAuthEndpoints()` copies only `path` and `options` to the routed endpoint.
 */
function routedForPost(endpoint: unknown): boolean {
	const options = (endpoint as { readonly options?: unknown } | null | undefined)?.options;
	if (!options || typeof options !== "object") return false;
	const routed = options as {
		readonly method?: unknown;
		readonly metadata?: { readonly SERVER_ONLY?: unknown };
	};
	if (routed.metadata?.SERVER_ONLY) return false;
	const methods: readonly unknown[] = Array.isArray(routed.method)
		? routed.method
		: [routed.method];
	return methods.some(
		(method) =>
			method === undefined ||
			(typeof method === "string" && (method === "" || method.toUpperCase() === "POST")),
	);
}

/**
 * The entries of `MEMBER_REMOVAL_PATHS` that Better Auth would not serve with these plugins. The
 * effective endpoint map is built the way Better Auth's `getEndpoints()` builds it: every plugin's
 * `endpoints` object spread in plugin order, so a later plugin's endpoint replaces an earlier one
 * under the same key, then the core keys spread after them. A path is served when an endpoint left
 * in that map has exactly that string `path` and its route matches a `POST` request (see
 * `routedForPost`). The member-removal cleanup is an after-hook that matches the endpoint's own
 * `path`, so these do not count: an endpoint that moved the removal `POST` elsewhere and left, say, a
 * `GET` at the old path; an endpoint that answers only `auth.api` (`SERVER_ONLY`) or no request at
 * all (`"*"`, or a `method` outside `options`); and a parameter or wildcard route that would match
 * the path, since the hook sees its pattern, not the path. Better Auth's core endpoints spread
 * before the plugins never serve an `/organization/*` path, so they cannot satisfy the check.
 *
 * The application's `disabledPaths` is not read: a removal path listed there answers 404 over HTTP,
 * but the endpoint stays callable through `auth.api`, and Better Auth runs the same after-hooks for
 * those calls, so the cleanup still runs after every removal at that path.
 */
export function missingMemberRemovalPaths(
	plugins: readonly { readonly endpoints?: unknown }[],
): string[] {
	// A Map keyed like the spread object: a later plugin's entry replaces an earlier one's.
	const effective = new Map<string, unknown>();
	for (const plugin of plugins) {
		const endpoints = plugin.endpoints;
		if (typeof endpoints === "object" && endpoints !== null)
			for (const [key, endpoint] of Object.entries(endpoints)) effective.set(key, endpoint);
	}
	const served = new Set<string>();
	for (const [key, endpoint] of effective) {
		if (CORE_KEYS_AFTER_PLUGINS.includes(key)) continue;
		const path = (endpoint as { readonly path?: unknown } | null | undefined)?.path;
		if (typeof path === "string" && routedForPost(endpoint)) served.add(path);
	}
	return [...MEMBER_REMOVAL_PATHS].filter((path) => !served.has(path));
}

/**
 * The removed member an organization endpoint answered with: `{ member }` from
 * `/organization/remove-member`, the member itself from `/organization/leave`. An error answer, or
 * anything without both IDs as strings, is no removal.
 */
export function removedMember(
	returned: unknown,
): { readonly organizationId: string; readonly userId: string } | undefined {
	if (typeof returned !== "object" || returned === null) return undefined;
	const wrapped = (returned as { readonly member?: unknown }).member;
	const member = typeof wrapped === "object" && wrapped !== null ? wrapped : returned;
	const organizationId = (member as { readonly organizationId?: unknown }).organizationId;
	const userId = (member as { readonly userId?: unknown }).userId;
	return typeof organizationId === "string" && typeof userId === "string"
		? { organizationId, userId }
		: undefined;
}
