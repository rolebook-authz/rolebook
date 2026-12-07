import { definePolicy, type RoleAssignment } from "@rolebook/core";
/**
 * TEST-ONLY. The deterministic ROLEBOOK-33 N33-A1 world and the strict-listing acceptance helpers
 * shared by the memory, PostgreSQL 18 and file-WAL SQLite suites, so the three backends run the
 * *same* schedules against the production `listAccess`/`listAccessible` and each adapter's own
 * `runConsistentPage`. Not exported from any package root; never imported by production code.
 *
 * The world (the documented reproduction): fixed resources `r100`…`r119` plus `r200`, of which
 * only `r119` and `r200` are allowed for the actor, plus exactly one extra allowed resource:
 * `r000` in world A (sorts before every fixed ID) or `r300` in world B (sorts after). Each
 * coherent world therefore has three allowed resources. The denied fillers `r100`…`r118` force
 * the bounded scan (`max(limit * 4, 20)` candidates per batch) into a second candidate batch, so
 * a scan whose first batch reads world B and whose second reads world A returns only the common
 * two (`r119`, `r200`) and — the defect — claims `exhausted: true`. A strict page must return
 * exactly one world's three, never the common two with exhaustion.
 */
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type ResourceSharing,
	type SharingAdapter,
	type SharingClock,
	type SharingResourceConfigurations,
	type ConsistentPage,
	type ConsistentPageInput,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";

export const PROTOTYPE_TENANT = "tenant_a";
export const PROTOTYPE_ACTOR = Object.freeze({ type: "user", id: "alice" });
export const PROTOTYPE_OWNER = Object.freeze({ type: "user", id: "owner" });

/** `r100`…`r119` then `r200`, in candidate order on every backend. */
export const FIXED_IDS: readonly string[] = Object.freeze([
	...Array.from({ length: 20 }, (_, index) => `r${100 + index}`),
	"r200",
]);
export const WORLD_A_EXTRA = "r000";
export const WORLD_B_EXTRA = "r300";

/** Allowed IDs of one coherent world, in page order. */
export const WORLD_A_ALLOWED: readonly string[] = Object.freeze([WORLD_A_EXTRA, "r119", "r200"]);
export const WORLD_B_ALLOWED: readonly string[] = Object.freeze(["r119", "r200", WORLD_B_EXTRA]);
/** The torn page's IDs: what no coherent world contains as its complete allowed set. */
export const COMMON_TWO: readonly string[] = Object.freeze(["r119", "r200"]);

/** Whether the world-A/B fixture marks this resource public (allowed via `public_reader`). */
export function isPublicInWorld(extra: string | undefined, id: string): boolean {
	return id === "r119" || id === "r200" || id === extra;
}

/** The prototype worlds' policy (the seed of the versioned suites). */
export const PROTOTYPE_POLICY = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "comment", "manage"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
			],
		},
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:*" }] },
		public_reader: {
			scope: "workspace",
			rules: [
				{
					effect: "allow",
					permission: "project:read",
					where: { fact: "resource.public", operator: "equals", value: true },
				},
			],
		},
	},
});

/** The one assignment the actor holds in every prototype world: read public projects tenant-wide. */
export const ACTOR_ASSIGNMENTS: readonly RoleAssignment[] = Object.freeze([
	Object.freeze({
		subject: PROTOTYPE_ACTOR,
		role: "public_reader",
		scope: Object.freeze({
			resource: Object.freeze({ type: "workspace", id: PROTOTYPE_TENANT }),
			appliesTo: "descendants" as const,
		}),
	}),
]);

/** The actor's complete principal in the prototype worlds (eligible only in the one tenant). */
export function actorPrincipal(tenantId: string): TenantPrincipal {
	return Object.freeze({
		eligible: tenantId === PROTOTYPE_TENANT,
		subject: PROTOTYPE_ACTOR,
		tenantScope: Object.freeze({ type: "workspace", id: tenantId }),
		assignments: ACTOR_ASSIGNMENTS,
	});
}

/**
 * The actor's in-process identity for memory suites: the memory adapter's strict page captures it
 * synchronously in its opening turn (`capturePagePrincipal`). SQL suites resolve the same
 * principal from the local identity projection inside the page transaction instead.
 */
export function harnessIdentity(): TenantIdentityAdapter {
	return {
		async resolvePrincipal(input) {
			return actorPrincipal(input.tenantId);
		},
		capturePagePrincipal(input) {
			return { principal: actorPrincipal(input.tenantId), expiryDependencies: [] };
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
}

/**
 * A real `createSharing` instance over `adapter` (the production adapter, or one wrapped by
 * `observePages` or `unfencedPages`). The canonical production scan and evaluator decide every
 * page. `listingCursorKey` must stay constant across pages whose cursors must remain openable.
 */
export function createStrictSharing(input: {
	readonly adapter: SharingAdapter;
	readonly identity: TenantIdentityAdapter;
	readonly listingCursorKey: string;
	readonly clock?: SharingClock;
}): ResourceSharing<SharingResourceConfigurations> {
	return createSharing({
		definition: strictDefinition(input.adapter),
		identity: input.identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		...(input.clock === undefined ? {} : { clock: input.clock }),
		listingCursorKey: input.listingCursorKey,
	});
}

/** The prototype sharing definition over `adapter` (`policy` defaults to `PROTOTYPE_POLICY`). */
export function strictDefinition(
	adapter: SharingAdapter,
	policy: typeof PROTOTYPE_POLICY = PROTOTYPE_POLICY,
) {
	return defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: {
					viewer: "project_viewer",
					editor: "project_editor",
					blocked: "project_blocked",
				},
				ownershipRole: "project_owner",
				actions: { read: "project:read", comment: "project:comment", manage: "project:manage" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
				adapter,
			},
		},
	});
}

export interface PageHooks {
	/** When a page session opened, before the listing read anything from it. */
	readonly onPage?: (info: {
		readonly evaluatedAt: string;
		readonly principal: TenantPrincipal;
	}) => Promise<void> | void;
	readonly afterCandidateBatch?: (info: {
		readonly batch: number;
		readonly candidateIds: readonly string[];
		readonly exhausted: boolean;
	}) => Promise<void> | void;
	readonly afterHydrateBatch?: (info: {
		readonly batch: number;
		readonly resourceIds: readonly string[];
	}) => Promise<void> | void;
}

export interface PageObservations {
	/** Page sessions opened (one per attempt). */
	pages: number;
	/** `evaluatedAt` of every page, in order. */
	readonly evaluatedAt: string[];
	/** Every hydrated resource ID of the last page, in order. */
	examined: string[];
	/** Session methods kept from the last page, for retained-use tests. */
	last?: ConsistentPage;
}

/**
 * `adapter` with its strict page sessions observed through `hooks`, inside the session (so a hook
 * that awaits holds the page's snapshot open). Every other member is the adapter's own.
 */
export function observePages(
	adapter: SharingAdapter,
	hooks: PageHooks = {},
): SharingAdapter & { readonly observed: PageObservations } {
	const run = adapter.runConsistentPage;
	if (!run) throw new TypeError("adapter has no runConsistentPage");
	const observed: PageObservations = { pages: 0, evaluatedAt: [], examined: [] };
	return {
		...adapter,
		observed,
		runConsistentPage<T>(
			input: ConsistentPageInput,
			operation: (page: ConsistentPage) => Promise<T>,
		): Promise<T> {
			return run.call<
				SharingAdapter,
				[ConsistentPageInput, (page: ConsistentPage) => Promise<T>],
				Promise<T>
			>(adapter, input, async (page) => {
				observed.pages += 1;
				observed.evaluatedAt.push(page.evaluatedAt);
				observed.examined = [];
				observed.last = page;
				let candidateBatch = 0;
				let hydrateBatch = 0;
				await hooks.onPage?.({ evaluatedAt: page.evaluatedAt, principal: page.principal });
				return operation(
					Object.freeze({
						evaluatedAt: page.evaluatedAt,
						principal: page.principal,
						...(page.policyState === undefined ? {} : { policyState: page.policyState }),
						async listCandidates(request) {
							const answer = await page.listCandidates(request);
							candidateBatch += 1;
							await hooks.afterCandidateBatch?.({
								batch: candidateBatch,
								candidateIds: answer.candidates.map((candidate) => candidate.resourceId),
								exhausted: answer.exhausted,
							});
							return answer;
						},
						async readAccessBatch(request) {
							const answer = await page.readAccessBatch(request);
							hydrateBatch += 1;
							observed.examined.push(...request.resourceIds);
							await hooks.afterHydrateBatch?.({
								batch: hydrateBatch,
								resourceIds: request.resourceIds,
							});
							return answer;
						},
					} satisfies ConsistentPage),
				);
			});
		},
	};
}

/**
 * TEST-ONLY. The same adapter with its strict page replaced by one that has NO snapshot: each
 * candidate and hydration read goes to the live adapter as an independent call, the principal is
 * resolved once through the sharing identity's `resolvePrincipal`, and `evaluatedAt` is the JS
 * clock — exactly the evidence the ADR rejects. Two uses only: the sensitivity controls, which
 * must reproduce the torn false-exhaustion page under the same schedule the production capability
 * survives; and contract runs on profiles that cannot offer strict pages at all (PGlite, an
 * in-memory SQLite database), which still exercise the adapter's own reads and the canonical scan
 * there and are never strict-page evidence. Not a production capability; never an opt-out.
 */
export function unfencedPages<TAdapter extends SharingAdapter>(
	adapter: TAdapter,
	hooks: PageHooks = {},
): TAdapter {
	return observePages(
		{
			...adapter,
			async runConsistentPage<T>(
				input: ConsistentPageInput,
				operation: (page: ConsistentPage) => Promise<T>,
			): Promise<T> {
				const principal = await input.identity.resolvePrincipal({
					tenantId: input.tenantId,
					subject: input.subject,
				});
				return operation(
					Object.freeze({
						evaluatedAt: new Date().toISOString(),
						principal,
						listCandidates: (request: Parameters<SharingAdapter["listCandidates"]>[0]) =>
							adapter.listCandidates(request),
						readAccessBatch: (request: Parameters<SharingAdapter["readAccessBatch"]>[0]) =>
							adapter.readAccessBatch(request),
					}),
				);
			},
		},
		hooks,
	) as unknown as TAdapter;
}

/** The resource IDs of a `listAccess` page, in page order. */
export function accessPageIds(page: {
	readonly resources: readonly { readonly resource: { readonly id: string } }[];
}): readonly string[] {
	return page.resources.map((entry) => entry.resource.id);
}

/** The resource IDs of a `listAccessible` page, in page order. */
export function accessiblePageIds(page: {
	readonly resources: readonly { readonly resource: { readonly id: string } }[];
}): readonly string[] {
	return page.resources.map((entry) => entry.resource.id);
}
