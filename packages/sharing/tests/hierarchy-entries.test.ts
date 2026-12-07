/**
 * Sharing's first-party hierarchy ENTRY routes (R6 §5 reads, W3 mutations), driven through the
 * public `authorize`/`permissions`/`execute` of a plain Sharing instance whose adapter registers
 * the package-internal entries exactly as the first-party SQL adapters do at construction.
 *
 * - Read entry: `flat` keeps the generic route; `inherited` evaluates ONLY the local principal the
 *   read attached as evidence (the generic identity callback is never consulted), projecting the
 *   stored chain memberships; a mismatched state is the ordinary closed denial; a state without
 *   evidence (or for another actor) is `identity_unavailable`; an unknown token is `corrupt`.
 * - Mutation entry: `flat` keeps the generic route; `enrolled` returns the entry's result as is;
 *   `closed` is the uniform closed refusal; a thrown tenant-level unavailability escapes typed.
 * - Each registry accepts one entry per adapter.
 * The SQL suites own the real transactional entries; this suite owns Sharing's routing contract.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	HierarchyUnavailableError,
	type SharingAccessSnapshot,
	type TenantPrincipal,
} from "../src/index.js";
import { captureAuthorizationDecisionMetadata } from "../src/index.js";
import { inheritanceBindingOf } from "../src/internal/transaction-runtime.js";
import {
	attachInheritedEvidence,
	establishInheritedReadPoint,
	type HierarchyAdmissionRow,
	hierarchyDecisionMetadata,
	hierarchyTypeGraph,
	type InheritedResourceSnapshot,
	type QualifiedTenantPolicyIdentity,
	registerHierarchyMutationEntry,
	registerHierarchyReadEntry,
} from "../src/internal/transaction-runtime.js";

const tenantId = "t1";
const alice = { type: "user", id: "alice" } as const;
const bob = { type: "user", id: "bob" } as const;
const d1 = { type: "document", id: "d1" } as const;
const f1 = { type: "folder", id: "f1" } as const;
const evaluatedAt = "2026-11-13T12:00:00.000Z";
const invitationKey = "rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml";

const policy = definePolicy({
	resources: {
		folder: { actions: ["read"] },
		document: { parent: "folder", actions: ["read", "manage"] },
	},
	roles: {
		folder_viewer: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:read" },
				{ effect: "allow", permission: "document:read" },
			],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:manage" },
			],
		},
	},
});

const profile = '["app","rolebook_control"]';
const digest = `sha256:${"a".repeat(64)}`;
const identity: QualifiedTenantPolicyIdentity = {
	policyStoreId: '["app","rolebook"]',
	activeGeneration: "3",
	activeDigest: "sha256:abc",
	catalogGeneration: "1",
	controlProfileId: profile,
	tenantRolesRevision: "0",
};
const admission: HierarchyAdmissionRow = {
	tenantId,
	state: "active",
	resumes: null,
	lifecycleGeneration: "7",
	authorityEpoch: "epoch-1",
	protocolFloor: 1,
	protectedBatchReceiptFloor: 2,
	configurationGeneration: "c1",
	policyGeneration: "3",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	inheritingTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
	bootstrapDescriptorDigest: digest,
	receiptBootstrapDigest: digest,
	membershipRevision: "0",
	receiptDigest: "sha256:receipt",
	quarantine: null,
	policyIssuer: { policyStoreId: identity.policyStoreId, controlProfileId: profile },
	activeDigest: identity.activeDigest,
	catalogGeneration: identity.catalogGeneration,
};
const readPoint = establishInheritedReadPoint({
	admission,
	controlProfileId: profile,
	authorityEpoch: "epoch-1",
	readIdentity: identity,
	runtimeIdentity: identity,
	evaluatedAt,
	bootstrap: { descriptorDigest: digest, resourceType: "tenant_admin" },
});
const chain = [
	{ ref: d1, linkRevision: "2" },
	{ ref: f1, linkRevision: "1" },
];
const configurations = (type: string) =>
	type === "folder"
		? { memberRoles: { viewer: "folder_viewer" }, ownershipRole: "folder_owner" }
		: type === "document"
			? { memberRoles: { viewer: "document_viewer" }, ownershipRole: "document_owner" }
			: undefined;
const runtime = {
	inheritance: inheritanceBindingOf({}),
	runtime: {
		policyIssuer: identity.policyStoreId,
		activeGeneration: identity.activeGeneration,
		activeDigest: identity.activeDigest,
		tenantRolesRevision: identity.tenantRolesRevision,
	},
	graph: hierarchyTypeGraph(policy.resources),
	configurations,
};
const metadata = hierarchyDecisionMetadata({
	base: captureAuthorizationDecisionMetadata({
		schemaVersion: 1,
		scopeId: "scope",
		authorityEpoch: "epoch-1",
		policyVersion: "3",
		revisions: [{ domain: "policy", scope: "global", revision: "3" }],
		evaluatedAt,
		consistency: {
			mode: "consistentLocalSnapshot",
			snapshotId: "s1",
			snapshotObservedAt: evaluatedAt,
		},
	}),
	readPoint,
	chain,
	validUntil: null,
	bootstrap: {
		type: "tenant_admin",
		id: "admin",
		incarnation: "1",
		version: "v1",
		descriptorDigest: digest,
	},
	principalGenerations: [],
});
const localPrincipal = (subject: ResourceRef): TenantPrincipal => ({
	eligible: true,
	subject,
	tenantScope: { type: "workspace", id: tenantId },
	assignments: [],
});

/** An adapter-served inherited state for d1 carrying `memberships` on the stored chain. */
function inheritedState(
	memberships: InheritedResourceSnapshot["memberships"],
	options: {
		readonly principal?: ResourceRef;
		readonly resourceId?: string;
		readonly evidence?: false;
	} = {},
): SharingAccessSnapshot {
	const resourceId = options.resourceId ?? "d1";
	const state: SharingAccessSnapshot = {
		tenantId,
		resourceId,
		// The adapter serves the resource with its stored ancestry (the chain above the target).
		resource: trustedResource({ type: "document", id: resourceId }, [f1], {}),
		resourceVersion: "v1",
		sharingRevision: "1",
		ownership: { subject: bob, createdAt: new Date(evaluatedAt), createdBy: bob },
		memberships: [],
	};
	if (options.evidence === false) return state;
	return attachInheritedEvidence(state, {
		readPoint,
		snapshot: { chain, owner: bob, memberships },
		runtime,
		metadata,
		principal: localPrincipal(options.principal ?? alice),
		expiryDependencies: [],
	});
}

function fixture() {
	const adapter = createMemorySharingAdapter({ clock: { now: () => new Date(evaluatedAt) } });
	const genericCalls: string[] = [];
	const sharing = createSharing({
		definition: defineSharing({
			policy,
			resources: {
				document: {
					adapter,
					memberRoles: { viewer: "document_viewer" },
					ownershipRole: "document_owner",
					actions: { read: "document:read" },
					management: {
						members: "document:manage",
						invitations: "document:manage",
						ownership: "document:manage",
					},
				},
			},
		}),
		identity: {
			async resolvePrincipal(input: { readonly subject: ResourceRef }) {
				genericCalls.push(input.subject.id);
				return localPrincipal(input.subject);
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(invitationKey),
	});
	return { adapter, sharing, genericCalls };
}

describe("first-party read entry routing", () => {
	test("inherited: only the attached local principal and the chain memberships decide; no generic identity", async () => {
		const { adapter, sharing, genericCalls } = fixture();
		let served: SharingAccessSnapshot | undefined;
		const reads: unknown[] = [];
		registerHierarchyReadEntry(adapter, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			async read(input) {
				reads.push(input);
				return { kind: "inherited", state: served };
			},
		});
		const as = sharing.forTenant({ tenantId, actor: alice });
		served = inheritedState([{ scope: f1, subject: alice, role: "viewer" }]);
		expect(await as.authorize({ resource: d1, action: "read" })).toMatchObject({ allowed: true });
		expect(reads).toEqual([{ tenantId, actor: alice, resourceId: "d1", hierarchy: undefined }]);
		// The same chain without alice's ancestor row: denied (identity assignments are empty).
		served = inheritedState([{ scope: f1, subject: bob, role: "viewer" }]);
		expect(await as.authorize({ resource: d1, action: "read" })).toMatchObject({ allowed: false });
		// permissions (identity + owner only, memberships still validated) for the same evidence.
		served = inheritedState([{ scope: f1, subject: alice, role: "viewer" }]);
		expect(await as.permissions({ resource: d1 })).toBeDefined();
		expect(genericCalls).toEqual([]);
	});

	test("inherited: absent or mismatched state is the closed denial; missing or foreign evidence and unknown tokens are typed", async () => {
		const { adapter, sharing, genericCalls } = fixture();
		let answer: unknown;
		registerHierarchyReadEntry(adapter, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			read: async () => answer as never,
		});
		const as = sharing.forTenant({ tenantId, actor: alice });
		for (const state of [undefined, inheritedState([], { resourceId: "d2" })]) {
			answer = { kind: "inherited", state };
			expect(await as.authorize({ resource: d1, action: "read" })).toMatchObject({
				allowed: false,
				code: "NOT_FOUND_OR_DENIED",
			});
		}
		for (const state of [
			inheritedState([], { evidence: false }),
			inheritedState([], { principal: bob }),
		]) {
			answer = { kind: "inherited", state };
			await expect(as.authorize({ resource: d1, action: "read" })).rejects.toMatchObject({
				code: "HIERARCHY_UNAVAILABLE",
				reason: "identity_unavailable",
			});
		}
		// A projection the stored evidence cannot support (an unknown stored role label) is typed.
		answer = {
			kind: "inherited",
			state: inheritedState([{ scope: f1, subject: alice, role: "ghost" }]),
		};
		await expect(as.authorize({ resource: d1, action: "read" })).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
		});
		answer = { kind: "mystery" };
		await expect(as.authorize({ resource: d1, action: "read" })).rejects.toMatchObject({
			reason: "corrupt",
		});
		expect(genericCalls).toEqual([]);
	});

	test("flat: the generic route decides; a second registration is refused", async () => {
		const { adapter, sharing, genericCalls } = fixture();
		const entry = {
			read: async () => ({ kind: "flat" as const }),
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
		};
		registerHierarchyReadEntry(adapter, entry);
		expect(() => registerHierarchyReadEntry(adapter, entry)).toThrow("already registered");
		expect(
			await sharing
				.forTenant({ tenantId, actor: alice })
				.authorize({ resource: d1, action: "read" }),
		).toMatchObject({ allowed: false });
		expect(genericCalls).toEqual(["alice"]);
	});
});

/** sharing.inheritance/1: describeAccess builds its `inherited` section from the read's evidence. */
describe("describeAccess inherited section", () => {
	const carol = { type: "user", id: "carol" } as const;
	const configuration = (type: "folder" | "document", adapter: unknown) => ({
		adapter,
		memberRoles: { viewer: `${type}_viewer` },
		ownershipRole: `${type}_owner`,
		actions: { read: `${type}:read` },
		management: {
			members: `${type}:manage`,
			invitations: `${type}:manage`,
			ownership: `${type}:manage`,
		},
		inheritance: "ancestors" as const,
	});
	function describeFixture() {
		const adapter = createMemorySharingAdapter({ clock: { now: () => new Date(evaluatedAt) } });
		const folders = createMemorySharingAdapter({ clock: { now: () => new Date(evaluatedAt) } });
		const ownerPolicy = definePolicy({
			resources: {
				folder: { actions: ["read", "manage"] },
				document: { parent: "folder", actions: ["read", "manage"] },
			},
			roles: {
				folder_viewer: {
					scope: "folder",
					rules: [
						{ effect: "allow", permission: "folder:read" },
						{ effect: "allow", permission: "document:read" },
					],
				},
				folder_owner: {
					scope: "folder",
					rules: [{ effect: "allow", permission: "folder:manage" }],
				},
				document_viewer: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
				document_owner: {
					scope: "document",
					rules: [
						{ effect: "allow", permission: "document:read" },
						{ effect: "allow", permission: "document:manage" },
					],
				},
			},
		});
		let served: SharingAccessSnapshot | undefined;
		const reads: unknown[] = [];
		registerHierarchyReadEntry(adapter, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			async read(input) {
				reads.push(input);
				return { kind: "inherited", state: served };
			},
		});
		registerHierarchyReadEntry(folders, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			read: async () => ({ kind: "flat" }),
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy: ownerPolicy,
				resources: {
					document: configuration("document", adapter),
					folder: configuration("folder", folders),
				} as never,
			}),
			identity: {
				async resolvePrincipal(input: { readonly subject: ResourceRef }) {
					return localPrincipal(input.subject);
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			clock: { now: () => new Date(evaluatedAt) },
		});
		const serve = (state: SharingAccessSnapshot) => {
			served = state;
		};
		return { sharing, serve, reads };
	}
	const asOwner = (sharing: ReturnType<typeof describeFixture>["sharing"]) =>
		sharing.forTenant({ tenantId, actor: bob }).describeAccess({ resource: d1 } as never);

	test("lists live ancestor memberships nearest first with their source, and asks for every member", async () => {
		const { sharing, serve, reads } = describeFixture();
		serve(
			inheritedState(
				[
					{
						scope: f1,
						subject: carol,
						role: "viewer",
						expiresAt: new Date("2030-01-01T00:00:00.000Z"),
					},
					{ scope: f1, subject: alice, role: "viewer" },
					{
						scope: f1,
						subject: { type: "user", id: "gone" },
						role: "viewer",
						expiresAt: new Date("2000-01-01T00:00:00.000Z"),
					},
					{ scope: d1, subject: alice, role: "viewer" },
				],
				{ principal: bob },
			),
		);
		const described = await asOwner(sharing);
		// Inspection is decided on the actor-projected read first; only then every member is read.
		expect(reads).toEqual([
			{ tenantId, actor: bob, resourceId: "d1", hierarchy: undefined },
			{ tenantId, actor: bob, resourceId: "d1", hierarchy: undefined, members: "all" },
			// The fence after the pending-invitation read.
			{ tenantId, actor: bob, resourceId: "d1", hierarchy: undefined },
		]);
		if (!described.ok) throw new Error(described.code);
		expect(described.access.inherited).toEqual([
			{ from: f1, depth: 1, subject: alice, role: "viewer" },
			{
				from: f1,
				depth: 1,
				subject: carol,
				role: "viewer",
				expiresAt: new Date("2030-01-01T00:00:00.000Z"),
			},
		]);
	});

	test("a definition that opts any type in routes every description through the adapter first", async () => {
		const order: string[] = [];
		const documents = createMemorySharingAdapter({ clock: { now: () => new Date(evaluatedAt) } });
		const folders = createMemorySharingAdapter({ clock: { now: () => new Date(evaluatedAt) } });
		registerHierarchyReadEntry(documents, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			read: async () => ({ kind: "flat" }),
		});
		registerHierarchyReadEntry(folders, {
			storageClaimable: () => true,
			claimStorage: () => {},
			storageToken: () => ({}),
			async read() {
				order.push("entry");
				throw new HierarchyUnavailableError("policy_incompatible");
			},
		});
		const policy2 = definePolicy({
			resources: {
				folder: { actions: ["read", "manage"] },
				document: { parent: "folder", actions: ["read", "manage"] },
			},
			roles: {
				folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
				folder_owner: {
					scope: "folder",
					rules: [{ effect: "allow", permission: "folder:manage" }],
				},
				document_viewer: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read" }],
				},
				document_owner: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:manage" }],
				},
			},
		});
		const { inheritance: _flat, ...folderConfiguration } = configuration("folder", folders);
		const sharing = createSharing({
			definition: defineSharing({
				policy: policy2,
				resources: {
					document: configuration("document", documents),
					folder: folderConfiguration,
				} as never,
			}),
			identity: {
				async resolvePrincipal(input: { readonly subject: ResourceRef }) {
					order.push("generic identity");
					return localPrincipal(input.subject);
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
		});
		const refused = await sharing
			.forTenant({ tenantId, actor: bob })
			.describeAccess({ resource: f1 } as never)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		// The folder type does not inherit here, yet the adapter decides first and refuses.
		expect(refused).toMatchObject({ reason: "policy_incompatible" });
		expect(order).toEqual(["entry"]);
	});

	test("a target type that does not inherit on this tenant lists nothing", async () => {
		const { sharing, serve } = describeFixture();
		const flatPoint = establishInheritedReadPoint({
			admission: { ...admission, inheritingTypes: ["folder"] },
			controlProfileId: profile,
			authorityEpoch: "epoch-1",
			readIdentity: identity,
			runtimeIdentity: identity,
			evaluatedAt,
			bootstrap: { descriptorDigest: digest, resourceType: "tenant_admin" },
		});
		const state = inheritedState([], { principal: bob, evidence: false });
		attachInheritedEvidence(state, {
			readPoint: flatPoint,
			snapshot: { chain, owner: bob, memberships: [{ scope: f1, subject: alice, role: "viewer" }] },
			runtime,
			metadata,
			principal: localPrincipal(bob),
			expiryDependencies: [],
		});
		serve(state);
		const described = await asOwner(sharing);
		if (!described.ok) throw new Error(described.code);
		expect(described.access.inherited).toEqual([]);
	});

	test("an unusable ancestor row fails the whole description closed", async () => {
		for (const membership of [
			{ scope: { type: "folder", id: "elsewhere" }, subject: alice, role: "viewer" },
			{ scope: f1, subject: alice, role: "viewer", expiresAt: new Date(Number.NaN) },
			{ scope: f1, subject: { type: "", id: "x" }, role: "viewer" },
		]) {
			const { sharing, serve } = describeFixture();
			serve(inheritedState([membership as never], { principal: bob, evidence: false }));
			const state = inheritedState([], { principal: bob, evidence: false });
			attachInheritedEvidence(state, {
				readPoint,
				snapshot: { chain, owner: bob, memberships: [membership as never] },
				runtime,
				metadata,
				principal: localPrincipal(bob),
				expiryDependencies: [],
			});
			serve(state);
			const outcome = await asOwner(sharing).then(
				(value) => value,
				(error: unknown) => error,
			);
			// The decision projection or the description refuses: never a described answer.
			expect((outcome as { ok?: unknown }).ok).not.toBe(true);
		}
	});
});

describe("first-party mutation entry routing (W3 sentinel)", () => {
	const grant = { kind: "grantRole", resource: d1, subject: bob, role: "viewer" } as const;

	test("enrolled returns the entry's result as is; closed is the uniform refusal; a typed throw escapes", async () => {
		const { adapter, sharing, genericCalls } = fixture();
		let answer: () => Promise<unknown> = async () => ({ kind: "flat" });
		const entered: unknown[] = [];
		registerHierarchyMutationEntry(adapter, {
			async mutate(input) {
				entered.push({
					tenantId: input.tenantId,
					actor: input.actor,
					resourceId: input.resourceId,
				});
				return answer() as never;
			},
		});
		const as = sharing.forTenant({ tenantId, actor: alice });
		const enrolledResult = Object.freeze({ ok: false as const, code: "FORBIDDEN" as const });
		answer = async () => ({ kind: "enrolled", result: enrolledResult });
		expect(await as.execute({ ...grant, idempotencyKey: "k1" })).toBe(enrolledResult);
		answer = async () => ({ kind: "closed" });
		expect(await as.execute({ ...grant, idempotencyKey: "k2" })).toMatchObject({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(
			await as.execute({
				kind: "acceptInvitation",
				resource: d1,
				token: "not-a-token",
				idempotencyKey: "k3",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_UNAVAILABLE" });
		answer = async () => {
			throw new HierarchyUnavailableError("enrolled");
		};
		await expect(as.execute({ ...grant, idempotencyKey: "k4" })).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "enrolled",
		});
		answer = async () => ({ kind: "mystery" });
		await expect(as.execute({ ...grant, idempotencyKey: "k5" })).rejects.toMatchObject({
			reason: "corrupt",
		});
		// The entry is entered with the RAW actor before any generic gate.
		expect(entered).toHaveLength(5);
		expect(entered[0]).toEqual({ tenantId, actor: alice, resourceId: "d1" });
		expect(genericCalls).toEqual([]);
	});

	test("flat keeps the generic route; a second registration is refused", async () => {
		const { adapter, sharing, genericCalls } = fixture();
		const entry = { mutate: async () => ({ kind: "flat" as const }) };
		registerHierarchyMutationEntry(adapter, entry);
		expect(() => registerHierarchyMutationEntry(adapter, entry)).toThrow("already registered");
		// Generic route: d1 was never initialized, so the ordinary closed refusal after identity.
		expect(
			await sharing
				.forTenant({ tenantId, actor: alice })
				.execute({ ...grant, idempotencyKey: "flat-1" }),
		).toMatchObject({ ok: false });
		expect(genericCalls.length).toBeGreaterThan(0);
	});
});
