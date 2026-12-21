import type { ResourceRef } from "@rolebook/core";
import { createBetterAuthMemberRemovedHandler } from "@rolebook/sharing-better-auth";
import { RolebookConfigurationError } from "./errors.js";
import {
	type OrganizationBetterAuthSharingKit,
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
	// oxlint-disable-next-line typescript/no-explicit-any
	kit: OrganizationBetterAuthSharingKit<any>,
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
 * The Better Auth paths after which a member row no longer exists. The cleanup is an after-hook
 * matched on these exact paths and the genuine handlers' operation ids; the plugin's `init` checks that the configured organization plugin's
 * own handlers for them are the ones Better Auth keeps, so an upstream rename or a replacement
 * refuses startup instead of silently disabling the cleanup.
 */
export const MEMBER_REMOVAL_PATHS: ReadonlySet<string> = new Set([
	"/organization/remove-member",
	"/organization/leave",
]);

/**
 * An endpoint path as Better Auth's router files it: better-call's `createRouter` adds every
 * endpoint with rou3's `addRoute(router, method, endpoint.path, endpoint)`, which prefixes a missing
 * leading `/` and drops trailing empty segments, so `organization/leave`, `/organization/leave/`
 * and `/organization/leave` are one route (rou3 0.9.2, `addRoute` and `splitRoute`). The request
 * side is the same: `findRoute` drops one trailing `/` before it looks the path up, and better-call
 * refuses a request path with `//`. Matching is case-sensitive and decodes nothing. `undefined` for
 * a value that is not a string.
 */
export function routedPath(path: unknown): string | undefined {
	if (typeof path !== "string") return undefined;
	const segments = (path.startsWith("/") ? path : `/${path}`).split("/").slice(1);
	while (segments.length > 0 && segments[segments.length - 1] === "") segments.pop();
	return `/${segments.join("/")}`;
}

/**
 * One segment of a route as rou3 0.9.2 files it (`addRoute`, `segmentKey`): a static segment that
 * must equal the request's; a param (`:id`, `*`, or any segment holding `:`, `(` or an unescaped
 * `*`, such as `lea*` or `:id.json`), which takes exactly one segment, or none when it is a bare `*`
 * ending the route; or a wildcard (a segment starting with `**`, `**:name` included), which takes the
 * rest of the path, ignoring any segment after it, and may take none only when it is a bare `**`.
 * A param whose segment is a regular expression or a partial-segment wildcard is matched by rou3
 * against the request's segment; it is modelled here as taking any one segment (`exact: false`),
 * which only finds more matches.
 */
type RouteSegment =
	| { readonly kind: "static"; readonly value: string }
	| { readonly kind: "param"; readonly optional: boolean }
	| { readonly kind: "wildcard"; readonly optional: boolean };

/**
 * rou3 0.9.2's `scanFirstGroup` and `expandGroupDelimiters`: the first `{...}` group, outside
 * parentheses and not escaped, expanded into the paths `addRoute` files instead (`{x}` is `x`, `{x}?`
 * is `x` and nothing, `{x}+` and `{x}*` become the regular expression `(?:x)+` or `(?:x)*` in their
 * segment). `undefined` without a group; a repeated group spanning segments throws, as in rou3.
 */
function expandFirstGroup(path: string): readonly string[] | undefined {
	if (!path.includes("{")) return undefined;
	let open = 0;
	let depth = 0;
	for (; open < path.length; open++) {
		const c = path.charCodeAt(open);
		if (c === 92) open++;
		else if (c === 40) depth++;
		else if (c === 41 && depth > 0) depth--;
		else if (c === 123 && depth === 0) break;
	}
	if (open >= path.length) return undefined;
	let close = open + 1;
	depth = 0;
	for (; close < path.length; close++) {
		const c = path.charCodeAt(close);
		if (c === 92) close++;
		else if (c === 40) depth++;
		else if (c === 41 && depth > 0) depth--;
		else if (c === 125 && depth === 0) break;
	}
	if (close >= path.length) return undefined;
	const modifier = path[close + 1];
	const repeated = modifier === "?" || modifier === "+" || modifier === "*";
	const before = path.slice(0, open);
	const body = path.slice(open + 1, close);
	const after = path.slice(close + (repeated ? 2 : 1));
	if (!repeated) return [before + body + after];
	if (modifier === "?") return [before + body + after, before + after];
	if (body.includes("/")) throw new Error("unsupported group repetition across segments");
	return [`${before}(?:${body})${modifier}${after}`];
}

/** rou3 0.9.2's `hasSegmentWildcard`: an unescaped `*` outside parentheses. */
function hasSegmentWildcard(segment: string): boolean {
	let depth = 0;
	for (let at = 0; at < segment.length; at++) {
		const c = segment.charCodeAt(at);
		if (c === 92) at++;
		else if (c === 40) depth++;
		else if (c === 41 && depth > 0) depth--;
		else if (c === 42 && depth === 0) return true;
	}
	return false;
}

/** rou3 0.9.2's `encodeEscapes` placeholder for an escaped `:`, `(`, `)`, `{` or `}`. */
const ESCAPED = "�";

/** rou3 0.9.2's `segmentKey`, as a RouteSegment (`optional` is settled by the caller). */
function segmentOf(segment: string, last: boolean): RouteSegment {
	if (segment.startsWith("**")) return { kind: "wildcard", optional: segment.length === 2 };
	if (
		segment === "*" ||
		segment.includes(":") ||
		segment.includes("(") ||
		hasSegmentWildcard(segment)
	)
		return { kind: "param", optional: segment === "*" && last };
	if (segment === "\\*") return { kind: "static", value: "*" };
	if (segment === "\\*\\*") return { kind: "static", value: "**" };
	return {
		kind: "static",
		value: segment.replace(/�([A-E])/g, (_, c: string) => ":(){}"["ABCDE".indexOf(c)] as string),
	};
}

/**
 * The segment lists rou3 0.9.2's `addRoute(router, method, pattern)` files for `pattern`: a missing
 * leading `/` added, groups expanded, escapes encoded, trailing empty segments dropped, then each
 * `:name?`, `:name+` or `:name*` modifier expanded (`?`: with and without the segment; `+`: a
 * `**:name` wildcard; `*`: the wildcard and without the segment), each step as rou3 takes it.
 */
function routeShapes(pattern: string): RouteSegment[][] {
	const path = pattern.startsWith("/") ? pattern : `/${pattern}`;
	const grouped = expandFirstGroup(path);
	if (grouped !== undefined) return grouped.flatMap(routeShapes);
	const encoded = path.includes("\\")
		? path.replace(/\\([:(){}])/g, (_, c: string) => ESCAPED + "ABCDE"[":(){}".indexOf(c)])
		: path;
	const segments = encoded.split("/").slice(1);
	while (segments.length > 0 && segments[segments.length - 1] === "") segments.pop();
	for (const [index, segment] of segments.entries()) {
		const last = segment.charCodeAt(segment.length - 1);
		if (last !== 63 && last !== 43 && last !== 42) continue;
		const modified = /^(.*:[\w-]+(?:\([^)]*\))?)([?+*])$/.exec(segment);
		if (modified === null) continue;
		const before = segments.slice(0, index);
		const after = segments.slice(index + 1);
		const base = modified[1] as string;
		const join = (parts: readonly string[]) => `/${parts.join("/")}`;
		if (modified[2] === "?")
			return [join([...before, base, ...after]), join([...before, ...after])].flatMap(routeShapes);
		const name = /:([\w-]+)/.exec(base)?.[1] ?? "_";
		const wildcard = join([...before, `**:${name}`, ...after]);
		return (modified[2] === "+" ? [wildcard] : [wildcard, join([...before, ...after])]).flatMap(
			routeShapes,
		);
	}
	const shape: RouteSegment[] = [];
	for (const [index, segment] of segments.entries()) {
		const key = segmentOf(segment, index === segments.length - 1);
		shape.push(key);
		// rou3 stops reading the route at a wildcard.
		if (key.kind === "wildcard") break;
	}
	return [shape];
}

/**
 * Whether one filed route matches the request segments `path` from `at` on, as rou3 0.9.2's
 * `_lookupTree` walks it: a static segment must equal the request's, a param takes one segment, a
 * wildcard takes the rest; when the request ends, the route must end too, or end in a bare `*` or
 * `**`, which may take nothing.
 */
function shapeMatches(shape: readonly RouteSegment[], path: readonly string[]): boolean {
	for (const [index, segment] of shape.entries()) {
		if (segment.kind === "wildcard") return index < path.length || segment.optional;
		if (index === path.length)
			return segment.kind === "param" && segment.optional && index === shape.length - 1;
		if (segment.kind === "static" && segment.value !== path[index]) return false;
	}
	return shape.length === path.length;
}

/**
 * Whether Better Auth's router could match `path` (a member-removal path: static segments, no
 * trailing `/`) to an endpoint declaring `pattern`, whatever `advanced.skipTrailingSlashes` says.
 * better-call's `createRouter` files every endpoint with rou3's `addRoute(router, method,
 * endpoint.path, endpoint)` and looks requests up with `findRoute`; this follows rou3 0.9.2 segment by
 * segment (routeShapes, shapeMatches): `/organization/:orgId/invitations` or `/organization/leave/:x`
 * can never take `/organization/leave`, while `/organization/:action`, `/organization/*`,
 * `/organization/leave/*` (a bare trailing `*` may take nothing), `/organization/**`, `/**` and
 * `/:a/:b` can. A param holding a regular expression or a partial-segment wildcard (`lea*`) is taken
 * to match any one segment, the segments around it still being compared. rou3 prefers a static route
 * over a dynamic one, but that order is an implementation detail of one release, so a dynamic route
 * that could reach the path counts (fail closed). A trailing-slash variant is the same route
 * (routedPath). Any other non-empty value that is not a string, or a pattern rou3 would refuse to
 * file, counts as matching. An absent or empty path is never routed.
 */
export function routeMayMatch(pattern: unknown, path: string): boolean {
	if (pattern === undefined || pattern === null || pattern === "") return false;
	if (typeof pattern !== "string") return true;
	const target = path.split("/").slice(1);
	let shapes: RouteSegment[][];
	try {
		shapes = routeShapes(pattern);
	} catch {
		return true;
	}
	return shapes.some((shape) => shapeMatches(shape, target));
}

/**
 * Better Auth's own endpoint keys that `getEndpoints()` (better-auth/api) spreads after the plugin
 * endpoints, so a plugin endpoint under one of these keys is replaced and never runs.
 */
const CORE_KEYS_AFTER_PLUGINS: readonly string[] = ["ok", "error"];

/**
 * Why automatic member-removal cleanup cannot run with these plugins' organization instances, or
 * `undefined` for exactly one (zero is the caller's `ORGANIZATION_PLUGIN_REQUIRED`). Every entry
 * whose `id` is `"organization"` counts, so the same instance registered twice counts twice. With
 * two or more there is no single organization plugin to check: Better Auth's endpoint merge keeps
 * the last instance's handler under each key while its plugin lookup by ID finds the first.
 */
export function memberRemovalOrganizationProblem(
	plugins: readonly { readonly id?: unknown }[],
): string | undefined {
	const count = plugins.filter((plugin) => plugin.id === "organization").length;
	return count > 1
		? `member-removal cleanup needs exactly one Better Auth organization plugin, but ${count} are registered (the same instance registered twice counts twice); register it once, or use memberRemoval: "retain"`
		: undefined;
}

/** Why a member-removal path's handler is not the organization plugin's own. */
export interface MemberRemovalHandlerProblem {
	readonly path: string;
	readonly reason: "missing" | "unsupported" | "replaced" | "ambiguous";
}

/**
 * The operation id Better Auth gives an endpoint under `key` of its merged endpoint map, exactly as
 * its `getOperationId(endpoint, key)` (better-auth/api, `dispatch`) does in 1.7.14 to 1.8.0-beta.13:
 * the endpoint's `options.operationId`, else its OpenAPI `operationId`, else the key. Its endpoint
 * wrapper (`toAuthEndpoints`) puts that value on the context of every dispatch, HTTP and `auth.api`
 * alike, as `operationId`, after the caller's own fields, so a caller cannot choose it; the after-hooks
 * see it there.
 */
function operationIdOf(endpoint: unknown, key: string): unknown {
	const options =
		typeof endpoint === "function" || (typeof endpoint === "object" && endpoint !== null)
			? (endpoint as { readonly options?: unknown }).options
			: undefined;
	const own =
		typeof options === "object" && options !== null
			? (options as {
					readonly operationId?: unknown;
					readonly metadata?: { readonly openapi?: { readonly operationId?: unknown } };
				})
			: undefined;
	return own?.operationId ?? own?.metadata?.openapi?.operationId ?? key;
}

/**
 * Whether Better Auth's router could route a POST to this endpoint: its `options.method` (a string or
 * a list) names `POST` in any case or `*`, or it declares no method the router could read (no
 * options, no method, an empty method, a hole in the list, or a method that is not a string): rou3
 * files an absent or empty method under its default entry, which serves every method. Only an
 * endpoint that declares other methods and none of these is left out.
 */
function mayServePost(endpoint: unknown): boolean {
	const options =
		typeof endpoint === "function" || (typeof endpoint === "object" && endpoint !== null)
			? (endpoint as { readonly options?: unknown }).options
			: undefined;
	const method =
		typeof options === "object" && options !== null
			? (options as { readonly method?: unknown }).method
			: undefined;
	// `Array.from` turns a hole into `undefined`, as the router's own loop over the list reads it.
	const methods: readonly unknown[] = Array.isArray(method) ? Array.from(method) : [method];
	return (
		methods.length === 0 ||
		methods.some(
			(entry) =>
				typeof entry !== "string" ||
				entry === "" ||
				entry.toUpperCase() === "POST" ||
				entry === "*",
		)
	);
}

/**
 * Whether Better Auth's router definitely routes a POST at the endpoint's path to it, read exactly as
 * better-call's `createRouter` (1.4.6) files endpoints with rou3's `addRoute` (0.9.2): an endpoint
 * without `options` is never filed; otherwise each entry of `options.method` (a list, or the one
 * value) is filed under its upper-cased name, an absent entry under `""`, and rou3's `findRoute`
 * serves a POST from the `POST` or the `""` entry only. So `"POST"` in any case, a list naming it,
 * and an absent method (filed under `""`, which serves every method) route a POST; `"*"` (filed as a
 * literal method name, never a wildcard), an empty list and any other value do not. The conservative
 * reading for other endpoints is `mayServePost`.
 */
function servesPost(endpoint: unknown): boolean {
	const options =
		typeof endpoint === "function" || (typeof endpoint === "object" && endpoint !== null)
			? (endpoint as { readonly options?: unknown }).options
			: undefined;
	if (typeof options !== "object" || options === null) return false;
	const method = (options as { readonly method?: unknown }).method;
	const methods: readonly unknown[] = Array.isArray(method) ? Array.from(method) : [method];
	return methods.some(
		(entry) =>
			entry === undefined ||
			(typeof entry === "string" && (entry === "" || entry.toUpperCase() === "POST")),
	);
}

/** What the startup guard found: the problems, and each path's genuine operation ids. */
export interface MemberRemovalEndpoints {
	readonly problems: readonly MemberRemovalHandlerProblem[];
	/**
	 * For each of `MEMBER_REMOVAL_PATHS` without a problem: the operation ids under which Better Auth
	 * dispatches the organization plugin's own handler (one per key it survives under). The cleanup
	 * hook acts only on a dispatch at that path carrying one of them.
	 */
	readonly operations: ReadonlyMap<string, ReadonlySet<unknown>>;
}

/**
 * Whether the sole configured organization plugin's own handler for each of `MEMBER_REMOVAL_PATHS` is
 * the function Better Auth keeps, decided by identity, not by route, and how the cleanup hook tells
 * that handler's dispatches apart. Better Auth (1.7.14 to 1.8.0-beta.13) builds its endpoint map by
 * spreading every plugin's `endpoints` object in plugin order, so a later plugin's entry replaces an
 * earlier one under the same key, then spreads its core `ok` and `error` after them; it keeps each
 * function as it is, and only `auth.api` wraps them afterwards. So, for each path:
 *
 * - `missing`: no organization plugin in `plugins` has a callable endpoint whose `path` is exactly
 *   that path (renamed or removed upstream);
 * - `unsupported`: it has, but none that the router definitely routes a POST to (see `servesPost`):
 *   a release that moved the removal POST elsewhere and left, say, a `GET`, a `"*"` or an empty
 *   method list at the path, whose removals the hook would never see. Of the organization plugin's
 *   endpoints at the path, only those that serve POST are the genuine handler's candidates below;
 * - `replaced`: the organization plugin has one, under some key, but the merged map holds another
 *   value under that key (a later plugin replaced it, or the key is `ok` or `error`);
 * - `ambiguous`: another surviving value in the merged map declares a path Better Auth's router could
 *   match to that path (the same path, a trailing-slash or leading-slash variant, or a param or
 *   wildcard pattern that could cover it: see `routeMayMatch`), and either the router could route a
 *   POST to it (see `mayServePost`: a second POST there competes with the genuine handler for the
 *   route, and rou3 serves the first one registered) or it has one of the genuine handler's
 *   operation ids, so the hook could not tell its dispatches apart.
 *
 * An endpoint at the same path that serves only other methods (a `GET`, say) under its own operation
 * id is accepted: Better Auth dispatches it with its own `operationId`, which the hook does not act
 * on. The key is found on the organization plugin instance itself, so a key renamed upstream with the
 * path unchanged still passes. Neither `SERVER_ONLY` nor the application's `disabledPaths` is read:
 * Better Auth runs the after-hooks for `auth.api` calls as for HTTP requests, with the same
 * `operationId`, so a genuine handler that only `auth.api` reaches still triggers the cleanup. This
 * checks the plugin list visible at initialization; a plugin that rewrites Better Auth's routing
 * options during init is unsupported. Call it after `memberRemovalOrganizationProblem()` has found
 * exactly one organization plugin.
 */
export function memberRemovalEndpoints(
	plugins: readonly { readonly id?: unknown; readonly endpoints?: unknown }[],
): MemberRemovalEndpoints {
	const entries = (endpoints: unknown): [string, unknown][] =>
		typeof endpoints === "object" && endpoints !== null ? Object.entries(endpoints) : [];
	// A Map keyed like the spread object: a later plugin's entry replaces an earlier one's, and the
	// core keys spread after the plugins replace whatever a plugin put there.
	const effective = new Map<string, unknown>();
	for (const plugin of plugins)
		for (const [key, endpoint] of entries(plugin.endpoints)) effective.set(key, endpoint);
	for (const key of CORE_KEYS_AFTER_PLUGINS) effective.delete(key);
	const pathOf = (endpoint: unknown): unknown =>
		(typeof endpoint === "function" || (typeof endpoint === "object" && endpoint !== null)) &&
		"path" in endpoint
			? (endpoint as { readonly path?: unknown }).path
			: undefined;
	const organizations = plugins.filter((plugin) => plugin.id === "organization");
	const problems: MemberRemovalHandlerProblem[] = [];
	const operations = new Map<string, ReadonlySet<unknown>>();
	for (const path of MEMBER_REMOVAL_PATHS) {
		// The organization plugin's own callable handlers for exactly this path, with their keys.
		const own = organizations.flatMap((plugin) =>
			entries(plugin.endpoints).filter(
				([, endpoint]) => typeof endpoint === "function" && pathOf(endpoint) === path,
			),
		);
		if (own.length === 0) {
			problems.push({ path, reason: "missing" });
			continue;
		}
		// The removal is a POST: only an organization endpoint at the path that the router definitely
		// routes a POST to (servesPost) is the handler the cleanup follows.
		const posts = own.filter(([, endpoint]) => servesPost(endpoint));
		if (posts.length === 0) {
			problems.push({ path, reason: "unsupported" });
			continue;
		}
		// The organization handlers Better Auth keeps: the value under their key is the very function.
		const kept = new Set(
			posts.filter(([key, endpoint]) => effective.get(key) === endpoint).map(([, fn]) => fn),
		);
		if (kept.size === 0) {
			problems.push({ path, reason: "replaced" });
			continue;
		}
		const [genuine] = kept;
		// Every key the genuine handler survives under is a dispatch of it, each with its operation id.
		const ids = new Set<unknown>();
		for (const [key, endpoint] of effective)
			if (endpoint === genuine) ids.add(operationIdOf(endpoint, key));
		// Any other surviving value whose path Better Auth's router could match to this one (a
		// trailing-slash variant, a param or wildcard covering it: routeMayMatch) must serve no POST
		// and have its own id.
		const competing = [...effective].some(
			([key, endpoint]) =>
				endpoint !== genuine &&
				routeMayMatch(pathOf(endpoint), path) &&
				(mayServePost(endpoint) || ids.has(operationIdOf(endpoint, key))),
		);
		if (kept.size !== 1 || competing) {
			problems.push({ path, reason: "ambiguous" });
			continue;
		}
		operations.set(path, ids);
	}
	return { problems, operations };
}

/** The problems `memberRemovalEndpoints()` finds, alone. */
export function memberRemovalHandlerProblems(
	plugins: readonly { readonly id?: unknown; readonly endpoints?: unknown }[],
): MemberRemovalHandlerProblem[] {
	return [...memberRemovalEndpoints(plugins).problems];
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
