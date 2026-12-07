import { describe, expect, test } from "bun:test";
import {
	definePolicy,
	type ResourceRef,
	type RoleAssignment,
	trustedResource,
} from "@rolebook/core";
import { createCursorSealers } from "../src/cursors.js";
import {
	type AccessibleCandidatePage,
	AccessibleListingError,
	AccessListingUnavailableError,
	type AccessPage,
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	InvalidCandidatePageError,
	InvalidCursorError,
	type MemorySharingAdapter,
	type SharingAccessSnapshot,
	type SharingAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import { anyActionCandidatePlan } from "../src/prefilter.js";
import { inProcessIdentity, withPageHooks } from "./page-hooks.js";
import { contractPolicy, createPolicyLab, owner as labOwner, viewer } from "./policy-harness.js";

/*
 * ROLEBOOK-33: `listAccess()` lists the resources of one type on which the bound actor has any
 * configured action allowed, each entry exactly what `permissions()` returns for it.
 */

const tenantA = "tenant_a";
const tenantB = "tenant_b";
const alice = Object.freeze({ type: "user", id: "alice" });
const bob = Object.freeze({ type: "user", id: "bob" });
const carol = Object.freeze({ type: "user", id: "carol" });
const owner = Object.freeze({ type: "user", id: "owner" });
const outsider = Object.freeze({ type: "user", id: "outsider" });
const design = Object.freeze({ type: "team", id: "design" });
const isPublic = Object.freeze({
	fact: "resource.public",
	operator: "equals",
	value: true,
} as const);

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "comment", "update", "manage"] },
		folder: { parent: "workspace", actions: ["browse", "manage"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		// Only a non-read action: listed by listAccess, never by listAccessible({ action: "read" }).
		project_commenter: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:comment" }],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:comment" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		// A deny that removes every action.
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:*" }] },
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] },
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:browse" }] },
		public_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "project:read", where: isPublic }],
		},
	},
});

type Actions = "read" | "comment" | "update" | "manage";
const projectActions: readonly Actions[] = ["read", "comment", "update", "manage"];

function assignment(
	subject: ResourceRef,
	role: string,
	resource: ResourceRef,
	appliesTo: "self" | "descendants" = "self",
): RoleAssignment {
	return Object.freeze({
		subject,
		role,
		scope: Object.freeze({ resource: Object.freeze({ ...resource }), appliesTo }),
	});
}

interface World {
	readonly projects: MemorySharingAdapter;
	readonly folders: MemorySharingAdapter;
	readonly calls: {
		identity: number;
		candidates: number;
		hints: Array<Parameters<SharingAdapter["listCandidates"]>[0]>;
	};
	readonly ineligible: Set<string>;
	readonly assignments: Map<string, readonly RoleAssignment[]>;
	readonly clock: { value: number };
	sharing(
		listingCursorKey?: string,
		wrap?: (adapter: SharingAdapter) => SharingAdapter,
	): ReturnType<typeof createSharing>;
}

function world(): World {
	const clock = { value: Date.parse("2026-01-01T00:00:00.000Z") };
	const sharedClock = { now: () => new Date(clock.value) };
	const projects = createMemorySharingAdapter({ clock: sharedClock });
	const folders = createMemorySharingAdapter({ clock: sharedClock });
	const calls: World["calls"] = { identity: 0, candidates: 0, hints: [] };
	const ineligible = new Set<string>();
	const assignments = new Map<string, readonly RoleAssignment[]>();
	const invitationTokens = createHmacInvitationTokens(generateInvitationTokenKey());
	function principal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): TenantPrincipal {
		const subject = Object.freeze({ type: input.subject.type, id: input.subject.id });
		return Object.freeze({
			eligible:
				(input.tenantId === tenantA || input.tenantId === tenantB) &&
				subject.id !== outsider.id &&
				!ineligible.has(subject.id),
			subject,
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: assignments.get(`${input.tenantId}:${subject.id}`) ?? Object.freeze([]),
			...(subject.id === alice.id ? { groups: Object.freeze([design]) } : {}),
		});
	}
	function sharing(
		listingCursorKey?: string,
		wrap: (adapter: SharingAdapter) => SharingAdapter = (adapter) => adapter,
	) {
		// Listing reads through the page session, so the session's reads are what is counted.
		const counted: SharingAdapter = wrap(
			withPageHooks(projects, {
				afterListCandidates: ({ input }) => {
					calls.candidates += 1;
					calls.hints.push(input);
				},
			}),
		);
		return createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: {
							viewer: "project_viewer",
							commenter: "project_commenter",
							editor: "project_editor",
							blocked: "project_blocked",
						},
						ownershipRole: "project_owner",
						actions: {
							read: "project:read",
							comment: "project:comment",
							update: "project:update",
							manage: "project:manage",
						},
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: counted,
					},
					folder: {
						memberRoles: { viewer: "folder_viewer" },
						ownershipRole: "folder_owner",
						actions: { browse: "folder:browse" },
						management: {
							members: "folder:manage",
							invitations: "folder:manage",
							ownership: "folder:manage",
						},
						adapter: folders,
					},
				},
			}),
			identity: {
				async resolvePrincipal(input): Promise<TenantPrincipal> {
					calls.identity += 1;
					return principal(input);
				},
				// The memory adapter's strict pages capture the actor in their opening turn.
				capturePagePrincipal(input) {
					calls.identity += 1;
					return { principal: principal(input), expiryDependencies: [] };
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens,
			clock: sharedClock,
			...(listingCursorKey === undefined ? {} : { listingCursorKey }),
		});
	}
	return { projects, folders, calls, ineligible, assignments, clock, sharing };
}

function seedProject(
	target: MemorySharingAdapter,
	tenantId: string,
	id: string,
	options: {
		readonly owner?: { readonly type: string; readonly id: string };
		readonly memberships?: readonly {
			readonly subject: ResourceRef;
			readonly role: string;
			readonly expiresAt?: Date;
		}[];
		readonly public?: boolean;
		readonly type?: "project" | "folder";
	} = {},
): void {
	const type = options.type ?? "project";
	target.seed({
		tenantId,
		resourceId: id,
		resource: trustedResource({ type, id }, [{ type: "workspace", id: tenantId }], {
			public: options.public === true,
		}),
		owner: options.owner ?? owner,
		memberships: options.memberships ?? [],
	});
}

/** The seeded world of A1: every kind of access, and none. */
function seededWorld(): World & { readonly ids: Record<string, readonly string[]> } {
	const w = world();
	const past = new Date(w.clock.value - 1);
	const later = new Date(w.clock.value + 3_600_000);
	seedProject(w.projects, tenantA, "p_owned", { owner: alice });
	seedProject(w.projects, tenantA, "p_viewer", {
		memberships: [{ subject: alice, role: "viewer" }],
	});
	seedProject(w.projects, tenantA, "p_commenter", {
		memberships: [{ subject: alice, role: "commenter" }],
	});
	seedProject(w.projects, tenantA, "p_team", {
		memberships: [{ subject: design, role: "editor" }],
	});
	seedProject(w.projects, tenantA, "p_expiring", {
		memberships: [{ subject: alice, role: "editor", expiresAt: later }],
	});
	seedProject(w.projects, tenantA, "p_expired", {
		memberships: [{ subject: alice, role: "editor", expiresAt: past }],
	});
	seedProject(w.projects, tenantA, "p_denied", {
		memberships: [{ subject: alice, role: "editor" }],
	});
	seedProject(w.projects, tenantA, "p_blocked", {
		memberships: [
			{ subject: alice, role: "viewer" },
			{ subject: design, role: "blocked" },
		],
	});
	seedProject(w.projects, tenantA, "p_assigned");
	seedProject(w.projects, tenantA, "p_private", {
		memberships: [{ subject: bob, role: "editor" }],
	});
	seedProject(w.projects, tenantA, "p_public", { public: true });
	seedProject(w.projects, tenantB, "p_tenant_b", {
		owner: alice,
		memberships: [{ subject: carol, role: "editor" }],
	});
	seedProject(w.projects, tenantB, "p_public_b", { public: true });
	seedProject(w.folders, tenantA, "p_folder", { owner: alice, type: "folder" });
	w.assignments.set(
		`${tenantA}:${alice.id}`,
		Object.freeze([
			assignment(alice, "project_viewer", { type: "project", id: "p_assigned" }),
			assignment(alice, "project_blocked", { type: "project", id: "p_denied" }),
		]),
	);
	w.assignments.set(
		`${tenantA}:${carol.id}`,
		Object.freeze([
			assignment(carol, "public_reader", { type: "workspace", id: tenantA }, "descendants"),
		]),
	);
	w.assignments.set(
		`${tenantB}:${carol.id}`,
		Object.freeze([
			assignment(carol, "public_reader", { type: "workspace", id: tenantB }, "descendants"),
		]),
	);
	const tenantAIds = [
		"p_owned",
		"p_viewer",
		"p_commenter",
		"p_team",
		"p_expiring",
		"p_expired",
		"p_denied",
		"p_blocked",
		"p_assigned",
		"p_private",
		"p_public",
	];
	const everyId = [...tenantAIds, "p_tenant_b", "p_public_b", "p_folder", "p_missing"];
	return Object.assign(w, { ids: { tenantAIds, everyId } });
}

type Tenant = ReturnType<ReturnType<typeof createSharing>["forTenant"]>;

async function traverse(
	tenant: Tenant,
	limit: number,
	type: string = "project",
): Promise<{ readonly pages: AccessPage[]; readonly entries: AccessPage["resources"] }> {
	const pages: AccessPage[] = [];
	let cursor: string | undefined;
	for (let calls = 0; calls < 500; calls += 1) {
		const page = await tenant.listAccess({
			type: type as "project",
			limit,
			...(cursor === undefined ? {} : { cursor }),
		});
		pages.push(page);
		expect(page.resources.length).toBeLessThanOrEqual(limit);
		if (page.exhausted) {
			expect(page.nextCursor).toBeUndefined();
			return { pages, entries: pages.flatMap((each) => each.resources) };
		}
		expect(typeof page.nextCursor).toBe("string");
		cursor = page.nextCursor;
	}
	throw new Error("listAccess did not exhaust");
}

/** Every resource `permissions()` answers `ok: true` for, keyed by ID, in one tenant. */
async function permitted(tenant: Tenant, ids: readonly string[]): Promise<Map<string, unknown>> {
	const found = new Map<string, unknown>();
	for (const id of ids) {
		const result = await tenant.permissions({ resource: { type: "project", id } });
		if (result.ok) found.set(id, result.permissions);
	}
	return found;
}

describe("listAccess equals the resources permissions() evaluates (A1, A2, A5)", () => {
	test("over owners, members, teams, assignments, expiry, denies, other tenants and types", async () => {
		const w = seededWorld();
		const instance = w.sharing();
		for (const [actor, tenantId, expected] of [
			[
				alice,
				tenantA,
				["p_owned", "p_viewer", "p_commenter", "p_team", "p_expiring", "p_assigned"],
			],
			[carol, tenantA, ["p_public"]],
			[bob, tenantA, ["p_private"]],
			[owner, tenantA, w.ids.tenantAIds?.filter((id) => id !== "p_owned") as readonly string[]],
			[alice, tenantB, ["p_tenant_b"]],
			[carol, tenantB, ["p_tenant_b", "p_public_b"]],
		] as const) {
			const tenant = instance.forTenant({ tenantId, actor });
			const allowed = await permitted(tenant, w.ids.everyId as readonly string[]);
			expect([...allowed.keys()].sort()).toEqual([...expected].sort());
			for (const limit of [1, 3, 100]) {
				const { entries } = await traverse(tenant, limit);
				const ids = entries.map((entry) => entry.resource.id);
				// Exactly once, and exactly the set permissions() answers ok: true for.
				expect(new Set(ids).size).toBe(ids.length);
				expect([...ids].sort()).toEqual([...allowed.keys()].sort());
				for (const entry of entries) {
					expect(entry).toEqual(allowed.get(entry.resource.id) as never);
					expect(Object.keys(entry.allowed)).toEqual([...projectActions]);
					expect(Object.values(entry.allowed).some(Boolean)).toBe(true);
					expect(Object.isFrozen(entry)).toBe(true);
					expect(entry.policyVersion).toBeUndefined();
				}
			}
		}
	});

	test("a resource with only a non-read action is listed; listAccessible(read) omits it", async () => {
		const w = seededWorld();
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: alice });
		const { entries } = await traverse(tenant, 100);
		const commenter = entries.find((entry) => entry.resource.id === "p_commenter");
		expect(commenter?.allowed).toEqual({
			read: false,
			comment: true,
			update: false,
			manage: false,
		} as never);
		expect(commenter?.decisions.read?.allowed).toBe(false);
		const readable = await tenant.listAccessible({ type: "project", action: "read", limit: 100 });
		expect(readable.resources.map(({ resource }) => resource.id)).not.toContain("p_commenter");
		// Nothing about the resources with no allowed action is returned.
		const serialized = JSON.stringify(entries);
		for (const hidden of ["p_expired", "p_denied", "p_blocked", "p_private", "p_public"])
			expect(serialized).not.toContain(hidden);
	});

	test("an expired membership stops listing once the shared clock passes its expiry", async () => {
		const w = seededWorld();
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: alice });
		expect((await traverse(tenant, 100)).entries.map((entry) => entry.resource.id)).toContain(
			"p_expiring",
		);
		w.clock.value += 7_200_000;
		const ids = (await traverse(tenant, 100)).entries.map((entry) => entry.resource.id);
		expect(ids).not.toContain("p_expiring");
		expect((await tenant.permissions({ resource: { type: "project", id: "p_expiring" } })).ok).toBe(
			false,
		);
	});

	test("lists in listAccessible's order and only the other type for that type", async () => {
		const w = seededWorld();
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: owner });
		const access = (await traverse(tenant, 100)).entries.map((entry) => entry.resource.id);
		const readable = await tenant.listAccessible({ type: "project", action: "read", limit: 100 });
		expect(access).toEqual(readable.resources.map(({ resource }) => resource.id));
		const folders = await w
			.sharing()
			.forTenant({ tenantId: tenantA, actor: alice })
			.listAccess({ type: "folder", limit: 10 });
		expect(folders.resources.map((entry) => entry.resource)).toEqual([
			{ type: "folder", id: "p_folder" },
		]);
		expect(folders.resources[0]?.allowed).toEqual({ browse: true } as never);
	});

	test("candidates come from the union of the per-action plans, a superset filter only", async () => {
		const w = seededWorld();
		await w.sharing().forTenant({ tenantId: tenantA, actor: alice }).listAccess({
			type: "project",
			limit: 100,
		});
		const hint = w.calls.hints.at(-1);
		expect(hint?.includeAllTenantResources).toBe(false);
		// The blocked assignment can grant nothing, so it adds no hint; the viewer assignment does.
		expect(hint?.resourceIds).toEqual(["p_assigned"]);
		// Every member-role label that may grant some action, and only those.
		expect([...(hint?.memberRoles ?? [])].sort()).toEqual(["commenter", "editor", "viewer"]);
		expect(hint?.principals).toEqual([alice, design]);
		await w.sharing().forTenant({ tenantId: tenantA, actor: carol }).listAccess({
			type: "project",
			limit: 100,
		});
		const tenantWide = w.calls.hints.at(-1);
		expect(tenantWide?.includeAllTenantResources).toBe(true);
		expect(tenantWide?.resourceIds).toEqual([]);
		expect(tenantWide?.memberRoles).toBeUndefined();
	});

	test("a candidate the adapter offers is still decided canonically: no false grant", async () => {
		const w = seededWorld();
		// An adapter that offers every tenant resource whatever the hint is still only a filter.
		const tenant = w
			.sharing(undefined, (adapter) => ({
				...adapter,
				listCandidates: (input) =>
					adapter.listCandidates({ ...input, includeAllTenantResources: true }),
			}))
			.forTenant({ tenantId: tenantA, actor: alice });
		const ids = (await traverse(tenant, 2)).entries.map((entry) => entry.resource.id);
		expect([...ids].sort()).toEqual(
			["p_assigned", "p_commenter", "p_expiring", "p_owned", "p_team", "p_viewer"].sort(),
		);
	});
});

describe("the any-action candidate plan (S33-4)", () => {
	const unionPolicy = definePolicy({
		resources: {
			workspace: { actions: ["read"] },
			project: { parent: "workspace", actions: ["read", "comment", "manage"] },
		},
		roles: {
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			project_commenter: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:comment" }],
			},
			workspace_commenter: {
				scope: "workspace",
				rules: [{ effect: "allow", permission: "project:comment" }],
			},
		},
	});
	const principalWith = (assignments: readonly RoleAssignment[]): TenantPrincipal =>
		Object.freeze({
			eligible: true,
			subject: alice,
			tenantScope: Object.freeze({ type: "workspace", id: tenantA }),
			assignments,
		});
	function configuration(memberRoles: Record<string, string>) {
		return {
			memberRoles,
			ownershipRole: "project_owner",
			actions: { read: "project:read", comment: "project:comment", manage: "project:manage" },
			management: {
				members: "project:manage",
				invitations: "project:manage",
				ownership: "project:manage",
			},
			adapter: createMemorySharingAdapter(),
		};
	}

	test("never truncates: resource hints of every action are kept, oversized role filters are omitted", () => {
		// 128 viewer and 128 commenter assignments: two plans, 256 distinct hints in all.
		const assignments = Array.from({ length: 256 }, (_, index) =>
			assignment(alice, index % 2 === 0 ? "project_viewer" : "project_commenter", {
				type: "project",
				id: `p${index}`,
			}),
		);
		// 300 labels may grant some action: more than an adapter accepts, so the filter is omitted.
		const labels = Object.fromEntries(
			Array.from({ length: 300 }, (_, index) => [
				`label_${index}`,
				index % 2 === 0 ? "project_viewer" : "project_commenter",
			]),
		);
		const plan = anyActionCandidatePlan(
			unionPolicy,
			configuration(labels) as never,
			principalWith(assignments),
			"project",
		);
		expect(plan.includeAllTenantResources).toBe(false);
		expect([...plan.resourceIds].sort()).toEqual(
			assignments.map((each) => each.scope.resource.id).sort(),
		);
		expect(plan.memberRoles).toBeUndefined();
		expect(plan.dense).toBe(false);
	});

	test("a tenant-wide grant of a non-first action selects the whole tenant, and is never dense", () => {
		const plan = anyActionCandidatePlan(
			unionPolicy,
			configuration({ viewer: "project_viewer" }) as never,
			principalWith([
				assignment(alice, "workspace_commenter", { type: "workspace", id: tenantA }, "descendants"),
			]),
			"project",
		);
		// Unconditional and deny-free: listAccessible({ action: "comment" }) would be dense.
		expect(plan).toEqual({
			includeAllTenantResources: true,
			resourceIds: [],
			memberRoles: undefined,
			dense: false,
		});
		const unionOfLabels = anyActionCandidatePlan(
			unionPolicy,
			configuration({
				viewer: "project_viewer",
				commenter: "project_commenter",
				none: "project_owner",
			}) as never,
			principalWith([]),
			"project",
		);
		expect([...(unionOfLabels.memberRoles ?? [])].sort()).toEqual(["commenter", "none", "viewer"]);
	});
});

describe("listAccess revalidation compares values exactly", () => {
	const flagPolicy = definePolicy({
		resources: { project: { actions: ["read", "manage"] } },
		roles: {
			// The owner may do everything unless the subject is flagged.
			flag_owner: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:*" },
					{
						effect: "deny",
						permission: "project:*",
						where: { fact: "subject.flag", operator: "equals", value: true },
					},
				],
			},
			flag_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		},
	});

	/**
	 * Alice owns `p1`. The identity adapter answers `flags[n]` as `attributes.flag` on its n-th
	 * resolution and the last one after that; `wrap` may alter the storage adapter.
	 */
	function flagWorld(
		flags: readonly unknown[],
		wrap: (adapter: SharingAdapter) => SharingAdapter = (adapter) => adapter,
		principalAttributes?: Readonly<Record<string, unknown>>,
	) {
		const memory = createMemorySharingAdapter();
		memory.seed({
			tenantId: tenantA,
			resourceId: "p1",
			resource: trustedResource({ type: "project", id: "p1" }, [], {}),
			owner: alice,
		});
		let resolutions = 0;
		const next = (input: {
			readonly tenantId: string;
			readonly subject: { readonly type: string; readonly id: string };
		}): TenantPrincipal => {
			const flag = flags[Math.min(resolutions, flags.length - 1)];
			resolutions += 1;
			return {
				eligible: true,
				// The policy reads `subject.flag` from the subject's attributes.
				subject: { type: input.subject.type, id: input.subject.id, attributes: { flag } },
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
				...(principalAttributes === undefined ? {} : { attributes: principalAttributes }),
			} as TenantPrincipal;
		};
		const sharing = createSharing({
			definition: defineSharing({
				policy: flagPolicy,
				resources: {
					project: {
						memberRoles: { viewer: "flag_viewer" },
						ownershipRole: "flag_owner",
						actions: { read: "project:read", manage: "project:manage" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: wrap(memory),
					},
				},
			}),
			identity: {
				async resolvePrincipal(input): Promise<TenantPrincipal> {
					return next(input);
				},
				capturePagePrincipal(input) {
					return { principal: next(input), expiryDependencies: [] };
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		return {
			tenant: sharing.forTenant({ tenantId: tenantA, actor: alice }),
			memory,
			resolutions: () => resolutions,
		};
	}

	test("a principal holding a value without a fingerprint is never listed: unavailable", async () => {
		// A Map has no faithful fingerprint, so the principal cannot be captured strictly on any
		// attempt: every attempt is unrepresentable, and only then is that the reason.
		for (const [flag, attributes, decided] of [
			// In the subject's attributes, Rolebook Core refuses the subject: permissions() denies.
			[new Map([["a", 1]]), undefined, false],
			// In the principal's own attributes, which only invitation matching reads, Core never
			// sees it: permissions() allows, while listAccess() stays unavailable.
			[null, { profile: new Map([["a", 1]]) }, true],
		] as const) {
			const { tenant, resolutions } = flagWorld([flag], undefined, attributes);
			await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "unrepresentable_identity",
			});
			expect(resolutions()).toBe(3);
			const direct = await tenant.permissions({ resource: { type: "project", id: "p1" } });
			expect(direct.ok).toBe(decided);
		}
	});

	test("an unrepresentable attempt followed by a representable one is not labelled unrepresentable", async () => {
		// Attempt 1 captures a Map, attempt 2 a plain value: the page succeeds on the second.
		const { tenant, resolutions } = flagWorld([new Map([["a", 1]]), null]);
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(page.resources.map((entry) => entry.resource.id)).toEqual(["p1"]);
		expect(resolutions()).toBe(2);
	});

	test("each attempt captures the principal once and decides with that capture", async () => {
		// With `flag: null` the owner is allowed; a later resolution would answer NaN, which makes
		// the subject invalid. The page is decided with its one capture, never a later answer.
		const { tenant, resolutions } = flagWorld([null, Number.NaN]);
		const page = await tenant.listAccess({ type: "project", limit: 10 });
		expect(page.resources.map((entry) => entry.resource.id)).toEqual(["p1"]);
		expect(resolutions()).toBe(1);
		// permissions() now resolves the NaN principal and denies: a later read, a later answer.
		const direct = await tenant.permissions({ resource: { type: "project", id: "p1" } });
		expect(direct).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
	});

	test("a hydrated batch missing, repeating or replacing a candidate is corrupt, never a shorter page", async () => {
		for (const mapBatch of [
			() => [],
			(snapshots: readonly SharingAccessSnapshot[]) => [...snapshots, ...snapshots],
			(snapshots: readonly SharingAccessSnapshot[]) =>
				snapshots.map((snapshot) => ({ ...snapshot, resourceId: "p_other" })),
			(snapshots: readonly SharingAccessSnapshot[]) =>
				snapshots.map((snapshot) => ({ ...snapshot, tenantId: tenantB })),
		]) {
			const { tenant } = flagWorld([null], (adapter) => withPageHooks(adapter, { mapBatch }));
			await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
				reason: "snapshot_unavailable",
			});
			await expect(
				tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
			).rejects.toMatchObject({ reason: "snapshot_unavailable" });
		}
	});

	test("an invalid or repeated candidate ID inside a snapshot is corrupt, never skipped", async () => {
		for (const mapCandidates of [
			(page: AccessibleCandidatePage) => ({
				...page,
				candidates: page.candidates.map((candidate) => ({ ...candidate, resourceId: "" })),
			}),
			(page: AccessibleCandidatePage) => ({
				...page,
				candidates: page.candidates.map((candidate) => ({
					...candidate,
					resourceId: "x".repeat(10_000),
				})),
			}),
		]) {
			const { tenant } = flagWorld([null], (adapter) => withPageHooks(adapter, { mapCandidates }));
			await expect(tenant.listAccess({ type: "project", limit: 10 })).rejects.toMatchObject({
				reason: "snapshot_unavailable",
			});
		}
		// The same valid ID again on a later candidate page of the same snapshot.
		const repeated = seededWorld();
		let first: string | undefined;
		const tenant = repeated
			.sharing(undefined, (adapter) =>
				withPageHooks(adapter, {
					mapCandidates: (page) => {
						first ??= page.candidates[0]?.resourceId;
						return {
							...page,
							candidates: page.candidates.map((candidate, index) =>
								index === 1 ? { ...candidate, resourceId: first as string } : candidate,
							),
						};
					},
				}),
			)
			.forTenant({ tenantId: tenantA, actor: alice });
		await expect(tenant.listAccess({ type: "project", limit: 100 })).rejects.toMatchObject({
			reason: "snapshot_unavailable",
		});
	});
});

describe("listAccess page consistency: one snapshot per page (S33-3)", () => {
	test("changes committed after the first candidate read do not reach the page; the next page sees them", async () => {
		const w = seededWorld();
		const before = await permitted(w.sharing().forTenant({ tenantId: tenantA, actor: alice }), [
			...(w.ids.everyId as readonly string[]),
			"p_new",
		]);
		let changed = 0;
		const tenant = w
			.sharing(undefined, (adapter) =>
				withPageHooks(adapter, {
					afterListCandidates: ({ call }) => {
						if (call !== 1 || changed > 0) return;
						changed += 1;
						// The identity provider withdraws Alice's assignment to p_assigned.
						w.assignments.set(`${tenantA}:${alice.id}`, Object.freeze([]));
						// A new resource with a membership for Alice appears.
						w.projects.seed({
							tenantId: tenantA,
							resourceId: "p_new",
							resource: trustedResource(
								{ type: "project", id: "p_new" },
								[{ type: "workspace", id: tenantA }],
								{},
							),
							owner,
							memberships: [{ subject: alice, role: "viewer" }],
						});
						// Alice's membership of p_viewer is revoked outright.
						return w.projects
							.applyMutation({
								tenantId: tenantA,
								resourceId: "p_viewer",
								expectedResourceVersion: "1",
								expectedSharingRevision: "1",
								idempotencyKey: "revoke-alice",
								idempotencyFingerprint: "revoke-alice",
								actor: owner,
								requiredEligibleSubjects: [],
								mutation: { kind: "revokeMember", subject: alice },
								audit: {
									id: "audit-revoke-alice",
									tenantId: tenantA,
									resourceType: "project",
									resourceId: "p_viewer",
									actor: owner,
									subject: alice,
									action: "member.revoked",
									occurredAt: new Date(w.clock.value),
									idempotencyKey: "revoke-alice",
								},
							} as never)
							.then((result) => expect(result.status).toBe("applied"));
					},
				}),
			)
			.forTenant({ tenantId: tenantA, actor: alice });
		const page = await tenant.listAccess({ type: "project", limit: 100 });
		// The writer barrier really ran inside the page.
		expect(changed).toBe(1);
		const ids = page.resources.map((entry) => entry.resource.id);
		// Exactly the world before the change: one coherent point, not a mix.
		expect([...ids].sort()).toEqual([...before.keys()].sort());
		expect(ids).toContain("p_assigned");
		expect(ids).toContain("p_viewer");
		expect(ids).not.toContain("p_new");
		// The next page is a new snapshot, after the change.
		const after = (await tenant.listAccess({ type: "project", limit: 100 })).resources.map(
			(entry) => entry.resource.id,
		);
		expect(after).not.toContain("p_assigned");
		expect(after).not.toContain("p_viewer");
		expect(after).toContain("p_new");
	});

	test("a live membership that expires before the page is sealed refuses the attempt; the next decides without it", async () => {
		const w = seededWorld();
		let advanced = 0;
		const observed = withPageHooks(w.projects, {
			afterReadAccessBatch: () => {
				if (advanced > 0) return;
				advanced += 1;
				// Past p_expiring's expiry (an hour after the start), while the page is open.
				w.clock.value += 7_200_000;
			},
		});
		const tenant = w
			.sharing(undefined, () => observed)
			.forTenant({ tenantId: tenantA, actor: alice });
		const page = await tenant.listAccess({ type: "project", limit: 100 });
		expect(advanced).toBe(1);
		// Two page attempts: the first was refused at its seal (expiry_crossed), the second read
		// a new snapshot at the later time, where the membership is already expired.
		expect(observed.counters.pages).toBe(2);
		expect(page.resources.map((entry) => entry.resource.id)).not.toContain("p_expiring");
	});

	test("expiry crossing on every attempt answers expiry_crossed after three attempts", async () => {
		// The memory adapter's clock answers T0 when a page opens and T0 + 20 ms at its seal; the
		// membership expires at T0 + 10 ms, so every attempt crosses it and none is accepted.
		const start = Date.parse("2026-01-01T00:00:00.000Z");
		let readings = 0;
		const memory = createMemorySharingAdapter({
			clock: { now: () => new Date(readings++ % 2 === 0 ? start : start + 20) },
		});
		memory.seed({
			tenantId: tenantA,
			resourceId: "p1",
			resource: trustedResource(
				{ type: "project", id: "p1" },
				[{ type: "workspace", id: tenantA }],
				{},
			),
			owner,
			createdAt: new Date(start),
			memberships: [{ subject: alice, role: "viewer", expiresAt: new Date(start + 10) }],
		});
		readings = 0;
		const observed = withPageHooks(memory);
		const tenant = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter: observed,
					},
				},
			}),
			identity: inProcessIdentity((input) =>
				Object.freeze({
					eligible: true,
					subject: Object.freeze({ type: input.subject.type, id: input.subject.id }),
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze([]),
				}),
			),
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		}).forTenant({ tenantId: tenantA, actor: alice });
		const failure = await tenant.listAccess({ type: "project", limit: 10 }).catch((error) => error);
		expect(failure).toBeInstanceOf(AccessListingUnavailableError);
		expect(failure).toMatchObject({ code: "ACCESS_LISTING_UNAVAILABLE", reason: "expiry_crossed" });
		// Non-sensitive: the message names the reason only.
		expect(failure.message).toBe("access listing unavailable: expiry_crossed");
		expect(observed.counters.pages).toBe(3);
		// A deny-free allow that expires is sealed exactly like a deny: listAccessible too.
		readings = 0;
		await expect(
			tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		).rejects.toMatchObject({ reason: "expiry_crossed" });
	});

	test("an empty page carries no policy version", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const page = await lab.tenant(viewer).listAccess({ type: "project", limit: 5 });
		expect(page).toEqual({ resources: [], exhausted: true });
		expect("policyVersion" in page).toBe(false);
	});
});

describe("listAccess over a class-based adapter", () => {
	/** An application adapter written as a class: its methods live on the prototype and use `this`. */
	class DelegatingAdapter implements SharingAdapter {
		readonly calls: string[] = [];
		constructor(private readonly inner: MemorySharingAdapter) {}
		/** An application member beyond the interface, inherited from the prototype. */
		get readCount(): number {
			return this.calls.length;
		}
		readAccess(input: Parameters<SharingAdapter["readAccess"]>[0]) {
			this.calls.push("readAccess");
			return this.inner.readAccess(input);
		}
		readAccessBatch(input: Parameters<SharingAdapter["readAccessBatch"]>[0]) {
			this.calls.push("readAccessBatch");
			return this.inner.readAccessBatch(input);
		}
		readInvitation(input: Parameters<SharingAdapter["readInvitation"]>[0]) {
			return this.inner.readInvitation(input);
		}
		listPendingInvitations(input: Parameters<SharingAdapter["listPendingInvitations"]>[0]) {
			return this.inner.listPendingInvitations(input);
		}
		listAuditEvents(input: Parameters<SharingAdapter["listAuditEvents"]>[0]) {
			return this.inner.listAuditEvents(input);
		}
		readMutationIdempotency(input: Parameters<SharingAdapter["readMutationIdempotency"]>[0]) {
			return this.inner.readMutationIdempotency(input);
		}
		applyMutation(input: Parameters<SharingAdapter["applyMutation"]>[0]) {
			return this.inner.applyMutation(input);
		}
		listCandidates(input: Parameters<SharingAdapter["listCandidates"]>[0]) {
			this.calls.push("listCandidates");
			return this.inner.listCandidates(input);
		}
		runConsistentPage<T>(
			input: Parameters<NonNullable<SharingAdapter["runConsistentPage"]>>[0],
			operation: Parameters<NonNullable<SharingAdapter["runConsistentPage"]>>[1],
		): Promise<T> {
			this.calls.push("runConsistentPage");
			return this.inner.runConsistentPage?.(input, operation) as Promise<T>;
		}
		resourceDeleted(input: Parameters<SharingAdapter["resourceDeleted"]>[0]) {
			return this.inner.resourceDeleted(input);
		}
		resourceMoved(input: Parameters<SharingAdapter["resourceMoved"]>[0]) {
			return this.inner.resourceMoved(input);
		}
	}

	test("lists through its runConsistentPage, called with the class instance as receiver", async () => {
		const w = seededWorld();
		let instance: DelegatingAdapter | undefined;
		const tenant = w
			.sharing(undefined, () => {
				instance = new DelegatingAdapter(w.projects);
				return instance as SharingAdapter;
			})
			.forTenant({ tenantId: tenantA, actor: alice });
		const { entries } = await traverse(tenant, 100);
		expect(entries.map((entry) => entry.resource.id).sort()).toEqual(
			["p_assigned", "p_commenter", "p_expiring", "p_owned", "p_team", "p_viewer"].sort(),
		);
		// One page, read through the session: the adapter's own listCandidates and readAccessBatch
		// are not how a strict page reads, and nothing is repeated.
		expect(instance?.calls).toEqual(["runConsistentPage"]);
		// An inherited accessor is still the instance's own.
		expect((instance as DelegatingAdapter).readCount).toBe(1);
	});

	test("a custom adapter without runConsistentPage is capability_missing, with no fallback read", async () => {
		const w = seededWorld();
		const calls: string[] = [];
		const { runConsistentPage: _omitted, ...plain } = w.projects;
		const tenant = w
			.sharing(undefined, () => ({
				...plain,
				async listCandidates(input) {
					calls.push("listCandidates");
					return plain.listCandidates(input);
				},
				async readAccessBatch(input) {
					calls.push("readAccessBatch");
					return plain.readAccessBatch(input);
				},
			}))
			.forTenant({ tenantId: tenantA, actor: alice });
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "capability_missing",
			});
		expect(calls).toEqual([]);
		// The identity was never asked either: capability is checked before any callback.
		expect(w.calls.identity).toBe(0);
		// permissions() is untouched by the strict listing capability.
		const direct = await tenant.permissions({ resource: { type: "project", id: "p_owned" } });
		expect(direct.ok).toBe(true);
	});
});

describe("listAccess paging (A3)", () => {
	test("returns empty non-exhausted pages past the scan bound and continues exactly once", async () => {
		const w = world();
		for (let index = 0; index < 5_000; index += 1)
			seedProject(w.projects, tenantA, `res-${String(index).padStart(5, "0")}`, {
				public: index === 2_500 || index === 2_501 || index === 3_000,
			});
		w.assignments.set(
			`${tenantA}:${carol.id}`,
			Object.freeze([
				assignment(carol, "public_reader", { type: "workspace", id: tenantA }, "descendants"),
			]),
		);
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: carol });
		const { pages, entries } = await traverse(tenant, 2);
		expect(pages.map((page) => [page.resources.length, page.exhausted])).toEqual([
			[0, false],
			[2, false],
			[1, false],
			[0, true],
		]);
		expect(entries.map((entry) => entry.resource.id)).toEqual([
			"res-02500",
			"res-02501",
			"res-03000",
		]);
		for (const page of pages) if (page.nextCursor) expectSealed(page.nextCursor, "res-");
	}, 60_000);

	test("pages every allowed resource exactly once at limit 1 and limit 100", async () => {
		const w = world();
		const ids = Array.from({ length: 150 }, (_, index) => `p${String(index).padStart(3, "0")}`);
		for (const [index, id] of ids.entries())
			seedProject(w.projects, tenantA, id, {
				memberships:
					index % 3 === 0
						? [{ subject: alice, role: "commenter" }]
						: index % 3 === 1
							? [{ subject: alice, role: "blocked" }]
							: [],
			});
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: alice });
		const expected = ids.filter((_, index) => index % 3 === 0);
		for (const limit of [1, 100]) {
			const listed = (await traverse(tenant, limit)).entries.map((entry) => entry.resource.id);
			expect(listed).toEqual(expected);
		}
	}, 60_000);
});

/** The cursor has the listing cursor's fixed length and never carries a resource ID. */
function expectSealed(cursor: string, marker: string): void {
	expect(cursor).toMatch(/^[A-Za-z0-9_-]{398}$/);
	expect(cursor).not.toContain(marker);
	const bytes = Buffer.from(cursor, "base64url");
	for (const encoding of ["utf8", "utf16le", "latin1"] as const)
		expect(bytes.includes(Buffer.from(marker, encoding))).toBe(false);
}

async function rejectsInvalidCursor(listing: Promise<unknown>): Promise<void> {
	await expect(listing).rejects.toBeInstanceOf(InvalidCursorError);
	await expect(listing).rejects.toMatchObject({ code: "INVALID_CURSOR" });
}

describe("listAccess cursors (A4, R5)", () => {
	test("are bound to tenant, actor and type, and never interchange with listAccessible cursors", async () => {
		const w = seededWorld();
		const instance = w.sharing(generateListingCursorKey());
		const asOwner = instance.forTenant({ tenantId: tenantA, actor: owner });
		const first = await asOwner.listAccess({ type: "project", limit: 1 });
		const cursor = first.nextCursor as string;
		// Whole resource IDs: a short marker can occur by chance in random ciphertext.
		for (const id of w.ids.everyId ?? []) expectSealed(cursor, id);
		const listing = (await asOwner.listAccessible({ type: "project", action: "read", limit: 1 }))
			.nextCursor as string;
		expect(listing).toHaveLength(cursor.length);
		const before = { identity: w.calls.identity, candidates: w.calls.candidates };

		await rejectsInvalidCursor(
			instance.forTenant({ tenantId: tenantA, actor: alice }).listAccess({
				type: "project",
				limit: 1,
				cursor,
			}),
		);
		await rejectsInvalidCursor(
			instance.forTenant({ tenantId: tenantB, actor: owner }).listAccess({
				type: "project",
				limit: 1,
				cursor,
			}),
		);
		await rejectsInvalidCursor(asOwner.listAccess({ type: "folder", limit: 1, cursor }));
		// A listAccessible cursor given to listAccess, and the reverse.
		await rejectsInvalidCursor(asOwner.listAccess({ type: "project", limit: 1, cursor: listing }));
		await rejectsInvalidCursor(
			asOwner.listAccessible({ type: "project", action: "read", limit: 1, cursor }),
		);
		// A cursor that does not open fails before any identity or storage callback.
		expect(w.calls.identity).toBe(before.identity);
		expect(w.calls.candidates).toBe(before.candidates);
		// Tampered, truncated, oversized, foreign-key and raw-position cursors.
		const flipped = `${cursor.slice(0, 40)}${cursor[40] === "A" ? "B" : "A"}${cursor.slice(41)}`;
		const otherKey = (
			await w
				.sharing(generateListingCursorKey())
				.forTenant({ tenantId: tenantA, actor: owner })
				.listAccess({ type: "project", limit: 1 })
		).nextCursor;
		const counted = { identity: w.calls.identity, candidates: w.calls.candidates };
		for (const invalid of [
			flipped,
			cursor.slice(0, -1),
			`${cursor}A`,
			"A".repeat(513),
			otherKey,
			"p_owned",
			"",
			42,
			null,
		])
			await rejectsInvalidCursor(
				asOwner.listAccess({ type: "project", limit: 1, cursor: invalid as string }),
			);
		expect(w.calls.identity).toBe(counted.identity);
		expect(w.calls.candidates).toBe(counted.candidates);

		const next = await asOwner.listAccess({ type: "project", limit: 1, cursor });
		expect(next.resources).toHaveLength(1);
		expect(next.resources[0]?.resource.id).not.toBe(first.resources[0]?.resource.id);
	});

	test("an actor who lost eligibility gets an empty exhausted page from a valid cursor", async () => {
		const w = seededWorld();
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: alice });
		const { nextCursor } = await tenant.listAccess({ type: "project", limit: 1 });
		w.ineligible.add(alice.id);
		await expect(
			tenant.listAccess({ type: "project", limit: 1, cursor: nextCursor as string }),
		).resolves.toEqual({ resources: [], exhausted: true });
	});
});

describe("listAccess cursor format (R5)", () => {
	const key = generateListingCursorKey();
	const scope = { tenantId: "t", subject: { type: "user", id: "u" }, type: "project" };
	const listingScope = { ...scope, action: "read", permission: "project:read" };
	const auditScope = { ...scope, resource: { type: "project", id: "p" } };

	test("has its own label, the listing cursor's fixed length, and opens as no other kind", () => {
		const sealers = createCursorSealers(key);
		const access = sealers.access.seal("resource-9", scope);
		const listing = sealers.listing.seal("resource-9", listingScope);
		// The listing cursor's length is unchanged, and the access cursor has the same one.
		expect(listing).toHaveLength(398);
		expect(access).toHaveLength(398);
		expect(sealers.audit.seal("resource-9", auditScope)).toHaveLength(1_423);
		expect(sealers.access.unseal(access, scope)).toBe("resource-9");
		expect(() => sealers.listing.unseal(access, listingScope)).toThrow(InvalidCursorError);
		expect(() => sealers.audit.unseal(access, auditScope)).toThrow(InvalidCursorError);
		expect(() => sealers.access.unseal(listing, scope)).toThrow(InvalidCursorError);
		for (const other of [
			{ ...scope, tenantId: "t2" },
			{ ...scope, subject: { type: "user", id: "v" } },
			{ ...scope, subject: { type: "service", id: "u" } },
			{ ...scope, type: "folder" },
		])
			expect(() => sealers.access.unseal(access, other)).toThrow(InvalidCursorError);
		expect(() => sealers.access.seal("", scope)).toThrow(RangeError);
		expect(() => sealers.access.seal("x".repeat(129), scope)).toThrow(RangeError);
	});
});

describe("listAccess errors (A6, R6)", () => {
	test("rejects an invalid limit and an unknown type before any callback", async () => {
		const w = seededWorld();
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: alice });
		for (const limit of [0, 101, 1.5, -1, Number.NaN, "1", undefined]) {
			const call = tenant.listAccess({ type: "project", limit: limit as number, cursor: "x" });
			await expect(call).rejects.toBeInstanceOf(AccessibleListingError);
			await expect(call).rejects.toMatchObject({ code: "INVALID_LIMIT" });
		}
		await expect(tenant.listAccess(undefined as never)).rejects.toMatchObject({
			code: "INVALID_LIMIT",
		});
		for (const type of ["workspace", "constructor", "toString", "", 7]) {
			await expect(
				tenant.listAccess({ type: type as "project", limit: 1, cursor: "x" }),
			).rejects.toMatchObject({ name: "AccessibleListingError", code: "UNKNOWN_RESOURCE_TYPE" });
		}
		expect(w.calls.identity).toBe(0);
		expect(w.calls.candidates).toBe(0);
	});

	test("rejects too many principal assignments", async () => {
		const w = seededWorld();
		w.assignments.set(
			`${tenantA}:${bob.id}`,
			Object.freeze(
				Array.from({ length: 257 }, (_, index) =>
					assignment(bob, "project_viewer", { type: "project", id: `p${index}` }),
				),
			),
		);
		await expect(
			w.sharing().forTenant({ tenantId: tenantA, actor: bob }).listAccess({
				type: "project",
				limit: 1,
			}),
		).rejects.toMatchObject({ name: "AccessibleListingError", code: "TOO_MANY_ASSIGNMENTS" });
	});

	test("rejects an adapter output-contract violation", async () => {
		const w = seededWorld();
		const tenant = w
			.sharing(undefined, (adapter) =>
				withPageHooks(adapter, {
					mapCandidates: () => ({ candidates: [], exhausted: false }) as never,
				}),
			)
			.forTenant({ tenantId: tenantA, actor: alice });
		await expect(tenant.listAccess({ type: "project", limit: 1 })).rejects.toBeInstanceOf(
			InvalidCandidatePageError,
		);
	});

	test("gives an ineligible or malformed actor an empty exhausted page", async () => {
		const w = seededWorld();
		const instance = w.sharing();
		for (const context of [
			{ tenantId: tenantA, actor: outsider },
			{ tenantId: "tenant_unknown", actor: alice },
			{ tenantId: "", actor: alice },
			{ tenantId: tenantA, actor: { type: "user", id: "" } },
		]) {
			await expect(
				instance.forTenant(context).listAccess({ type: "project", limit: 5 }),
			).resolves.toEqual({ resources: [], exhausted: true });
		}
	});
});

describe("listAccess on a versioned instance (A8, R7)", () => {
	test("reports policyVersion per entry, and its cursor continues under a new policy", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		for (const id of ["p1", "p2", "p3"]) lab.seed(id, [{ subject: viewer, role: "viewer" }]);
		const v1 = `${lab.sharing.current().generation}:${lab.sharing.current().digest}`;
		const tenant = lab.tenant(viewer);
		const first = await tenant.listAccess({ type: "project", limit: 1 });
		expect(first.resources).toHaveLength(1);
		const entry = first.resources[0];
		expect(entry?.policyVersion).toBe(v1);
		expect(entry?.allowed.comment).toBe(true);
		const direct = await tenant.permissions({ resource: entry?.resource as never });
		expect(direct.ok && direct.permissions).toEqual(entry as never);

		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: labOwner,
		});
		if (!saved.ok) throw new Error(saved.code);
		await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "1",
			actor: labOwner,
		});
		const v2 = `${lab.sharing.current().generation}:${saved.digest}`;
		// The cursor is not bound to the policy version, exactly as listAccessible's: the next page
		// continues from the same position and is evaluated under the new policy.
		const second = await tenant.listAccess({
			type: "project",
			limit: 5,
			cursor: first.nextCursor as string,
		});
		expect(second.exhausted).toBe(true);
		expect(second.resources.map((each) => each.resource.id)).toEqual(
			["p1", "p2", "p3"].filter((id) => id !== entry?.resource.id),
		);
		for (const each of second.resources) {
			expect(each.policyVersion).toBe(v2);
			expect(each.allowed.comment).toBe(false);
			const now = await tenant.permissions({ resource: each.resource });
			expect(now.ok && now.permissions).toEqual(each as never);
		}
		const readCursor = (await tenant.listAccessible({ type: "project", action: "read", limit: 1 }))
			.nextCursor;
		await rejectsInvalidCursor(
			tenant.listAccess({ type: "project", limit: 1, cursor: readCursor as string }),
		);
	});

	async function publish(
		lab: Awaited<ReturnType<typeof createPolicyLab>>,
		version: "contract-v1" | "contract-v2",
	) {
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy(version),
			actor: labOwner,
		});
		if (!saved.ok) throw new Error(saved.code);
		const published = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: lab.sharing.current().generation,
			actor: labOwner,
		});
		if (!published.ok) throw new Error(published.code);
	}

	test("a policy published while a page is read does not reach that page; the next page uses it", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		for (const id of ["p1", "p2"]) lab.seed(id, [{ subject: viewer, role: "viewer" }]);
		const v1 = `${lab.sharing.current().generation}:${lab.sharing.current().digest}`;
		let published = 0;
		let pending: Promise<void> | undefined;
		// The capture runs in the page's opening turn, after its snapshot: publishing from there
		// commits a new generation while the page is open.
		lab.hooks.onCapturePrincipal = () => {
			if (published > 0) return;
			published += 1;
			pending = publish(lab, "contract-v2");
		};
		const page = await lab.tenant(viewer).listAccess({ type: "project", limit: 10 });
		delete lab.hooks.onCapturePrincipal;
		expect(published).toBe(1);
		// The publish the hook started has committed by now.
		await pending;
		expect(page.resources.map((entry) => entry.resource.id)).toEqual(["p1", "p2"]);
		for (const entry of page.resources) {
			// Decided under the generation in the page's snapshot, as one coherent point.
			expect(entry.policyVersion).toBe(v1);
			expect(entry.allowed.comment).toBe(true);
		}
		const next = await lab.tenant(viewer).listAccess({ type: "project", limit: 10 });
		const v2 = `${lab.sharing.current().generation}:${lab.sharing.current().digest}`;
		expect(v2).not.toBe(v1);
		for (const entry of next.resources) {
			expect(entry.policyVersion).toBe(v2);
			expect(entry.allowed.comment).toBe(false);
			const direct = await lab.tenant(viewer).permissions({ resource: entry.resource });
			expect(direct.ok && direct.permissions).toEqual(entry as never);
		}
	});

	test("a policy store that is not the original memory store is policy_evidence_missing, at once", async () => {
		// The lab's default instance reads through a counting wrapper of the store: no strict page
		// can read a wrapper's state in its snapshot, so the call answers without any retry.
		const lab = await createPolicyLab();
		lab.seed("p1", [{ subject: viewer, role: "viewer" }]);
		let captures = 0;
		lab.hooks.onCapturePrincipal = () => {
			captures += 1;
		};
		for (const call of [
			() => lab.tenant(viewer).listAccess({ type: "project", limit: 10 }),
			() => lab.tenant(viewer).listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({ reason: "policy_evidence_missing" });
		expect(captures).toBe(0);
	});

	test("rejects the same requests the plain instance rejects", async () => {
		const lab = await createPolicyLab({ originalPolicyStore: true });
		const tenant = lab.tenant(viewer);
		await expect(tenant.listAccess(null as never)).rejects.toMatchObject({
			code: "INVALID_LIMIT",
		});
		await expect(tenant.listAccess({ type: "project", limit: 0 })).rejects.toMatchObject({
			code: "INVALID_LIMIT",
		});
		await expect(
			lab.sharing
				.forTenant({ tenantId: tenantA, actor: { type: "user", id: "" } })
				.listAccess({ type: "project", limit: 1 }),
		).resolves.toEqual({ resources: [], exhausted: true });
	});
});

describe("listAccessible decides at the snapshot's evaluatedAt (ROLEBOOK-33)", () => {
	// The sharing (Core-side) clock advances on every read: the first reading is one millisecond
	// before the shared expiry, every later reading is at or after it. A strict page never reads
	// it: every binding decides at the adapter snapshot's `evaluatedAt` (here the memory adapter's
	// fixed earlier clock), the instant its own expiry filter used. Both memberships expire at the
	// same instant and sit in different candidate batches (denied fillers force a second batch).
	const expiry = Date.parse("2026-01-01T00:00:01.000Z");
	function clockWorld() {
		let reads = 0;
		const adapter = createMemorySharingAdapter({
			clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
		});
		const seed = (id: string, expiring: boolean) =>
			adapter.seed({
				tenantId: tenantA,
				resourceId: id,
				resource: trustedResource({ type: "project", id }, [{ type: "workspace", id: tenantA }], {
					public: false,
				}),
				owner,
				memberships: expiring
					? [{ subject: alice, role: "editor", expiresAt: new Date(expiry) }]
					: [],
			});
		seed("a_expiring", true);
		for (let index = 0; index < 25; index += 1) seed(`f${String(index).padStart(2, "0")}`, false);
		seed("z_expiring", true);
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { editor: "project_editor" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage",
							invitations: "project:manage",
							ownership: "project:manage",
						},
						adapter,
					},
				},
			}),
			identity: inProcessIdentity((input) =>
				Object.freeze({
					eligible: input.tenantId === tenantA && input.subject.id === alice.id,
					subject: Object.freeze({ type: input.subject.type, id: input.subject.id }),
					tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
					assignments: Object.freeze([
						assignment(alice, "public_reader", { type: "workspace", id: tenantA }, "descendants"),
					]),
				}),
			),
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
			clock: {
				now: () => new Date(expiry - 1 + reads++),
			},
		});
		return {
			sharing,
			reads: () => reads,
			reset: () => {
				reads = 0;
			},
		};
	}

	test("two same-instant expiries in different batches are decided together, at evaluatedAt", async () => {
		const world = clockWorld();
		const tenant = world.sharing.forTenant({ tenantId: tenantA, actor: alice });
		world.reset();
		const page = await tenant.listAccessible({ type: "project", action: "read", limit: 2 });
		expect(page.resources.map(({ resource }) => resource.id)).toEqual(["a_expiring", "z_expiring"]);
		// The sharing clock is not read: the snapshot's instant decides every binding.
		expect(world.reads()).toBe(0);
	});

	test("an ineligible principal reads no sharing clock", async () => {
		const world = clockWorld();
		const tenant = world.sharing.forTenant({ tenantId: tenantA, actor: bob });
		world.reset();
		const page = await tenant.listAccessible({ type: "project", action: "read", limit: 2 });
		expect(page.resources).toEqual([]);
		expect(page.exhausted).toBe(true);
		expect(world.reads()).toBe(0);
	});
});

describe("listSubjectAccess on an unversioned instance", () => {
	test("reads the subject's strict pages and the actor's own descriptions", async () => {
		const w = seededWorld();
		const tenant = w.sharing().forTenant({ tenantId: tenantA, actor: owner });
		const page = await tenant.listSubjectAccess?.({ subject: alice, type: "project", limit: 100 });
		expect(page?.subject).toEqual(alice);
		expect(page?.subjectEligible).toBe(true);
		expect(page?.exhausted).toBe(true);
		const shown = page?.items.map((item) => item.resource.id) ?? [];
		expect(shown.length).toBeGreaterThan(0);
		expect(shown).not.toContain("p_owned");
		const outsiderPage = await w
			.sharing()
			.forTenant({ tenantId: tenantA, actor: outsider })
			.listSubjectAccess?.({ subject: alice, type: "project", limit: 100 });
		expect(outsiderPage).toEqual({ subject: alice, items: [], exhausted: true });
	});
});
