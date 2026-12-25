/**
 * The public inherited-access entry points refuse every unsupported shape before any adapter is
 * changed (sharing.inheritance/1). No database work happens here: everything is decided at
 * configuration time.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import { trustedResource } from "@rolebook/core";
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
import {
	hierarchyMutationEntry,
	hierarchyReadEntry,
	registerHierarchyReadEntry,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	createPostgresBootstrapIntegrity,
	createPostgresHierarchyControl,
	createPostgresLocalIdentityProjection,
	createPostgresSharingAdapter,
	enablePostgresInheritedReads,
	type ParameterizedSqlExecutor,
	runPostgresHierarchyInventory,
	rotatePostgresHierarchyEpoch,
} from "../src/index.js";

const SCHEMA = "app";
const profile = { schema: SCHEMA, prefix: "rolebook_control" } as const;
/**
 * Configuration only: nothing here reaches the database. Each setup gets its own executor object,
 * so storage claims (keyed by executor and tables) never cross tests.
 */
const noDatabase = () =>
	({
		async query() {
			throw new Error("no database in this test");
		},
		async transaction() {
			throw new Error("no database in this test");
		},
	}) as unknown as ParameterizedSqlExecutor;
const executor = noDatabase();
const descriptor = (type: string, resourceSqlType: "text" | "uuid" = "text") => ({
	resourceType: type,
	resourceSqlType,
	table: [SCHEMA, type] as const,
	sharingTablePrefix: `rb_${type}`,
	tenantColumn: "workspace_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
		trustedResource({ type, id: String(row.id) }, [], {}),
});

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
		/** uuid resource ID columns. */
		readonly uuid?: boolean;
	} = {},
) {
	const projection = createPostgresLocalIdentityProjection({
		table: [SCHEMA, "identity_projection"],
	});
	const executor = noDatabase();
	const adapter = (type: string) =>
		createPostgresSharingAdapter({
			executor,
			resource: descriptor(type, options.uuid ? "uuid" : "text"),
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
	const bootstrap = createPostgresBootstrapIntegrity({
		profile: options.otherProfile ? { schema: SCHEMA, prefix: "other_control" } : profile,
		policyStore: { schema: SCHEMA, tablePrefix: "rolebook" },
		descriptor: {
			resourceType: "tenant_admin",
			schema: SCHEMA,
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
		enablePostgresInheritedReads({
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

describe("enablePostgresInheritedReads refuses before changing any adapter", () => {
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
		).toThrow("first-party PostgreSQL local identity projection");
	});

	test("an adapter without pageIdentity", () => {
		const { enable } = setup({ pageIdentity: false });
		expect(() => enable()).toThrow("needs an adapter configured with pageIdentity");
	});

	test("a non-inheriting first-party type in the same definition", () => {
		const { enable } = setup({ note: true });
		expect(() => enable()).toThrow("put flat PostgreSQL types in their own Sharing definition");
	});

	test("a bootstrap provider of another control profile, before any adapter changes", () => {
		const { enable } = setup();
		const foreign = setup({ otherProfile: true });
		expect(() => enable({ bootstrap: foreign.bootstrap })).toThrow("one hierarchy control profile");
		// Nothing was installed: the correct configuration still enables.
		enable();
	});

	test("an inheriting type on an adapter that is not a first-party PostgreSQL adapter", () => {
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
		).toThrow("needs a first-party PostgreSQL adapter");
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
		enablePostgresInheritedReads(options as never);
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
			createPostgresHierarchyControl({
				sharing: {} as never,
				policy,
				commands,
				bootstrap: {} as never,
				authorityEpoch: "epoch-1",
				configurationGeneration: "x",
			}),
		).toThrow();
		expect(() => rotatePostgresHierarchyEpoch({} as never, "t1", async () => null)).toThrow(
			TypeError,
		);
		expect(() => runPostgresHierarchyInventory({} as never, "t1")).toThrow(
			"Expected a PostgreSQL hierarchy control facade",
		);
	});
});

describe("a malformed resource key is classified like any other", () => {
	test("execute and the decision read classify the tenant before the closed-key shortcut", async () => {
		const { enable, definition } = setup({ uuid: true });
		enable();
		// An opted-in instance claims the storage as inheriting.
		createSharing({
			definition,
			identity: remote as never,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		} as never);
		const adapter = (definition.resources as Record<string, { readonly adapter: unknown }>).folder
			?.adapter;
		const mutation = hierarchyMutationEntry(adapter);
		const read = hierarchyReadEntry(adapter);
		if (!mutation || !read) throw new Error("no entries");
		// The executor throws on any query: reaching it proves the tenant is classified first, so the
		// answer for a key the uuid column cannot hold depends on the tenant, not on the key.
		await expect(
			mutation.mutate({
				tenantId: "tenant_c",
				actor: { type: "user", id: "bob" },
				resourceId: "not-a-uuid",
				command: { kind: "grantRole", idempotencyKey: "malformed-key" } as never,
				hierarchy: undefined,
				run: async () => {
					throw new Error("never run");
				},
			}),
		).rejects.toThrow("no database in this test");
		await expect(
			read.read({
				tenantId: "tenant_c",
				actor: { type: "user", id: "bob" },
				resourceId: "not-a-uuid",
				hierarchy: undefined,
			}),
		).rejects.toThrow("no database in this test");
		// The direct entry points classify first too (instead of answering missing / not_found).
		const direct = adapter as {
			readMutationIdempotency(input: unknown): Promise<unknown>;
			applyMutation(input: unknown): Promise<unknown>;
		};
		await expect(
			direct.readMutationIdempotency({
				tenantId: "tenant_c",
				resourceId: "not-a-uuid",
				actor: { type: "user", id: "bob" },
				idempotencyKey: "direct-key",
			}),
		).rejects.toThrow("no database in this test");
		await expect(
			direct.applyMutation({
				tenantId: "tenant_c",
				resourceId: "not-a-uuid",
				idempotencyKey: "direct-key",
				mutation: { kind: "grantRole", subject: { type: "user", id: "member" }, role: "viewer" },
				audit: { id: "audit-direct", occurredAt: new Date(0) },
			}),
		).rejects.toThrow("no database in this test");
	});
});

describe("enablePostgresInheritedReads and storage claims", () => {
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

describe("flat storage keeps the closed-key shortcut", () => {
	test("a flat adapter with no control profile denies an impossible uuid without any database read", async () => {
		const projection = createPostgresLocalIdentityProjection({
			table: [SCHEMA, "identity_projection"],
		});
		// Unqualified table, no hierarchyControl: no control profile at all (legacy descriptor).
		const adapter = createPostgresSharingAdapter({
			executor,
			resource: { ...descriptor("note", "uuid"), table: ["note"] } as never,
			lockEligibleSubjects: projection.lockEligibleSubjects,
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					note: {
						adapter,
						memberRoles: { viewer: "note_viewer" },
						ownershipRole: "note_owner",
						actions: { read: "note:read" },
						management: {
							members: "note:manage",
							invitations: "note:manage",
							ownership: "note:manage",
						},
					},
				} as never,
			}),
			identity: {
				async resolvePrincipal(input: { tenantId: string; subject: unknown }) {
					return {
						eligible: true,
						subject: input.subject,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			} as never,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		} as never);
		// The executor throws on any query: the answer comes from the shortcut alone.
		expect(
			await sharing
				.forTenant({ tenantId: "t1", actor: { type: "user", id: "bob" } })
				.authorize({ resource: { type: "note", id: "not-a-uuid" }, action: "read" } as never),
		).toMatchObject({ allowed: false });
	});
});
