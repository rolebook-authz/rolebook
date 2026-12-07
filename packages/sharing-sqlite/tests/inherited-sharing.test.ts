/**
 * The public inherited-access entry points refuse every unsupported shape before any adapter is
 * changed (sharing.inheritance/1). No database work happens here: everything is decided at
 * configuration time.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	hierarchyConfigurationGeneration,
	InheritanceConfigurationError,
} from "@rolebook/sharing";
import {
	sharingInheritanceContractCommands,
	sharingInheritanceContractPolicy,
	sharingInheritanceContractResources,
} from "@rolebook/sharing-testkit";
import { registerHierarchyReadEntry } from "@rolebook/sharing/internal/transaction-runtime";
import { createBunSqliteExecutor } from "../src/bun.js";
import {
	createSqliteBootstrapIntegrity,
	createSqliteHierarchyControl,
	createSqliteLocalIdentityProjection,
	createSqliteSharingAdapter,
	enableSqliteInheritedReads,
	hierarchyControlTables,
	runSqliteHierarchyInventory,
	rotateSqliteHierarchyEpoch,
} from "../src/index.js";
import { hierarchyFamily } from "./support.js";

const basePolicy = sharingInheritanceContractPolicy as unknown as {
	readonly resources: Record<string, unknown>;
	readonly roles: Record<string, unknown>;
};
const policy = definePolicy({
	resources: { ...basePolicy.resources, note: { actions: ["read", "manage"] } },
	roles: {
		...basePolicy.roles,
		note_owner: { scope: "note", rules: [{ effect: "allow", permission: "note:*" }] },
		note_viewer: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] },
	},
} as never);
const commands = sharingInheritanceContractCommands as never;
const remote = {
	async resolvePrincipal(): Promise<never> {
		throw new Error("unused");
	},
	async matchesInvitationRecipient() {
		return false;
	},
};

function setup(
	options: {
		readonly pageIdentity?: boolean;
		readonly note?: boolean;
		readonly otherProfile?: boolean;
		readonly bootstrapTable?: string;
	} = {},
) {
	const executor = createBunSqliteExecutor(new Database(":memory:"));
	const projection = createSqliteLocalIdentityProjection({ table: "identity_projection" });
	const adapter = (type: string) =>
		createSqliteSharingAdapter({
			executor,
			resource: hierarchyFamily(type).descriptor,
			lockEligibleSubjects: projection.lockEligibleSubjects,
			...(options.pageIdentity === false
				? {}
				: { pageIdentity: { source: remote, resolver: projection.identity } }),
		});
	const definition = defineSharing({
		policy,
		resources: {
			folder: { ...sharingInheritanceContractResources.folder, adapter: adapter("folder") },
			document: { ...sharingInheritanceContractResources.document, adapter: adapter("document") },
			...(options.note
				? {
						note: {
							adapter: adapter("note"),
							memberRoles: { viewer: "note_viewer" },
							ownershipRole: "note_owner",
							actions: { read: "note:read" },
							management: {
								members: "note:manage",
								invitations: "note:manage",
								ownership: "note:manage",
							},
						},
					}
				: {}),
		} as never,
	});
	const configurationGeneration = hierarchyConfigurationGeneration({
		label: "unit",
		definition,
		commands,
	});
	const bootstrap = createSqliteBootstrapIntegrity({
		controlPrefix: options.otherProfile ? "other_control" : hierarchyControlTables().prefix,
		policyStore: { tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			table: options.bootstrapTable ?? "tenant_admin",
			tenantColumn: "workspace_id",
			idColumn: "id",
			versionColumn: "version",
			incarnationColumn: "incarnation",
		},
	});
	const base = {
		definition,
		commands,
		configurationGeneration,
		authorityEpoch: "epoch-1",
		identity: projection,
		bootstrap,
	};
	const enable = (overrides: Record<string, unknown> = {}) =>
		enableSqliteInheritedReads({
			definition,
			commands,
			configurationGeneration,
			authorityEpoch: "epoch-1",
			identity: projection,
			bootstrap,
			...overrides,
		} as never);
	return { enable, configurationGeneration, bootstrap, projection, base, definition };
}

describe("enableSqliteInheritedReads refuses before changing any adapter", () => {
	test("a configuration generation that does not bind this definition", () => {
		const { enable } = setup();
		expect(() => enable({ configurationGeneration: "unit#cmd-sha256:0" })).toThrow(
			"configurationGeneration does not bind this command map",
		);
	});

	test("an identity that is not a first-party local projection", () => {
		const { enable } = setup();
		expect(() =>
			enable({ identity: { identity: { resolveQueryPrincipalInTransaction: async () => ({}) } } }),
		).toThrow("first-party SQLite local identity projection");
	});

	test("an adapter without pageIdentity", () => {
		const { enable } = setup({ pageIdentity: false });
		expect(() => enable()).toThrow("needs an adapter configured with pageIdentity");
	});

	test("a non-inheriting first-party type in the same definition", () => {
		const { enable } = setup({ note: true });
		expect(() => enable()).toThrow("put flat SQLite types in their own Sharing definition");
	});

	test("a bootstrap provider of another control profile, before any adapter changes", () => {
		const { enable } = setup();
		const foreign = setup({ otherProfile: true });
		expect(() => enable({ bootstrap: foreign.bootstrap })).toThrow("one hierarchy control profile");
		// Nothing was installed: the correct configuration still enables.
		enable();
	});

	test("an inheriting type on an adapter that is not a first-party SQLite adapter", () => {
		const foreign = createMemorySharingAdapter();
		registerHierarchyReadEntry(foreign, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			read: async () => ({ kind: "flat" }),
		});
		const definition = defineSharing({
			policy,
			resources: {
				folder: { ...sharingInheritanceContractResources.folder, adapter: foreign },
				document: { ...sharingInheritanceContractResources.document, adapter: foreign },
			} as never,
		});
		const { enable } = setup();
		expect(() =>
			enable({
				definition,
				configurationGeneration: hierarchyConfigurationGeneration({
					label: "unit",
					definition,
					commands,
				}),
			}),
		).toThrow("needs a first-party SQLite adapter");
	});

	test("a bootstrap table that is an adapter's own relation, before any adapter changes", () => {
		const { enable } = setup();
		// `folder` is checked after `document`, which configured first under the old code.
		const colliding = setup({ bootstrapTable: "folder" });
		expect(() => enable({ bootstrap: colliding.bootstrap })).toThrow("distinct, non-Sharing table");
		// Nothing was installed: the correct configuration still enables.
		enable();
	});

	test("each option is read once (a getter cannot swap the projection after validation)", () => {
		const { base } = setup();
		let reads = 0;
		const options = Object.defineProperty({ ...base }, "identity", {
			enumerable: true,
			get() {
				reads += 1;
				// A first read that validates, then a value that would not.
				return reads === 1 ? base.identity : { identity: {} };
			},
		});
		enableSqliteInheritedReads(options as never);
		expect(reads).toBe(1);
	});

	test("enabling twice", () => {
		const { enable } = setup();
		enable();
		expect(() => enable()).toThrow("already enabled");
	});

	test("a command map that differs from the opted-in types", () => {
		const { enable } = setup();
		expect(() =>
			enable({
				commands: {
					...sharingInheritanceContractCommands,
					types: { folder: sharingInheritanceContractCommands.types.folder },
				},
			}),
		).toThrow(InheritanceConfigurationError);
	});
});

describe("the control facade and inventory need their own objects", () => {
	test("a non-versioned sharing instance and a foreign control are refused", () => {
		expect(() =>
			createSqliteHierarchyControl({
				sharing: {} as never,
				policy,
				commands,
				bootstrap: {} as never,
				authorityEpoch: "epoch-1",
				configurationGeneration: "x",
			}),
		).toThrow();
		expect(() => rotateSqliteHierarchyEpoch({} as never, "t1", async () => null)).toThrow(
			TypeError,
		);
		expect(() => runSqliteHierarchyInventory({} as never, "t1")).toThrow(
			"Expected a SQLite hierarchy control facade",
		);
	});
});

describe("enableSqliteInheritedReads and storage claims", () => {
	test("storage a flat Sharing instance already claimed is refused, before any adapter changes", () => {
		const { enable, definition } = setup();
		const folder = (definition.resources as Record<string, { readonly adapter: unknown }>).folder;
		const basePolicy = sharingInheritanceContractPolicy as unknown as {
			readonly resources: Record<string, { readonly actions?: unknown }>;
			readonly roles: Record<string, unknown>;
		};
		// A flat instance over the folder storage (folder not recursive in its policy).
		createSharing({
			definition: defineSharing({
				policy: definePolicy({
					resources: {
						...basePolicy.resources,
						folder: { actions: basePolicy.resources.folder?.actions },
					},
					roles: basePolicy.roles,
				} as never),
				resources: {
					folder: {
						...sharingInheritanceContractResources.folder,
						inheritance: undefined,
						adapter: folder?.adapter,
					},
				} as never,
			}),
			identity: remote as never,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		} as never);
		expect(() => enable()).toThrow("already serves flat access");
		// Nothing was configured: a second attempt refuses the same way, not as "already enabled".
		expect(() => enable()).toThrow("already serves flat access");
	});
});
