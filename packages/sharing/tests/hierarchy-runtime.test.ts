/**
 * The R6 §5 transaction-local identity contract (`captureLocalIdentity`) every inherited read,
 * hierarchy command and enrolled writer evaluates, plus the runtime registries it relies on: the
 * qualified policy-issuer registry, the read runtime's configuration view, the local-resolver failure
 * mapping and the pending (unbuilt-path) identity provider.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy } from "@rolebook/core";
import { createMemoryPolicyStore } from "../src/index.js";
import {
	captureLocalIdentity,
	HierarchyUnavailableError,
	hierarchyReadRuntime,
	localIdentityFailure,
	PENDING_QUALIFIED_POLICY_IDENTITY,
	qualifiedPolicyIssuer,
	registerQualifiedPolicyIssuer,
} from "../src/internal/transaction-runtime.js";

const tenantId = "t1";
const alice = { type: "user", id: "alice" } as const;
const evaluatedAt = "2026-11-13T12:00:00.000Z";
const later = "2026-11-13T13:00:00.000Z";
const resolution = (
	changes: Record<string, unknown> = {},
	principal: Record<string, unknown> = {},
) => ({
	principal: {
		eligible: true,
		subject: alice,
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
		authorizationFacts: [
			{ type: "local-projection", tenantId, subject: alice, values: { revision: "1" } },
		],
		...principal,
	},
	authority: "complete-local-projection",
	expiryDependencies: [later],
	revisions: [{ domain: "identityProjection", scope: "projection", revision: "1" }],
	...changes,
});
const capture = (raw: unknown, role: "actor" | "target" = "actor") =>
	captureLocalIdentity(raw, tenantId, alice, evaluatedAt, role);
const unavailable = { code: "HIERARCHY_UNAVAILABLE", reason: "identity_unavailable" };

describe("captureLocalIdentity (complete local projection contract)", () => {
	test("a complete, live local projection is captured as a frozen copy", () => {
		const raw = resolution({
			expiryDependencies: [later, "2026-11-13T13:00:00.000001Z"],
			revisions: [
				{ domain: "identityProjection", scope: "projection", revision: "1" },
				{ domain: "groupMembership", scope: "teams", revision: "4" },
			],
		});
		const captured = capture(raw);
		expect(captured).toMatchObject({
			principal: { subject: alice, eligible: true },
			expiryDependencies: [later, "2026-11-13T13:00:00.000001Z"],
		});
		expect(Object.isFrozen(captured)).toBe(true);
		expect(captured?.revisions).toHaveLength(2);
	});

	test("an ineligible answer is a closed denial; an expired dependency makes the answer not live", () => {
		expect(capture(resolution({}, { eligible: false }))).toBeUndefined();
		expect(
			capture(resolution({ expiryDependencies: ["2026-11-13T11:00:00.000Z"] })),
		).toBeUndefined();
	});

	test("every malformed or non-local answer is identity_unavailable, never a remote fallback", () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		for (const raw of [
			cyclic,
			null,
			[resolution()],
			resolution({ authority: "remote-directory" }),
			resolution({ expiryDependencies: "later" }),
			resolution({ expiryDependencies: Array.from({ length: 1025 }, () => later) }),
			resolution({
				revisions: Array.from({ length: 65 }, () => ({
					domain: "identityProjection",
					scope: "s",
					revision: "1",
				})),
			}),
			// instants: wrong precision, not canonical, year 0000, not a string
			resolution({ expiryDependencies: ["2026-11-13T13:00:00Z"] }),
			resolution({ expiryDependencies: ["2026-02-30T13:00:00.000Z"] }),
			resolution({ expiryDependencies: ["0000-01-01T00:00:00.000Z"] }),
			resolution({ expiryDependencies: [1700000000000] }),
			// revisions: unknown domain, missing fields, no identityProjection domain
			resolution({ revisions: [{ domain: "policy", scope: "s", revision: "1" }] }),
			resolution({ revisions: [{ domain: "identityProjection", scope: 1, revision: "1" }] }),
			resolution({ revisions: [null] }),
			resolution({ revisions: [{ domain: "groupMembership", scope: "teams", revision: "1" }] }),
			// principal: another subject, or no subject authorization fact
			resolution({}, { subject: { type: "user", id: "mallory" } }),
			resolution({}, { authorizationFacts: [] }),
		])
			expect(() => capture(raw)).toThrow(expect.objectContaining(unavailable));
		// A group principal is never an actor (target seeds only).
		expect(() => capture(resolution({}, { group: true }))).toThrow(
			expect.objectContaining(unavailable),
		);
	});
});

describe("runtime registries and failure mapping", () => {
	test("the qualified issuer is registered once per first-party store; unregistered stores have none", () => {
		const store = createMemoryPolicyStore();
		expect(qualifiedPolicyIssuer(store)).toBeUndefined();
		expect(qualifiedPolicyIssuer(undefined)).toBeUndefined();
		registerQualifiedPolicyIssuer(store, '["app","rolebook"]');
		expect(qualifiedPolicyIssuer(store)).toBe('["app","rolebook"]');
		expect(() => registerQualifiedPolicyIssuer(store, '["app","other"]')).toThrow(
			"already registered",
		);
	});

	test("the read runtime exposes only configured types' member and ownership roles", () => {
		const policy = definePolicy({
			resources: {
				folder: { actions: ["read"] },
				document: { parent: "folder", actions: ["read"] },
			},
			roles: {
				viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			},
		});
		const compiledRuntime = {
			policyIssuer: '["app","rolebook"]',
			activeGeneration: "1",
			activeDigest: "none",
			tenantRolesRevision: "0",
		};
		const resources = {
			document: { memberRoles: { viewer: "viewer" }, ownershipRole: "viewer" },
		} as never;
		expect(hierarchyReadRuntime({ policy, resources })).toBeUndefined();
		const runtime = hierarchyReadRuntime({ policy, resources, compiledRuntime });
		expect(runtime?.runtime).toBe(compiledRuntime);
		expect(runtime?.graph.parentOf("document")).toBe("folder");
		expect(runtime?.configurations("document")).toEqual({
			memberRoles: { viewer: "viewer" },
			ownershipRole: "viewer",
		});
		expect(runtime?.configurations("folder")).toBeUndefined();
		expect(runtime?.configurations("constructor")).toBeUndefined();
		// The graph is computed once per policy object.
		expect(hierarchyReadRuntime({ policy, resources, compiledRuntime })?.graph).toBe(
			runtime?.graph,
		);
	});

	test("local resolver faults: TypeError and consistency refusals are typed; database faults propagate", () => {
		const consistency = (error: unknown) => error instanceof RangeError;
		expect(() => localIdentityFailure(new TypeError("bad row"), consistency)).toThrow(
			expect.objectContaining(unavailable),
		);
		expect(() => localIdentityFailure(new RangeError("snapshot moved"), consistency)).toThrow(
			expect.objectContaining(unavailable),
		);
		const fault = new Error("connection reset");
		expect(() => localIdentityFailure(fault, consistency)).toThrow(fault);
	});

	test("the pending qualified identity provider refuses every request (unbuilt paths)", async () => {
		expect(PENDING_QUALIFIED_POLICY_IDENTITY.status).toBe("pending");
		const refused = await PENDING_QUALIFIED_POLICY_IDENTITY.readTenantIdentity({
			tenantId,
			controlProfileId: '["app","rolebook_control"]',
		}).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(HierarchyUnavailableError);
		expect(refused).toMatchObject({ reason: "policy_identity_unresolved" });
	});
});

describe("Sharing instances claim their adapters' storage", () => {
	const setup = async () => {
		const { registerHierarchyReadEntry } = await import("../src/hierarchy-runtime.js");
		const {
			defineSharing,
			createSharing,
			createVersionedSharing,
			createMemorySharingAdapter,
			createHmacInvitationTokens,
		} = await import("../src/index.js");
		// One storage shared by two adapter objects (as two first-party adapters over the same tables).
		const storage: { kind: "inheriting" | "managed" | "flat" | undefined } = { kind: undefined };
		const adapter = () => {
			const target = Object.create(createMemorySharingAdapter()) as object;
			Object.defineProperty(target, "policyFence", { value: "enforced" });
			registerHierarchyReadEntry(target, {
				read: async () => ({ kind: "flat" }) as never,
				storageClaimable: (kind) => storage.kind === undefined || storage.kind === kind,
				claimStorage: (kind) => {
					storage.kind = kind;
				},
				storageToken: () => storage,
			});
			return target;
		};
		const policy = (roles: Record<string, unknown>, recursive = true) =>
			definePolicy({
				resources: { folder: { ...(recursive ? { recursive: true } : {}), actions: ["read"] } },
				roles,
			} as never);
		const roles = {
			folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
			folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		};
		const configuration = (target: object, inherits: boolean) => ({
			adapter: target,
			...(inherits ? { inheritance: "ancestors" as const } : {}),
			memberRoles: { viewer: "folder_viewer" },
			ownershipRole: "folder_owner",
			actions: { read: "folder:read" },
			management: { members: "folder:read", invitations: "folder:read", ownership: "folder:read" },
		});
		const create = (definition: unknown) =>
			createSharing({
				definition,
				identity: {
					resolvePrincipal: async () => {
						throw new Error("unused");
					},
					matchesInvitationRecipient: async () => false,
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
			} as never);
		return {
			storage,
			adapter,
			policy,
			roles,
			configuration,
			defineSharing,
			create,
			createVersionedSharing,
			createMemoryPolicyStore,
			createHmacInvitationTokens,
		};
	};

	test("defining claims nothing: a failed or discarded definition leaves the storage free", async () => {
		const { storage, adapter, policy, roles, configuration, defineSharing } = await setup();
		const first = adapter();
		// A role typo: the opted-in definition throws.
		expect(() =>
			defineSharing({
				policy: policy({ folder_owner: roles.folder_owner }),
				resources: { folder: configuration(first, true) },
			} as never),
		).toThrow();
		// A valid opted-in definition that is never used.
		defineSharing({
			policy: policy(roles),
			resources: { folder: configuration(first, true) },
		} as never);
		expect(storage.kind).toBeUndefined();
	});

	test("an instance claims its storage; a conflicting instance throws, on any adapter object", async () => {
		const { storage, adapter, policy, roles, configuration, defineSharing, create } = await setup();
		create(
			defineSharing({
				policy: policy(roles, false),
				resources: { folder: configuration(adapter(), false) },
			} as never),
		);
		expect(storage.kind).toBe("flat");
		// An opted-in instance over the same storage, through a second adapter object, is refused.
		const opted = defineSharing({
			policy: policy(roles),
			resources: { folder: configuration(adapter(), true) },
		} as never);
		expect(() => create(opted)).toThrow("not both");
		expect(storage.kind).toBe("flat");
		// Another flat instance is fine.
		create(
			defineSharing({
				policy: policy(roles, false),
				resources: { folder: configuration(adapter(), false) },
			} as never),
		);
	});

	test("one definition using a storage for both kinds claims nothing before throwing", async () => {
		const { storage, adapter, roles, configuration, defineSharing, create } = await setup();
		const definition = defineSharing({
			policy: definePolicy({
				resources: {
					folder: { recursive: true, actions: ["read"] },
					note: { actions: ["read"] },
				},
				roles: {
					...roles,
					note_viewer: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] },
					note_owner: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] },
				},
			} as never),
			resources: {
				folder: configuration(adapter(), true),
				note: {
					...configuration(adapter(), false),
					memberRoles: { viewer: "note_viewer" },
					ownershipRole: "note_owner",
					actions: { read: "note:read" },
					management: { members: "note:read", invitations: "note:read", ownership: "note:read" },
				},
			},
		} as never);
		expect(() => create(definition)).toThrow("in this definition");
		expect(storage.kind).toBeUndefined();
	});

	test("a versioned instance claims only after it validates", async () => {
		const {
			storage,
			adapter,
			policy,
			roles,
			configuration,
			defineSharing,
			createVersionedSharing,
			createHmacInvitationTokens,
		} = await setup();
		const definition = defineSharing({
			policy: policy(roles),
			resources: { folder: configuration(adapter(), true) },
		} as never);
		await expect(
			createVersionedSharing({
				definition,
				identity: {
					resolvePrincipal: async () => {
						throw new Error("unused");
					},
					matchesInvitationRecipient: async () => false,
				},
				invitationTokens: createHmacInvitationTokens(
					"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
				),
				policyStore: createMemoryPolicyStore(),
				requiredPolicyRoles: ["missing_role"],
				monotonicNow: () => 0,
			} as never),
		).rejects.toMatchObject({ code: "SEED_INVALID" });
		expect(storage.kind).toBeUndefined();
	});

	test("a definition accessor is read once: the claim matches the evaluated catalog", async () => {
		const { storage, adapter, policy, roles, configuration, defineSharing } = await setup();
		const target = adapter();
		const opted = defineSharing({
			policy: policy(roles),
			resources: { folder: configuration(target, true) },
		} as never);
		const flat = defineSharing({
			policy: policy(roles, false),
			resources: { folder: configuration(target, false) },
		} as never);
		let reads = 0;
		const { createSharing, createHmacInvitationTokens } = await import("../src/index.js");
		// Each read of `definition` answers a different, valid definition.
		const instance = createSharing({
			get definition() {
				reads += 1;
				return reads === 1 ? opted : flat;
			},
			identity: {
				resolvePrincipal: async () => {
					throw new Error("unused");
				},
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		} as never) as unknown;
		expect(reads).toBe(1);
		expect(instance).toBeDefined();
		expect(storage.kind).toBe("inheriting");
	});

	test("auditHistory refuses an opted-in type by tenant before identity", async () => {
		const { adapter, policy, roles, configuration, defineSharing } = await setup();
		const { createSharing, createHmacInvitationTokens } = await import("../src/index.js");
		let identityCalls = 0;
		const sharing = createSharing({
			definition: defineSharing({
				policy: policy(roles),
				resources: { folder: configuration(adapter(), true) },
			} as never),
			identity: {
				resolvePrincipal: async (input: { tenantId: string; subject: unknown }) => {
					identityCalls += 1;
					return {
						eligible: false,
						subject: input.subject,
						tenantScope: { type: "workspace", id: input.tenantId },
						assignments: [],
					};
				},
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: createHmacInvitationTokens(
				"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
			),
		} as never);
		// The fake entry routes every tenant flat: an ineligible actor is refused by tenant, not denied.
		await expect(
			sharing
				.forTenant({ tenantId: "t1", actor: { type: "user", id: "alice" } })
				.auditHistory({ resource: { type: "folder", id: "f1" }, limit: 10 } as never),
		).rejects.toMatchObject({ reason: "not_enrolled" });
		expect(identityCalls).toBe(0);
	});

	test("getter-backed configurations are snapshotted as validation reads them", async () => {
		const { storage, adapter, policy, roles, configuration, create } = await setup();
		// `inheritance` from a prototype getter: validated as opted in, claimed as inheriting.
		const inherited = Object.create({
			get inheritance() {
				return "ancestors";
			},
		}) as Record<string, unknown>;
		Object.assign(inherited, configuration(adapter(), false));
		create({ policy: policy(roles), resources: { folder: inherited } });
		expect(storage.kind).toBe("inheriting");
	});

	test("a flat configuration with getter-backed properties constructs", async () => {
		const { storage, adapter, policy, roles, configuration, create } = await setup();
		const base = configuration(adapter(), false);
		const flat = Object.create({
			get ownershipRole() {
				return base.ownershipRole;
			},
		}) as Record<string, unknown>;
		const { ownershipRole: _owner, ...rest } = base;
		Object.assign(flat, rest);
		expect(() =>
			create({ policy: policy(roles, false), resources: { folder: flat } }),
		).not.toThrow();
		expect(storage.kind).toBe("flat");
	});

	test("a flat configuration that refuses unknown property reads constructs", async () => {
		const { storage, adapter, policy, roles, configuration, create } = await setup();
		const base = configuration(adapter(), false) as Record<string, unknown>;
		const strict = new Proxy(base, {
			get(target, key) {
				if (typeof key === "string" && !(key in target)) throw new Error(`Unknown setting ${key}`);
				return Reflect.get(target, key);
			},
		});
		expect(() =>
			create({ policy: policy(roles, false), resources: { folder: strict } }),
		).not.toThrow();
		expect(storage.kind).toBe("flat");
	});
});
