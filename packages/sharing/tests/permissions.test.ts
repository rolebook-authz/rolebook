import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type MemorySharingAdapter,
	type SharingAdapter,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "../src/index.js";

const tenantId = "tenant_a";
const owner = { type: "user", id: "owner" } as const;
const editor = { type: "user", id: "editor" } as const;
const restricted = { type: "user", id: "restricted" } as const;
const blocked = { type: "user", id: "blocked" } as const;
const alice = { type: "user", id: "alice" } as const;
const outsider = { type: "user", id: "outsider" } as const;
const stranger = { type: "user", id: "stranger" } as const;
const design = { type: "team", id: "design" } as const;
const project = { type: "project", id: "brand_assets" } as const;

const policy = definePolicy({
	resources: { project: { actions: ["read", "update", "manage", "transfer"] } },
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_deny_update: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:update" }],
		},
		project_restricted_manager: {
			scope: "project",
			inherits: ["project_manager", "project_deny_update"],
			rules: [],
		},
		project_blocked: {
			scope: "project",
			rules: [{ effect: "deny", permission: "project:*" }],
		},
	},
});

/**
 * The memory adapter with `editor`, a deny-carrying `restricted` manager, a deny-only `blocked`
 * member, and the `design` team as editors. Alice belongs to `design`; `outsider` is ineligible.
 */
function setup(
	options: { readonly withAdapter?: (memory: MemorySharingAdapter) => SharingAdapter } = {},
) {
	const memory = createMemorySharingAdapter();
	memory.seed({
		tenantId,
		resourceId: project.id,
		resource: trustedResource(project, [], {}),
		owner,
		memberships: [
			{ subject: editor, role: "editor" },
			{ subject: restricted, role: "restricted" },
			{ subject: blocked, role: "blocked" },
			{ subject: design, role: "editor" },
		],
	});
	const calls = { identity: 0 };
	const identity: TenantIdentityAdapter = {
		async resolvePrincipal({ subject, tenantId: requested }) {
			calls.identity += 1;
			return {
				eligible: requested === tenantId && subject.id !== outsider.id,
				subject,
				tenantScope: { type: "workspace", id: requested },
				assignments: [],
				...(subject.type === "team" ? { group: true } : {}),
				...(subject.id === alice.id ? { groups: [design] } : {}),
			} as TenantPrincipal;
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: {
						editor: "project_editor",
						restricted: "project_restricted_manager",
						blocked: "project_blocked",
					},
					ownershipRole: "project_owner",
					// `constructor` is an ordinary label: the answer must hold it as its own entry.
					actions: {
						read: "project:read",
						update: "project:update",
						manage: "project:manage",
						constructor: "project:transfer",
					},
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:transfer",
					},
					adapter: options.withAdapter?.(memory) ?? memory,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	});
	return {
		memory,
		calls,
		as: (actor: ResourceRef, tenant = tenantId) => sharing.forTenant({ tenantId: tenant, actor }),
	};
}

const actions = ["read", "update", "manage", "constructor"] as const;

describe("permissions()", () => {
	for (const [name, actor, expected] of [
		["the owner", owner, { read: true, update: true, manage: true, constructor: true }],
		["a member", editor, { read: true, update: true, manage: false, constructor: false }],
		[
			"a group member through its team",
			alice,
			{ read: true, update: true, manage: false, constructor: false },
		],
		[
			"a member under a deny-carrying role",
			restricted,
			{ read: true, update: false, manage: true, constructor: false },
		],
	] as const) {
		test(`decides every action for ${name} exactly as authorize() does`, async () => {
			const { memory, as } = setup();
			const tenant = as(actor);
			const result = await tenant.permissions({ resource: project });
			if (!result.ok) throw new Error(`${name} must be evaluated`);
			expect(result.code).toBe("EVALUATED");
			expect(result.permissions.resource).toEqual(project);
			const state = await memory.readAccess({
				tenantId,
				resourceId: project.id,
				requiredEligibleSubjects: [],
			});
			expect(result.permissions.sharingRevision).toBe(state?.sharingRevision as string);
			expect(Object.keys(result.permissions.allowed)).toEqual([...actions]);
			expect({ ...result.permissions.allowed }).toEqual(expected);
			for (const action of actions) {
				const decision = await tenant.authorize({ resource: project, action });
				expect(result.permissions.allowed[action]).toBe(decision.allowed);
				expect(result.permissions.decisions[action].allowed).toBe(decision.allowed);
				if (decision.decision)
					expect(result.permissions.decisions[action]).toEqual(decision.decision);
			}
		});
	}

	test("attributes a group member's decisions to the group", async () => {
		const result = await setup().as(alice).permissions({ resource: project });
		if (!result.ok) throw new Error("alice must be evaluated");
		expect(result.permissions.decisions.update.matched?.via).toEqual(design);
	});

	test("answers a frozen, serializable record holding only the configured labels", async () => {
		const result = await setup().as(editor).permissions({ resource: project });
		if (!result.ok) throw new Error("the editor must be evaluated");
		const { allowed, decisions } = result.permissions;
		for (const value of [result, result.permissions, allowed, decisions])
			expect(Object.isFrozen(value)).toBe(true);
		expect(Object.getPrototypeOf(allowed)).toBeNull();
		expect(Object.getPrototypeOf(decisions)).toBeNull();
		expect(Object.hasOwn(allowed, "constructor")).toBe(true);
		expect(Object.hasOwn(allowed, "toString")).toBe(false);
		expect(JSON.parse(JSON.stringify(allowed))).toEqual({
			read: true,
			update: true,
			manage: false,
			constructor: false,
		});
	});

	test("answers NOT_FOUND_OR_DENIED when no action is allowed, as for a missing resource", async () => {
		const { as } = setup();
		for (const [actor, resource, tenant] of [
			[blocked, project, tenantId],
			[stranger, project, tenantId],
			[outsider, project, tenantId],
			[owner, { ...project, id: "missing" }, tenantId],
			[owner, project, "tenant_b"],
		] as const) {
			await expect(as(actor, tenant).permissions({ resource })).resolves.toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
	});

	test("answers malformed input with NOT_FOUND_OR_DENIED before any callback", async () => {
		const { as, calls } = setup();
		const tenant = as(owner);
		const getter = Object.defineProperty({}, "resource", {
			enumerable: true,
			get: () => project,
		});
		for (const input of [
			undefined,
			null,
			"project",
			{},
			{ resource: null },
			{ resource: { type: "project" } },
			{ resource: { type: "folder", id: project.id } },
			{ resource: { type: "toString", id: project.id } },
			{ resource: { type: "project", id: "" } },
			{ resource: { type: "project", id: "x".repeat(129) } },
			getter,
		]) {
			await expect(tenant.permissions(input as never)).resolves.toEqual({
				ok: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
		expect(calls.identity).toBe(0);
		await expect(
			setup().as({ type: "user", id: "" }).permissions({ resource: project }),
		).resolves.toMatchObject({ code: "NOT_FOUND_OR_DENIED" });
	});

	test("fails closed when the stored state does not bind", async () => {
		// A membership naming a role the configuration does not expose makes the binding unusable.
		const { as } = setup({
			withAdapter: (memory) => ({
				...memory,
				async readAccess(input) {
					const state = await memory.readAccess(input);
					return (
						state && {
							...state,
							memberships: [
								...state.memberships,
								{ subject: editor, role: "unknown", createdAt: new Date(), createdBy: owner },
							],
						}
					);
				},
			}),
		});
		await expect(as(editor).permissions({ resource: project })).resolves.toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
	});
});
