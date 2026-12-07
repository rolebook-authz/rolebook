/**
 * R6 hierarchy structure commands at the engine (`runHierarchyCommand`) over a recording test
 * backend: the in-memory store session, a REAL compiled runtime (memory policy store with a
 * registered qualified issuer, built through the versioned transaction bridge) and transaction-local
 * identity/decision evidence. Covered: the canonical order (B/A/H X → C0-3 snapshot proof → R →
 * G/T → registry → E/I → bootstrap → evidence → P → decisions → effects → links → commit fences →
 * seal), each closed refusal, the move DS evidence, the delete replay and the confirmation check.
 * The SQL suites own the real transactional backends and races.
 */
import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource, type ResourceRef } from "@rolebook/core";
import { commandLocalProjectionIssuer } from "../src/hierarchy-command-issuer.js";
import {
	captureAuthorizationDecisionMetadata,
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	policyDigest,
	type SharingAccessSnapshot,
} from "../src/index.js";
import { inheritanceBindingOf } from "../src/internal/transaction-runtime.js";
import {
	actorAuthorityEvidence,
	applyHierarchyStructure,
	attachInheritedEvidence,
	bindHierarchyCommandConfiguration,
	enrollHierarchyTenant,
	establishInheritedReadPoint,
	getVersionedTransactionRuntime,
	type HierarchyCommandBackend,
	HierarchyCommandOutcome,
	hierarchyCommandConfigurationGeneration,
	hierarchyCommandConfirmationCheck,
	hierarchyDecisionMetadata,
	hierarchyReadRuntime,
	type HierarchyRef,
	type HierarchyStructureCommand,
	hierarchyTypeGraph,
	type LocalIdentityResolution,
	type QualifiedTenantPolicyIdentity,
	registerQualifiedPolicyIssuer,
	runHierarchyCommand,
} from "../src/internal/transaction-runtime.js";
import { key, memorySession } from "./hierarchy-memory-session.js";

const tenantId = "t1";
const EPOCH = "epoch-1";
const STORE_ID = '["test","rolebook"]';
const PROFILE = '["test","rolebook_control"]';
const DIGEST = `sha256:${"d".repeat(64)}`;
import { flatMoveParentDecision } from "../src/managed-write.js";
const NOW = "2026-11-13T12:00:00.000Z";
const alice = { type: "user", id: "alice" } as const;
const ref = (type: string, id: string): HierarchyRef => ({ type, id });
const structural = ["read", "manage", "create", "add", "remove", "delete", "move"];

const policy = definePolicy({
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "enroll", "activate", "release", "repair"],
		},
		workspace: { actions: structural },
		folder: { parent: "workspace", actions: structural },
		document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		blocked: { scope: "workspace", rules: [{ effect: "deny", permission: "workspace:remove" }] },
		tenant_operator: {
			scope: "tenant_admin",
			rules: [{ effect: "allow", permission: "tenant_admin:*" }],
		},
		space_admin: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:*" },
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
		workspace_viewer: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
		workspace_owner: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:manage" }],
		},
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:manage" }] },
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
const graph = hierarchyTypeGraph(policy.resources);
const TYPES = ["workspace", "folder", "document"] as const;
const commandsInput = {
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
		workspace: {
			delete: "workspace:delete",
			move: "workspace:move",
			createChild: "workspace:create",
			addChild: "workspace:add",
			removeChild: "workspace:remove",
		},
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
const sharingConfig = (type: string, adapter: unknown) => ({
	adapter,
	memberRoles: { viewer: `${type}_viewer` },
	ownershipRole: `${type}_owner`,
	actions: { read: `${type}:read` },
	management: {
		members: `${type}:manage`,
		invitations: `${type}:manage`,
		ownership: `${type}:manage`,
	},
});
const configuration = bindHierarchyCommandConfiguration(
	policy,
	Object.fromEntries(TYPES.map((type) => [type, sharingConfig(type, {})])) as never,
	commandsInput as never,
);
const configurationGeneration = hierarchyCommandConfigurationGeneration("config-1", configuration);
const families = TYPES.map((type) => ({
	sharingTablePrefix: type,
	resourceType: type,
	descriptorBinding: `${type}|binding`,
}));
const issuer = commandLocalProjectionIssuer({
	engine: "postgres",
	factType: "rolebook.postgres.local-projection.v1",
	source: "a".repeat(64),
	fences: {
		lockEligibleSubjects: async () => true,
		revalidateAuthorizationFacts: async () => true,
	},
	groupSubjectTypes: ["team"],
});
const spaceAdmin = {
	subject: alice,
	role: "space_admin",
	scope: { resource: ref("workspace", "w1"), appliesTo: "descendants" as const },
};
const localIdentity = (
	assignments: readonly unknown[] = [spaceAdmin],
	party: ResourceRef = alice,
): LocalIdentityResolution => ({
	principal: {
		eligible: true,
		subject: party,
		tenantScope: { type: "tenant", id: tenantId },
		assignments: assignments as never,
		authorizationFacts: [
			{
				type: issuer.factType,
				tenantId,
				subject: party,
				values: { source: issuer.source, revision: "1", fingerprint: "b".repeat(64) },
			},
		],
	},
	expiryDependencies: [],
	revisions: [{ domain: "identityProjection", scope: "projection", revision: "1" }],
});

async function fixture() {
	const store = createMemoryPolicyStore();
	registerQualifiedPolicyIssuer(store, STORE_ID);
	const digest = policyDigest(policy);
	const op = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: JSON.stringify(policy), createdAt: new Date(NOW), createdBy: op },
		audit: {
			id: "save-1",
			action: "policy.version_saved",
			digest,
			actor: op,
			occurredAt: new Date(NOW),
		},
	} as never);
	await store.activate({
		digest,
		expectedGeneration: "0",
		activatedAt: new Date(NOW),
		activatedBy: op,
		audit: {
			id: "activate-1",
			action: "policy.activated",
			digest,
			actor: op,
			occurredAt: new Date(NOW),
		},
	} as never);
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: Object.fromEntries(
				TYPES.map((type) => [
					type,
					sharingConfig(
						type,
						createMemorySharingAdapter({ fencePolicy: (input) => store.fence(input) }),
					),
				]),
			) as never,
		}),
		identity: {
			async resolvePrincipal() {
				throw new Error("the generic identity callback is never consulted");
			},
			async matchesInvitationRecipient() {
				return false;
			},
		},
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
		policyStore: store,
	});
	const bridge = getVersionedTransactionRuntime(sharing);
	const pointer = await store.readActivePointer();
	const identity: QualifiedTenantPolicyIdentity = {
		policyStoreId: STORE_ID,
		controlProfileId: PROFILE,
		activeGeneration: pointer.generation,
		activeDigest: pointer.digest ?? "none",
		catalogGeneration: "1",
		tenantRolesRevision: "0",
	};
	const memory = memorySession();
	await enrollHierarchyTenant(
		memory.session,
		graph,
		{
			tenantId,
			authorityEpoch: EPOCH,
			configurationGeneration,
			policyGeneration: identity.activeGeneration,
			tenantRolesRevision: "0",
			enrolledTypes: ["document", "folder", "workspace"],
			bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
		},
		{
			controlProfileId: PROFILE,
			provider: { status: "resolved", readTenantIdentity: async () => identity },
		},
	);
	const enrolled = memory.admissions.get(tenantId);
	if (!enrolled) throw new Error("enrolled");
	memory.admissions.set(tenantId, {
		...enrolled,
		state: "active",
		inheritingTypes: ["document", "folder"],
		bootstrapDescriptorDigest: DIGEST,
		receiptBootstrapDigest: DIGEST,
		receiptDigest: "sha256:receipt",
	});
	// Seed links: w1 → f1 → d1, w1 → f2.
	for (const [target, parent] of [
		[ref("workspace", "w1"), null],
		[ref("folder", "f1"), ref("workspace", "w1")],
		[ref("folder", "f2"), ref("workspace", "w1")],
		[ref("document", "d1"), ref("folder", "f1")],
	] as const)
		expect(
			await applyHierarchyStructure(
				memory.session,
				graph,
				tenantId,
				{ authorityEpoch: EPOCH, states: ["active"] },
				{ kind: "create", target, parent },
			),
		).toMatchObject({ status: "applied" });
	const calls: string[] = [];
	const state = {
		identity,
		snapshotIdentity: identity,
		resolve: async (party: ResourceRef = alice): Promise<LocalIdentityResolution | undefined> =>
			party.id === alice.id ? localIdentity() : localIdentity([], party),
		fence: true,
		commitFence: true,
		rows: new Set(["workspace:w1", "folder:f1", "folder:f2", "document:d1"]),
		fresh: true,
		expected: "ok" as "ok" | "not_found" | "conflict",
		bootstrapRow: true,
		families: families as readonly unknown[] | "malformed",
		decision: "evidence" as "evidence" | "missing" | "bare" | "foreign",
		actorRows: { memberships: [] as unknown[], ownedTypes: [] as string[] },
	};
	const chainOf = (target: HierarchyRef): HierarchyRef[] => {
		const out: HierarchyRef[] = [];
		let next: HierarchyRef | null = target;
		while (next) {
			const link = memory.links(tenantId).get(key(next));
			if (!link) break;
			out.push(next);
			next = link.parent;
		}
		return out;
	};
	const backend: HierarchyCommandBackend = {
		session: memory.session,
		controlProfileId: PROFILE,
		issuer,
		bootstrap: { descriptorDigest: DIGEST, resourceType: "tenant_admin" },
		async lockResource(_t, target) {
			calls.push(`R:${target.type}:${target.id}`);
			return state.rows.has(`${target.type}:${target.id}`);
		},
		async lockExpected(_t, target) {
			calls.push(`Rv:${target.type}:${target.id}`);
			return state.expected;
		},
		async probeFresh(_t, target) {
			calls.push(`Rf:${target.type}:${target.id}`);
			return state.fresh;
		},
		async readBootstrapRow(_t, authority) {
			calls.push("R:bootstrap");
			return state.bootstrapRow
				? {
						resource: trustedResource({ type: authority.type, id: authority.id }, [], {}),
						version: "v1",
						incarnation: authority.incarnation,
					}
				: undefined;
		},
		async readPolicyIdentity() {
			calls.push("G");
			return calls.includes("effects")
				? state.commitFence
					? state.identity
					: { ...state.identity, activeGeneration: "9" }
				: state.identity;
		},
		async readPolicyIdentitySnapshot() {
			calls.push("Gsnap");
			return state.snapshotIdentity;
		},
		async buildRuntime(t, evaluatedAt) {
			const pointer = await store.readActivePointer();
			return bridge.buildFromStoredState({
				tenantId: t,
				pointer,
				version: await store.readVersion({ digest: pointer.digest ?? "" }),
				tenantRoles: await store.readTenantRoles({ tenantId: t }),
				evaluatedAt,
			});
		},
		async listRegisteredFamilies() {
			calls.push("registry");
			return state.families as never;
		},
		async readInstant() {
			return NOW;
		},
		async resolveIdentity(_tenant, actor) {
			calls.push("I");
			return state.resolve(actor);
		},
		async fenceIdentities() {
			calls.push("E");
			return calls.includes("effects") ? state.commitFence && state.fence : state.fence;
		},
		async readDecisionState(t, at, actor, _hierarchy, evaluatedAt) {
			calls.push(`D:${at.type}:${at.id}`);
			if (state.decision === "missing") return undefined;
			const chain = chainOf(at);
			const snapshot: SharingAccessSnapshot = {
				tenantId: t,
				resourceId: at.id,
				resource: trustedResource(at, chain.slice(1), {}),
				resourceVersion: "v1",
				sharingRevision: "1",
				ownership: {
					subject: { type: "user", id: "owner" },
					createdAt: new Date(NOW),
					createdBy: actor,
				},
				memberships: [],
			};
			if (state.decision === "bare") return snapshot;
			const local = await state.resolve(actor);
			if (!local) return snapshot;
			const admission = memory.admissions.get(t);
			if (!admission) throw new Error("admission");
			const readPoint = establishInheritedReadPoint({
				admission,
				controlProfileId: PROFILE,
				authorityEpoch: EPOCH,
				readIdentity: state.identity,
				runtimeIdentity: state.identity,
				evaluatedAt,
				bootstrap: { descriptorDigest: DIGEST, resourceType: "tenant_admin" },
			});
			const links = chain.map((link) => ({
				ref: link,
				linkRevision: memory.links(t).get(key(link))?.linkRevision ?? "0",
			}));
			const revisions =
				state.decision === "foreign"
					? [{ domain: "identityProjection", scope: "other", revision: "9" }]
					: local.revisions;
			return attachInheritedEvidence(snapshot, {
				readPoint,
				snapshot: { chain: links, owner: undefined, memberships: [] },
				runtime: hierarchyReadRuntime(
					(await backend.buildRuntime(t, evaluatedAt)).runtime.access,
				) as never,
				metadata: hierarchyDecisionMetadata({
					base: captureAuthorizationDecisionMetadata({
						schemaVersion: 1,
						scopeId: "s",
						authorityEpoch: EPOCH,
						policyVersion: "1",
						revisions: [
							{ domain: "policy", scope: STORE_ID, revision: "1" },
							...(revisions as never[]),
						],
						evaluatedAt,
						consistency: {
							mode: "consistentLocalSnapshot",
							snapshotId: "s1",
							snapshotObservedAt: evaluatedAt,
						},
					}),
					readPoint,
					chain: links,
					validUntil: null,
					bootstrap: {
						type: "tenant_admin",
						id: "admin",
						incarnation: "1",
						version: "v1",
						descriptorDigest: DIGEST,
					},
					principalGenerations: [],
				}),
				principal: local.principal,
				expiryDependencies: local.expiryDependencies,
			});
		},
		async readActorRows(input) {
			calls.push(`actorRows:${input.limit}`);
			return { ...state.actorRows, complete: true } as never;
		},
		async lockPrincipalGenerations() {
			calls.push("P");
		},
		async seal(expiries) {
			calls.push(`seal:${expiries.length}`);
		},
	};
	const effects: unknown[] = [];
	const run = (command: HierarchyStructureCommand, extra: Record<string, unknown> = {}) =>
		runHierarchyCommand(backend, {
			tenantId,
			actor: alice,
			command,
			configuration,
			authorityEpoch: EPOCH,
			configurationGeneration,
			families,
			effects: async (context: unknown) => {
				calls.push("effects");
				effects.push(context);
			},
			...extra,
		} as never);
	return { memory, backend, state, calls, effects, run, identity };
}

const outcome = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => new Error("expected an outcome"),
		(reason: unknown) => reason,
	);
	return error instanceof HierarchyCommandOutcome ? error.result : error;
};

describe("runHierarchyCommand (engine order and closed outcomes)", () => {
	test("create applies in the canonical order: proof before R, R before G, P after evidence, effects before links, fences then seal", async () => {
		const fx = await fixture();
		const result = await fx.run({
			kind: "create",
			target: ref("document", "d9"),
			parent: ref("folder", "f1"),
		});
		expect(result).toMatchObject({ status: "applied" });
		expect(fx.memory.links(tenantId).get(key(ref("document", "d9")))).toMatchObject({
			parent: ref("folder", "f1"),
		});
		expect(fx.effects).toEqual([
			{
				principal: expect.objectContaining({ subject: alice }),
				evaluatedAt: NOW,
				identity: expect.objectContaining({
					principal: expect.objectContaining({ subject: alice }),
				}),
			},
		]);
		const at = (name: string) => fx.calls.indexOf(name);
		expect(at("Gsnap")).toBeLessThan(at("R:bootstrap"));
		expect(at("R:bootstrap")).toBeLessThan(at("G"));
		expect(at("G")).toBeLessThan(at("registry"));
		expect(at("registry")).toBeLessThan(at("I"));
		expect(at("I")).toBeLessThan(at("E"));
		expect(at("P")).toBeLessThan(at("effects"));
		expect(fx.calls.at(-1)).toBe("seal:0");
		expect(fx.calls.slice(at("effects"))).toEqual(["effects", "G", "E", "seal:0"]);
	});

	test("afterGate runs after the current-policy proof and before R; a throw ends the command with no R or effect", async () => {
		const fx = await fixture();
		const command = {
			kind: "create",
			target: ref("document", "d9"),
			parent: ref("folder", "f1"),
		} as const;
		expect(
			await fx.run(command, {
				afterGate: async () => {
					fx.calls.push("afterGate");
				},
			}),
		).toMatchObject({ status: "applied" });
		const at = (name: string) => fx.calls.indexOf(name);
		expect(at("Gsnap")).toBeLessThan(at("afterGate"));
		expect(at("afterGate")).toBeLessThan(at("R:bootstrap"));
		const stopped = await fixture();
		const stop = new Error("stored outcome");
		stopped.memory.log.length = 0;
		await expect(
			stopped.run(command, {
				afterGate: async () => {
					throw stop;
				},
			}),
		).rejects.toBe(stop);
		expect(stopped.calls.some((name) => name.startsWith("R:"))).toBe(false);
		expect(stopped.memory.log).not.toContain(`H:${tenantId}`);
		expect(stopped.effects).toEqual([]);
	});

	test("an unbound configuration or a foreign configuration generation is policy_incompatible before any I/O", async () => {
		const fx = await fixture();
		const command = {
			kind: "create",
			target: ref("document", "d9"),
			parent: ref("folder", "f1"),
		} as const;
		await expect(fx.run(command, { configuration: { ...configuration } })).rejects.toMatchObject({
			reason: "policy_incompatible",
		});
		await expect(
			fx.run(command, { configurationGeneration: "config-1#cmd-other" }),
		).rejects.toMatchObject({ reason: "policy_incompatible" });
		expect(fx.calls).toEqual([]);
	});

	test("a stale snapshot identity refuses before R, the H advance and any walk (C0-3)", async () => {
		const fx = await fixture();
		fx.memory.log.length = 0;
		fx.state.snapshotIdentity = { ...fx.identity, activeGeneration: "2" };
		await expect(
			fx.run({ kind: "create", target: ref("document", "d9"), parent: ref("folder", "f1") }),
		).rejects.toMatchObject({
			code: "HIERARCHY_UNAVAILABLE",
			reason: "policy_incompatible",
		});
		expect(fx.calls).toEqual(["Gsnap"]);
		expect(fx.memory.log).toEqual(["B:shared:t1", "A:update:t1"]);
	});

	test("decide runs after every authorization check and before a structural refusal; a throw replaces the refusal", async () => {
		const create = {
			kind: "create",
			target: ref("document", "d9"),
			parent: ref("folder", "f1"),
		} as const;
		let fx = await fixture();
		fx.state.fresh = false;
		const seen: unknown[] = [];
		expect(
			await outcome(
				fx.run(create, {
					decide: async (context: unknown) => {
						fx.calls.push("decide");
						seen.push(context);
					},
				}),
			),
		).toEqual({ status: "refused", refusal: "hierarchy_exists" });
		expect(seen).toEqual([
			{
				principal: expect.objectContaining({ subject: alice }),
				evaluatedAt: NOW,
				identity: expect.objectContaining({
					principal: expect.objectContaining({ subject: alice }),
				}),
			},
		]);
		expect(fx.calls.indexOf("P")).toBeLessThan(fx.calls.indexOf("decide"));
		fx = await fixture();
		fx.state.fresh = false;
		const denied = new Error("protected target denied");
		await expect(
			fx.run(create, {
				decide: async () => {
					throw denied;
				},
			}),
		).rejects.toBe(denied);
		expect(fx.effects).toEqual([]);
	});

	test("structural, missing, ineligible, registry and identity outcomes are closed", async () => {
		const create = {
			kind: "create",
			target: ref("document", "d9"),
			parent: ref("folder", "f1"),
		} as const;
		let fx = await fixture();
		fx.state.fresh = false;
		expect(await outcome(fx.run(create))).toEqual({
			status: "refused",
			refusal: "hierarchy_exists",
		});
		fx = await fixture();
		fx.state.rows.delete("folder:f1");
		expect(await outcome(fx.run(create))).toEqual({ status: "denied" });
		fx = await fixture();
		fx.state.resolve = async () => undefined;
		expect(await outcome(fx.run(create))).toEqual({ status: "denied" });
		fx = await fixture();
		fx.state.families = families.slice(1);
		expect(await outcome(fx.run(create))).toMatchObject({
			code: "DELEGATION_UNAVAILABLE",
			reason: "evidence_incomplete",
		});
		fx = await fixture();
		fx.state.families = "malformed";
		expect(await outcome(fx.run(create))).toMatchObject({ code: "DELEGATION_UNAVAILABLE" });
		fx = await fixture();
		fx.state.fence = false;
		expect(await outcome(fx.run(create))).toMatchObject({ reason: "identity_unavailable" });
		fx = await fixture();
		fx.state.bootstrapRow = false;
		expect(await outcome(fx.run(create))).toMatchObject({ reason: "corrupt" });
		fx = await fixture();
		fx.state.decision = "missing";
		expect(await outcome(fx.run(create))).toEqual({ status: "denied" });
		fx = await fixture();
		fx.state.decision = "bare";
		expect(await outcome(fx.run(create))).toMatchObject({ reason: "identity_unavailable" });
		fx = await fixture();
		fx.state.decision = "foreign";
		expect(await outcome(fx.run(create))).toMatchObject({ reason: "identity_unavailable" });
		fx = await fixture();
		fx.state.resolve = async () => localIdentity([]);
		expect(await outcome(fx.run(create))).toEqual({ status: "denied" });
		// The bootstrap authority type is not a hierarchy type: the static edge check refuses it.
		fx = await fixture();
		expect(
			await outcome(fx.run({ kind: "create", target: ref("tenant_admin", "admin"), parent: null })),
		).toEqual({
			status: "refused",
			refusal: "hierarchy_edge_refused",
		});
	});

	test("commit fences: a moved policy identity or a failed identity fence after effects refuses before the seal", async () => {
		let fx = await fixture();
		fx.state.commitFence = false;
		fx.state.fence = true;
		const create = {
			kind: "create",
			target: ref("document", "d9"),
			parent: ref("folder", "f1"),
		} as const;
		await expect(fx.run(create)).rejects.toMatchObject({ reason: "policy_incompatible" });
		expect(fx.calls.some((call) => call.startsWith("seal"))).toBe(false);
		fx = await fixture();
		const backend = fx.backend;
		let afterEffects = false;
		backend.fenceIdentities = async () => {
			fx.calls.push("E");
			return !afterEffects;
		};
		const run = runHierarchyCommand(backend, {
			tenantId,
			actor: alice,
			command: create,
			configuration,
			authorityEpoch: EPOCH,
			configurationGeneration,
			families,
			effects: async () => {
				afterEffects = true;
			},
		});
		await expect(run).rejects.toMatchObject({ reason: "identity_unavailable" });
	});

	test("flat move descriptor checks require the subject allow and honor the delegate veto", async () => {
		const fx = await fixture(),
			access = (await fx.backend.buildRuntime(tenantId, NOW)).runtime.access;
		const resource = trustedResource(ref("workspace", "w1"), [], {});
		const holder = localIdentity().principal,
			agent = ref("user", "agent");
		const delegate = localIdentity([], agent).principal;
		const denied = localIdentity(
			[{ ...spaceAdmin, subject: agent, role: "blocked" }],
			agent,
		).principal;
		expect(flatMoveParentDecision(access, tenantId, holder, resource, "workspace:remove")).toBe(
			"ALLOWED",
		);
		expect(
			flatMoveParentDecision(access, tenantId, holder, resource, "workspace:remove", {
				delegates: [delegate],
			}),
		).toBe("ALLOWED");
		expect(
			flatMoveParentDecision(access, tenantId, holder, resource, "workspace:remove", {
				delegates: [denied],
			}),
		).toBe("REFUSED");
		expect(
			flatMoveParentDecision(access, tenantId, delegate, resource, "workspace:remove", {
				delegates: [holder],
			}),
		).toBe("REFUSED");
	});
	test("delegated move fences the represented subject and delegate before locking the grant and seals its expiry", async () => {
		const fx = await fixture();
		const fenced: string[][] = [];
		const fence = fx.backend.fenceIdentities;
		fx.backend.fenceIdentities = (tenantId, principals, candidates) => {
			fenced.push(principals.map((party) => party.subject.id));
			return fence(tenantId, principals, candidates);
		};
		const result = await fx.run(
			{ kind: "move", target: ref("document", "d1"), parent: ref("folder", "f2") },
			{
				expected: { resourceVersion: "v1", sharingRevision: "1" },
				beginDelegation: async () => {
					fx.calls.push("beginDelegation");
					return {
						targetAction: "read",
						delegates: [ref("user", "agent")],
						async lockChain() {
							fx.calls.push("grant");
							return { chainExpiresAt: Date.parse(NOW) + 60000 };
						},
					};
				},
			},
		);
		expect(fx.calls.indexOf("beginDelegation")).toBeGreaterThan(fx.calls.indexOf("Gsnap"));
		expect(fx.calls.indexOf("beginDelegation")).toBeLessThan(fx.calls.indexOf("R:bootstrap"));
		expect(fenced).toEqual([
			["alice", "agent"],
			["alice", "agent"],
		]);
		expect(result.status).toBe("applied");
		expect(fx.calls.filter((c) => c.startsWith("actorRows:")).length).toBe(2);
		expect(fx.calls.indexOf("grant")).toBeGreaterThan(fx.calls.indexOf("P"));
		expect(fx.calls.at(-1)).toBe("seal:1");
	});
	test("move: the actor's own rows are the DS evidence (cap, unknown label, expiry precision), then the move proof", async () => {
		const move = {
			kind: "move",
			target: ref("document", "d1"),
			parent: ref("folder", "f2"),
		} as const;
		const expected = { expected: { resourceVersion: "v1", sharingRevision: "1" } };
		let fx = await fixture();
		expect(await fx.run(move, expected)).toMatchObject({ status: "applied" });
		expect(fx.calls.some((call) => call.startsWith("actorRows:"))).toBe(true);
		expect(fx.calls).toContain("Rv:document:d1");
		fx = await fixture();
		fx.state.actorRows = {
			memberships: [{ type: "folder", scope: ref("folder", "f1"), subject: alice, role: "ghost" }],
			ownedTypes: [],
		};
		expect(await outcome(fx.run(move, expected))).toMatchObject({
			code: "DELEGATION_UNAVAILABLE",
			reason: "unknown_role",
		});
		fx = await fixture();
		fx.state.actorRows = {
			memberships: [
				{
					type: "folder",
					scope: ref("folder", "f1"),
					subject: alice,
					role: "viewer",
					expiresAt: "2026-11-13T12:00:00.000Z",
				},
			],
			ownedTypes: [],
		};
		expect(await outcome(fx.run(move, expected))).toMatchObject({ reason: "evidence_incomplete" });
		fx = await fixture();
		fx.state.actorRows = {
			memberships: [
				{
					type: "folder",
					scope: ref("folder", "f1"),
					subject: alice,
					role: "viewer",
					expiresAt: "2026-11-13T13:00:00.000001Z",
				},
			],
			ownedTypes: [],
		};
		expect(await fx.run(move, expected)).toMatchObject({ status: "applied" });
		// The exact 6-digit relied expiry reaches the seal.
		expect(fx.calls.at(-1)).toBe("seal:1");
		fx = await fixture();
		fx.state.expected = "conflict";
		expect(await outcome(fx.run(move, expected))).toEqual({ status: "conflict" });
		fx = await fixture();
		fx.state.expected = "not_found";
		expect(await outcome(fx.run(move, expected))).toEqual({ status: "denied" });
		// Without an above-both-positions allow the conservative move proof forbids.
		fx = await fixture();
		fx.state.resolve = async () =>
			localIdentity([
				{
					subject: alice,
					role: "space_admin",
					scope: { resource: ref("folder", "f1"), appliesTo: "self" },
				},
			]);
		expect(await outcome(fx.run(move, expected))).toEqual({ status: "denied" });
	});

	test("root create is a bootstrap decision on the admitted authority row", async () => {
		const root = { kind: "create", target: ref("workspace", "w9"), parent: null } as const;
		const operator = {
			subject: alice,
			role: "tenant_operator",
			scope: { resource: ref("tenant_admin", "admin"), appliesTo: "self" as const },
		};
		let fx = await fixture();
		fx.state.resolve = async () => localIdentity([operator]);
		expect(await fx.run(root)).toMatchObject({ status: "applied" });
		expect(fx.memory.links(tenantId).get(key(ref("workspace", "w9")))).toMatchObject({
			parent: null,
		});
		// space_admin below the bootstrap authority is not root authority.
		fx = await fixture();
		expect(await outcome(fx.run(root))).toEqual({ status: "denied" });
	});

	test("a move proof consults the ownership role of every type the actor owns", async () => {
		const fx = await fixture();
		fx.state.actorRows = { memberships: [], ownedTypes: ["document"] };
		expect(
			await fx.run(
				{ kind: "move", target: ref("document", "d1"), parent: ref("folder", "f2") },
				{ expected: { resourceVersion: "v1", sharingRevision: "1" } },
			),
		).toMatchObject({ status: "applied" });
	});

	test("delete: the actor-bound replay decides a missing target; a non-new replay is a conflict", async () => {
		const del = { kind: "delete", target: ref("document", "d1") } as const;
		const base = { expected: { resourceVersion: "v1", sharingRevision: "1" } };
		let fx = await fixture();
		fx.state.expected = "not_found";
		expect(await outcome(fx.run(del, { ...base, replay: async () => "already_applied" }))).toEqual({
			status: "already_applied",
		});
		fx = await fixture();
		fx.state.expected = "not_found";
		expect(await outcome(fx.run(del, { ...base, replay: async () => "new" }))).toEqual({
			status: "denied",
		});
		fx = await fixture();
		expect(await outcome(fx.run(del, { ...base, replay: async () => "conflict" }))).toEqual({
			status: "conflict",
		});
		fx = await fixture();
		expect(await fx.run(del, { ...base, replay: async () => "new" })).toMatchObject({
			status: "applied",
		});
		expect(fx.memory.links(tenantId).has(key(ref("document", "d1")))).toBe(false);
	});

	test("the separate confirmation check repeats the current-policy proof", async () => {
		const fx = await fixture();
		const admission = fx.memory.admissions.get(tenantId);
		if (!admission) throw new Error("admission");
		const check = hierarchyCommandConfirmationCheck(fx.backend, {
			tenantId,
			configuration,
			authorityEpoch: EPOCH,
			configurationGeneration,
		});
		await expect(check(admission)).resolves.toBeUndefined();
		fx.state.snapshotIdentity = { ...fx.identity, catalogGeneration: "2" };
		await expect(check(admission)).rejects.toMatchObject({ reason: "policy_incompatible" });
		await expect(
			hierarchyCommandConfirmationCheck(fx.backend, {
				tenantId,
				configuration: { ...configuration },
				authorityEpoch: EPOCH,
				configurationGeneration,
			})(admission),
		).rejects.toMatchObject({ reason: "policy_incompatible" });
	});
});

describe("actorAuthorityEvidence and the bound configuration", () => {
	const hierarchy = {
		inheritance: inheritanceBindingOf({}),
		runtime: {
			policyIssuer: STORE_ID,
			activeGeneration: "1",
			activeDigest: "none",
			tenantRolesRevision: "0",
		},
		graph,
		configurations: (type: string) =>
			type === "folder"
				? { memberRoles: { viewer: "folder_viewer" }, ownershipRole: "folder_owner" }
				: undefined,
	};
	const principal = localIdentity().principal;
	test("more rows than the budget is assignment_cap; a live row maps to its policy role", () => {
		const row = {
			type: "folder",
			scope: ref("folder", "f1"),
			subject: alice as ResourceRef,
			role: "viewer",
		};
		expect(() =>
			actorAuthorityEvidence({
				principal,
				hierarchy,
				rows: { memberships: [row, row], ownedTypes: [] },
				budget: 1,
				evaluatedAt: NOW,
			}),
		).toThrow(expect.objectContaining({ reason: "assignment_cap" }));
		const captured = actorAuthorityEvidence({
			principal,
			hierarchy,
			rows: { memberships: [row], ownedTypes: ["folder"] },
			budget: 1,
			evaluatedAt: NOW,
		});
		expect(captured.evidence).toMatchObject({
			principals: [alice],
			memberships: [{ scope: ref("folder", "f1"), subject: alice, policyRole: "folder_viewer" }],
			ownedTypes: ["folder"],
			complete: true,
		});
		expect(captured.expiries).toEqual([]);
	});

	test("binding validates members and the bootstrap type; generation labels are bounded", () => {
		const resources = Object.fromEntries(TYPES.map((type) => [type, sharingConfig(type, {})]));
		expect(() =>
			bindHierarchyCommandConfiguration(
				policy,
				{ ...resources, tenant_admin: sharingConfig("tenant_admin", {}) } as never,
				commandsInput as never,
			),
		).toThrow("bootstrap type");
		for (const members of [undefined, "folder:*", "folder", "folder:unknown", "ghost:read"])
			expect(() =>
				bindHierarchyCommandConfiguration(
					policy,
					{ ...resources, folder: { ...resources.folder, management: { members } } } as never,
					commandsInput as never,
				),
			).toThrow("management.members");
		expect(configuration.digest).toMatch(/[0-9a-f]{64}/);
		expect(Object.isFrozen(configuration)).toBe(true);
		for (const label of ["", "bad label", "x".repeat(49)])
			expect(() => hierarchyCommandConfigurationGeneration(label, configuration)).toThrow(
				"Invalid hierarchy configuration label",
			);
	});
});
