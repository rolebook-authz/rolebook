/**
 * sharing.inheritance/1, the public opt-in: `defineSharing` accepts a recursive type (or one below
 * a recursive type) only with `inheritance: "ancestors"`, and only on an adapter that registered a
 * first-party hierarchy read; a flat read never decides on an application-supplied recursive chain;
 * the configuration generation binds the command map to exactly the opted-in types.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	HierarchyUnavailableError,
	hierarchyConfigurationGeneration,
	InheritanceConfigurationError,
} from "../src/index.js";
import {
	inheritanceBindingOf,
	registerHierarchyReadEntry,
	sameTypeSet,
} from "../src/internal/transaction-runtime.js";

const policy = definePolicy({
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "enroll", "activate", "release", "repair"],
		},
		folder: {
			recursive: true,
			actions: ["read", "manage", "create", "add", "remove", "delete", "move"],
		},
		document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] },
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		document_owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

/** A memory adapter that registered a hierarchy read routing every tenant flat. */
function routedAdapter() {
	const adapter = createMemorySharingAdapter();
	registerHierarchyReadEntry(adapter, {
		storageClaimable: () => true,
		claimStorage: () => {},
		storageToken: () => ({}),
		read: async () => ({ kind: "flat" }),
	});
	return adapter;
}

function configuration(
	type: "folder" | "document",
	adapter: unknown,
	inheritance?: unknown,
): Record<string, unknown> {
	return {
		adapter,
		memberRoles: { viewer: `${type}_viewer` },
		ownershipRole: `${type}_owner`,
		actions: { read: `${type}:read` },
		management: {
			members: `${type}:manage`,
			invitations: `${type}:manage`,
			ownership: `${type}:manage`,
		},
		...(inheritance === undefined ? {} : { inheritance }),
	};
}

const commands = {
	bootstrap: {
		type: "tenant_admin",
		actions: {
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: {
		folder: {
			delete: "folder:delete",
			move: "folder:move",
			createChild: "folder:create",
			addChild: "folder:add",
			removeChild: "folder:remove",
		},
		document: { delete: "document:delete", move: "document:move" },
	},
};

describe("defineSharing inheritance opt-in", () => {
	test("accepts recursive types that opt in on a first-party adapter, and keeps the flag", () => {
		const definition = defineSharing({
			policy,
			resources: {
				folder: configuration("folder", routedAdapter(), "ancestors"),
				document: configuration("document", routedAdapter(), "ancestors"),
			} as never,
		});
		const resources = definition.resources as Readonly<
			Record<string, { readonly inheritance?: string }>
		>;
		expect(resources.folder?.inheritance).toBe("ancestors");
		expect(resources.document?.inheritance).toBe("ancestors");
	});

	test("without the opt-in the recursive refusal is exactly as before", () => {
		expect(() =>
			defineSharing({
				policy,
				resources: {
					folder: configuration("folder", routedAdapter()),
				} as never,
			}),
		).toThrow(
			"Sharing resource type folder cannot be or sit below the recursive resource type folder",
		);
		// One type opting in does not excuse another below the recursive type.
		expect(() =>
			defineSharing({
				policy,
				resources: {
					folder: configuration("folder", routedAdapter(), "ancestors"),
					document: configuration("document", routedAdapter()),
				} as never,
			}),
		).toThrow(
			"Sharing resource type document cannot be or sit below the recursive resource type folder",
		);
	});

	test("refuses the memory adapter and any other value", () => {
		expect(() =>
			defineSharing({
				policy,
				resources: {
					folder: configuration("folder", createMemorySharingAdapter(), "ancestors"),
				} as never,
			}),
		).toThrow("needs a first-party SQL adapter");
		for (const value of [true, "descendants", "", null, {}])
			expect(() =>
				defineSharing({
					policy,
					resources: { folder: configuration("folder", routedAdapter(), value) } as never,
				}),
			).toThrow('Invalid inheritance for folder: expected "ancestors"');
	});
});

describe("flat reads on an opted-in recursive chain", () => {
	test("an application-supplied chain, or its absence, is refused, never decided", async () => {
		const adapter = routedAdapter();
		const tenantId = "t1";
		const viewer = { type: "user", id: "viewer" };
		adapter.seed({
			tenantId,
			resourceId: "d1",
			// The application claims d1 sits in f1 only; a deny on an omitted folder would be unseen.
			resource: trustedResource({ type: "document", id: "d1" }, [{ type: "folder", id: "f1" }], {}),
			owner: { type: "user", id: "owner" },
		});
		const folders = routedAdapter();
		folders.seed({
			tenantId,
			resourceId: "f9",
			resource: trustedResource({ type: "folder", id: "f9" }, [], {}),
			owner: { type: "user", id: "owner" },
			memberships: [{ subject: viewer, role: "viewer" }],
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					folder: configuration("folder", folders, "ancestors"),
					document: configuration("document", adapter, "ancestors"),
				} as never,
			}),
			identity: {
				async resolvePrincipal({ subject }) {
					return {
						eligible: true,
						subject,
						tenantScope: { type: "tenant", id: tenantId },
						assignments: [
							{
								subject,
								role: "folder_viewer",
								scope: { resource: { type: "folder", id: "f1" }, appliesTo: "descendants" },
							},
						],
					} as never;
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		});
		const tenant = sharing.forTenant({ tenantId, actor: viewer });
		const refused = await tenant
			.authorize({ resource: { type: "document", id: "d1" }, action: "read" } as never)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(refused).toBeInstanceOf(HierarchyUnavailableError);
		expect(refused).toMatchObject({ reason: "not_enrolled" });
		// A folder presented with no ancestors (as a root) is refused too: on a flat tenant nothing
		// proves it is a root, so a deny on its real parent could be hidden.
		const root = await tenant
			.authorize({ resource: { type: "folder", id: "f9" }, action: "read" } as never)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(root).toBeInstanceOf(HierarchyUnavailableError);
		expect(root).toMatchObject({ reason: "not_enrolled" });
		// A resource that does not exist is refused the same way: no existence signal.
		const missing = await tenant
			.authorize({ resource: { type: "folder", id: "nowhere" }, action: "read" } as never)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		expect(missing).toMatchObject({ reason: "not_enrolled" });
	});
});

describe("hierarchyConfigurationGeneration", () => {
	const definitionWith = (folder?: unknown, document?: unknown) =>
		({
			policy,
			resources: {
				folder: configuration("folder", routedAdapter(), folder),
				document: configuration("document", routedAdapter(), document),
			},
		}) as never;

	test("binds the command map digest under the label", () => {
		const generation = hierarchyConfigurationGeneration({
			label: "prod-1",
			definition: defineSharing(definitionWith("ancestors", "ancestors")),
			commands,
		});
		expect(generation).toMatch(/^prod-1#cmd-sha256:[0-9a-f]{64}$|^prod-1#cmd-[0-9a-f]{64}$/);
	});

	test("refuses command types that did not opt in, and opted-in types without commands", () => {
		expect(() =>
			hierarchyConfigurationGeneration({
				label: "x",
				definition: definitionWith("ancestors", "ancestors"),
				commands: { ...commands, types: { folder: commands.types.folder } },
			}),
		).toThrow(InheritanceConfigurationError);
		// A definition with no opted-in type at all (flat, non-recursive policy) is refused too.
		const flatPolicy = definePolicy({
			resources: {
				tenant_admin: { actions: ["root_create"] },
				folder: { actions: ["read", "manage"] },
			},
			roles: {
				folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] },
				folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
			},
		});
		expect(() =>
			hierarchyConfigurationGeneration({
				label: "x",
				definition: defineSharing({
					policy: flatPolicy,
					resources: { folder: configuration("folder", createMemorySharingAdapter()) } as never,
				}),
				commands: { ...commands, types: { folder: commands.types.folder } } as never,
			}),
		).toThrow('no Sharing type sets inheritance: "ancestors"');
	});
});

describe("inheritance binding", () => {
	test("binds the opted-in types with their role mapping; type sets compare as sets", () => {
		const base = {
			folder: {
				inheritance: "ancestors",
				memberRoles: { viewer: "a", editor: "b" },
				ownershipRole: "o",
				actions: { read: "folder:read", edit: "folder:edit" },
				management: {
					members: "folder:manage",
					invitations: "folder:manage",
					ownership: "folder:manage",
				},
			},
			document: { memberRoles: { viewer: "d" }, ownershipRole: "p" },
		};
		const binding = inheritanceBindingOf(base);
		expect(binding.types).toEqual(["folder"]);
		// Member-role order does not matter; a remapped label, an added type or another owner does.
		expect(
			inheritanceBindingOf({
				...base,
				folder: { ...base.folder, memberRoles: { editor: "b", viewer: "a" } },
			}).digest,
		).toBe(binding.digest);
		for (const changed of [
			{ ...base, folder: { ...base.folder, memberRoles: { viewer: "b", editor: "b" } } },
			{ ...base, folder: { ...base.folder, ownershipRole: "x" } },
			{
				...base,
				folder: { ...base.folder, actions: { read: "folder:edit", edit: "folder:edit" } },
			},
			{
				...base,
				folder: {
					...base.folder,
					management: { ...base.folder.management, members: "folder:read" },
				},
			},
			{
				...base,
				folder: {
					...base.folder,
					management: { ...base.folder.management, inspect: "folder:read" },
				},
			},
			{ ...base, document: { ...base.document, inheritance: "ancestors" } },
		])
			expect(inheritanceBindingOf(changed).digest).not.toBe(binding.digest);
		expect(sameTypeSet(["a", "b"], new Set(["b", "a"]))).toBe(true);
		expect(sameTypeSet(["a"], ["a", "b"])).toBe(false);
		expect(sameTypeSet(["a", "c"], ["a", "b"])).toBe(false);
	});
});
