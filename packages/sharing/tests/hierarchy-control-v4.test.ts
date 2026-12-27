/**
 * C1 authenticated hierarchy control v4 at the engine (`hierarchy-control.ts`,
 * `hierarchy-verifier.ts`) over the in-memory control session and a recording authority built on a
 * REAL compiled runtime (memory policy store with a registered qualified issuer). Covered: the exact
 * lifecycle order with P absent, the Core decision before replay/precondition/effect/J, every J
 * conflict field, enrollment/activation/readmit/inventory/release/repair/rotation/confirmation
 * outcomes, and the bounded verifier (≤ 18 reads/row, pass 17, cursor, H-CAS, restart). The SQL
 * suites own real transactions, locks and races.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalValueJson, definePolicy, trustedResource } from "@rolebook/core";
import { authoritySemantics } from "../src/hierarchy-authority-semantics.js";
import { commandLocalProjectionIssuer } from "../src/hierarchy-command-issuer.js";
import {
	controlActorDigest,
	controlInheritingTypes,
	controlRequestDigest,
	CONTROL_INVENTORY_MAX_BATCH,
	establishControlPoint,
} from "../src/hierarchy-control.js";
import { currentCleanVerifier, runVerifierBatch } from "../src/hierarchy-verifier.js";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	policyDigest,
} from "../src/index.js";
import * as sharingRoot from "../src/index.js";
import * as bridgeModule from "../src/internal/transaction-runtime.js";
import {
	bindHierarchyCommandConfiguration,
	controlActivate,
	controlConfirmCorruption,
	controlConfirmReadCorruption,
	firstChainPredicate,
	controlEnroll,
	controlHeightRepair,
	controlInventoryBatch,
	controlRelease,
	controlRotateAuthorityEpoch,
	getVersionedTransactionRuntime,
	type HierarchyAdmissionRow,
	type HierarchyControlAuthority,
	type HierarchyControlCapture,
	HierarchyControlOutcome,
	hierarchyCommandConfigurationGeneration,
	type HierarchyRef,
	hierarchyTypeGraph,
	HierarchyUnavailableError,
	type LocalIdentityResolution,
	type QualifiedTenantPolicyIdentity,
	registerQualifiedPolicyIssuer,
	VERIFIER_MAX_READS_PER_ROW,
	VERIFIER_PASSES,
} from "../src/internal/transaction-runtime.js";
import { memoryControlSession } from "./hierarchy-control-memory-session.js";

const TENANT = "t1";
const EPOCH = "epoch-1";
const STORE_ID = '["test","rolebook"]';
const PROFILE = '["test","rolebook_control"]';
const DIGEST = `sha256:${"d".repeat(64)}`;
const NOW = "2026-11-14T12:00:00.000Z";
const alice = { type: "user", id: "alice" } as const;
const ref = (type: string, id: string): HierarchyRef => ({ type, id });
const structural = ["read", "manage", "create", "add", "remove", "delete", "move"];

const resources = {
	tenant_admin: {
		actions: ["root_create", "root_place", "adopt", "enroll", "activate", "release", "repair"],
	},
	workspace: { actions: structural },
	folder: { parent: "workspace", actions: structural },
	document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
} as const;
const roles = {
	tenant_operator: {
		scope: "tenant_admin",
		rules: [{ effect: "allow", permission: "tenant_admin:*" }],
	},
	tenant_no_activate: {
		scope: "tenant_admin",
		rules: [{ effect: "deny", permission: "tenant_admin:activate" }],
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
	// Reaches documents below a folder: a blocking row on a would-be inheriting scope.
	folder_reader: {
		scope: "folder",
		rules: [
			{ effect: "allow", permission: "folder:read" },
			{ effect: "allow", permission: "document:read" },
		],
	},
	document_viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
	document_owner: {
		scope: "document",
		rules: [{ effect: "allow", permission: "document:manage" }],
	},
} as const;
const policy = definePolicy({ resources, roles } as never);
const policy2 = definePolicy({
	resources,
	roles: {
		...roles,
		folder_auditor: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
} as never);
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
	memberRoles:
		type === "folder"
			? { viewer: "folder_viewer", reader: "folder_reader" }
			: { viewer: `${type}_viewer` },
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
const operator = {
	subject: alice,
	role: "tenant_operator",
	scope: { resource: ref("tenant_admin", "admin"), appliesTo: "self" as const },
};
const localIdentity = (assignments: readonly unknown[] = [operator]): LocalIdentityResolution => ({
	principal: {
		eligible: true,
		subject: alice,
		tenantScope: { type: "tenant", id: TENANT },
		assignments: assignments as never,
		authorizationFacts: [
			{
				type: issuer.factType,
				tenantId: TENANT,
				subject: alice,
				values: { source: issuer.source, revision: "1", fingerprint: "b".repeat(64) },
			},
		],
	},
	expiryDependencies: [],
	revisions: [{ domain: "identityProjection", scope: "projection", revision: "1" }],
});

/** One authenticated direct team, attested by the same issuer fact class as the subject. */
function teamMemberIdentity(): LocalIdentityResolution {
	const local = localIdentity();
	const group = { type: "team", id: "design" };
	const subjectFact = local.principal.authorizationFacts?.[0];
	if (!subjectFact) throw new Error("issuer fact missing");
	return {
		...local,
		principal: {
			...local.principal,
			groups: [group],
			authorizationFacts: [subjectFact, { ...subjectFact, group }],
		},
	};
}

async function publish(
	store: ReturnType<typeof createMemoryPolicyStore>,
	version: ReturnType<typeof definePolicy>,
	id: string,
) {
	const digest = policyDigest(version);
	const op = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: JSON.stringify(version), createdAt: new Date(NOW), createdBy: op },
		audit: {
			id: `save-${id}`,
			action: "policy.version_saved",
			digest,
			actor: op,
			occurredAt: new Date(NOW),
		},
	} as never);
	const pointer = await store.readActivePointer();
	await store.activate({
		digest,
		expectedGeneration: pointer.generation,
		activatedAt: new Date(NOW),
		activatedBy: op,
		audit: {
			id: `activate-${id}`,
			action: "policy.activated",
			digest,
			actor: op,
			occurredAt: new Date(NOW),
		},
	} as never);
}

async function fixture() {
	const store = createMemoryPolicyStore();
	registerQualifiedPolicyIssuer(store, STORE_ID);
	await publish(store, policy, "1");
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
	const memory = memoryControlSession(PROFILE);
	memory.state.families = families;
	const state = {
		resolve: async (): Promise<LocalIdentityResolution | undefined> => localIdentity(),
		fence: true,
		commitFence: true,
		bootstrap: { id: "admin", incarnation: "1", version: "v1" } as
			| { id: string; incarnation: string; version: string }
			| undefined,
		identityOverride: undefined as Partial<QualifiedTenantPolicyIdentity> | undefined,
		registry: families as readonly unknown[] | "malformed",
		/** RC1 physical re-proof: physical application rows (`type:id`); `undefined` ⇒ every row exists. */
		physical: undefined as Set<string> | undefined,
		expiries: [] as string[],
	};
	const identity = async (): Promise<QualifiedTenantPolicyIdentity> => {
		const pointer = await store.readActivePointer();
		return {
			policyStoreId: STORE_ID,
			controlProfileId: PROFILE,
			activeGeneration: pointer.generation,
			activeDigest: pointer.digest ?? "none",
			catalogGeneration: "1",
			tenantRolesRevision: "0",
			...state.identityOverride,
		};
	};
	const row = (authorityId: string) =>
		state.bootstrap && state.bootstrap.id === authorityId
			? {
					resource: trustedResource({ type: "tenant_admin", id: authorityId }, [], {}),
					version: state.bootstrap.version,
					incarnation: state.bootstrap.incarnation,
				}
			: undefined;
	const trace = memory.trace;
	const authority: HierarchyControlAuthority = {
		session: memory.session,
		controlProfileId: PROFILE,
		issuer,
		bootstrap: { descriptorDigest: DIGEST, resourceType: "tenant_admin" },
		async readBootstrapRow(_tenant, at) {
			trace.push("R S");
			const found = row(at.id);
			return found && found.incarnation === at.incarnation
				? found
				: found
					? { ...found }
					: undefined;
		},
		...memory.placement,
		async resourceExists(_tenant, at) {
			trace.push("physical");
			return state.physical === undefined || state.physical.has(`${at.type}:${at.id}`);
		},
		async readTenantBootstrap() {
			trace.push("R S");
			return state.bootstrap ? row(state.bootstrap.id) : undefined;
		},
		async bindTenantCodec() {
			trace.push("codec");
		},
		async readPolicyIdentity() {
			trace.push("G/T S");
			return identity();
		},
		async buildRuntime(tenantId, evaluatedAt) {
			const pointer = await store.readActivePointer();
			return bridge.buildFromStoredState({
				tenantId,
				pointer,
				version: await store.readVersion({ digest: pointer.digest ?? "" }),
				tenantRoles: await store.readTenantRoles({ tenantId }),
				evaluatedAt,
			});
		},
		async listRegisteredFamilies() {
			trace.push("families");
			return state.registry as never;
		},
		async readInstant() {
			trace.push("clock");
			return NOW;
		},
		async resolveIdentity() {
			trace.push("I");
			return state.resolve();
		},
		async fenceIdentities() {
			trace.push("E/I S");
			return trace.includes("J?") || trace.some((entry) => entry.startsWith("effect:"))
				? state.commitFence
				: state.fence;
		},
		async seal(expiries) {
			trace.push(`seal:${expiries.length}`);
		},
	};
	const capture: HierarchyControlCapture = {
		configuration,
		authorityEpoch: EPOCH,
		configurationGeneration,
		families,
		policyStoreId: STORE_ID,
	};
	const request = (idempotencyKey = "k1", actor = alice) => ({
		tenantId: TENANT,
		actor,
		idempotencyKey,
	});
	/** Run like an adapter: a rolled-back outcome is returned (and the trace kept). */
	const run = async <T>(work: () => Promise<T>) => {
		try {
			return await work();
		} catch (error) {
			if (error instanceof HierarchyControlOutcome) return error.result;
			throw error;
		}
	};
	const admission = () => memory.admissions.get(TENANT) as HierarchyAdmissionRow;
	const enroll = async () => {
		const result = await run(() => controlEnroll(authority, capture, request("enroll")));
		expect(result).toMatchObject({ status: "enrolled" });
		return result;
	};
	const activate = async () => {
		await enroll();
		expect(await run(() => controlInventoryBatch(authority, capture, TENANT))).toEqual({
			status: "complete",
		});
		const result = await run(() => controlActivate(authority, capture, request("activate")));
		expect(result).toMatchObject({ status: "activated" });
		return result;
	};
	const quarantine = async () => {
		await activate();
		memory.putLink(TENANT, ref("workspace", "w1"), null, 0);
		memory.putLink(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
		expect(
			await run(() =>
				controlConfirmCorruption(authority, capture, TENANT, {
					kind: "heights",
					start: ref("folder", "f1"),
				}),
			),
		).toMatchObject({ status: "quarantined" });
	};
	return {
		store,
		memory,
		state,
		authority,
		capture,
		request,
		run,
		admission,
		enroll,
		activate,
		quarantine,
		trace,
	};
}

const refusal = async (promise: Promise<unknown>, reason: string) => {
	const error = await promise.then(
		(value) => ({ resolved: value }),
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(HierarchyUnavailableError);
	expect(error).toMatchObject({ reason });
};

describe("C1 control: lifecycle order, Core decision and receipts", () => {
	test("enroll takes B X → A X → codec → R S → G/T S → E/I S → decision → effects → fences → J; P never", async () => {
		const fx = await fixture();
		const result = await fx.enroll();
		const order = fx.trace.filter((entry) => entry !== "clock" && entry !== "families");
		expect(order).toEqual([
			"B X",
			"A X",
			"codec",
			"R S",
			"G/T S",
			"I",
			"E/I S",
			"effect:insertAdmission",
			"effect:markBarrier",
			"effect:H+",
			"effect:bindIssuer",
			"G/T S",
			"R S",
			"E/I S",
			"seal:0",
			"J",
		]);
		expect(fx.trace.some((entry) => entry === "P" || entry.startsWith("P"))).toBe(false);
		const admission = fx.admission();
		expect(admission).toMatchObject({
			state: "building",
			lifecycleGeneration: (result as { lifecycleGeneration: string }).lifecycleGeneration,
			bootstrap: { type: "tenant_admin", id: "admin", incarnation: "1" },
			bootstrapDescriptorDigest: DIGEST,
			enrolledTypes: ["document", "folder", "workspace"],
			policyIssuer: { policyStoreId: STORE_ID, controlProfileId: PROFILE },
		});
		expect([...fx.memory.receipts.values()]).toEqual([
			expect.objectContaining({
				operation: "enroll",
				resultKind: "enrolled",
				actorDigest: controlActorDigest(alice),
				requestDigest: controlRequestDigest("enroll", TENANT),
				authorityEpoch: EPOCH,
				createdAt: NOW,
			}),
		]);
	});

	test("Core deny, identity deny, ineligible actor and identity/fence failures never reach an effect", async () => {
		const fx = await fixture();
		fx.state.resolve = async () => localIdentity([]);
		expect(await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request()))).toEqual({
			status: "denied",
		});
		fx.state.resolve = async () => undefined;
		expect(await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request()))).toEqual({
			status: "denied",
		});
		fx.state.resolve = async () => localIdentity();
		fx.state.fence = false;
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "identity_unavailable");
		fx.state.fence = true;
		fx.state.commitFence = false;
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "identity_unavailable");
		fx.state.commitFence = true;
		// A fact outside the registered issuer (protocol-1 graph hold).
		fx.state.resolve = async () => {
			const local = localIdentity();
			return {
				...local,
				revisions: [{ domain: "groupGraph", scope: "x", revision: "1" }] as never,
			};
		};
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "identity_unavailable");
		expect(fx.trace.filter((entry) => entry === "J")).toEqual([]);
	});

	test("a graph-bound actor in the graph team is identity_unavailable and writes nothing", async () => {
		const fx = await fixture();
		const seen: string[] = [];
		const graphBound = {
			...fx.authority,
			async readGraphTeamType(tenantId: string) {
				seen.push(tenantId);
				return "team";
			},
		};
		fx.state.resolve = async () => teamMemberIdentity();
		await refusal(controlEnroll(graphBound, fx.capture, fx.request()), "identity_unavailable");
		expect(seen).toEqual([TENANT]);
		expect(fx.trace.some((entry) => entry.startsWith("effect:") || entry === "J")).toBe(false);
		expect(fx.memory.admissions.has(TENANT)).toBe(false);
		expect([...fx.memory.receipts.values()]).toEqual([]);

		const unrelated = await fixture();
		unrelated.state.resolve = async () => teamMemberIdentity();
		const held = {
			...unrelated.authority,
			async readGraphTeamType() {
				return "department";
			},
		};
		expect(
			await unrelated.run(() =>
				controlEnroll(held, unrelated.capture, unrelated.request("enroll")),
			),
		).toMatchObject({ status: "enrolled" });
		expect(unrelated.admission()).toMatchObject({ state: "building", protocolFloor: 1 });
	});

	test("graph-first enroll uses the matching bootstrap digest at floor 2 and rolls a mismatch back", async () => {
		const fx = await fixture();
		const matched = {
			...fx.authority,
			async readGraphSnapshot() {
				return { teamType: "team", bootstrapDescriptor: DIGEST };
			},
		};
		expect(
			await fx.run(() => controlEnroll(matched, fx.capture, fx.request("graph-first"))),
		).toMatchObject({ status: "enrolled" });
		expect(fx.admission()).toMatchObject({ protocolFloor: 2, state: "building" });
		expect(fx.trace.filter((entry) => entry === "J")).toEqual(["J"]);

		const mismatched = await fixture();
		const other = `sha256:${"e".repeat(64)}`;
		const refused = {
			...mismatched.authority,
			async readGraphSnapshot() {
				return { teamType: "team", bootstrapDescriptor: other };
			},
		};
		await refusal(
			controlEnroll(refused, mismatched.capture, mismatched.request("mismatch")),
			"profile_mismatch",
		);
		expect(mismatched.memory.admissions.has(TENANT)).toBe(false);
		expect([...mismatched.memory.receipts.values()]).toEqual([]);
		expect(mismatched.trace.some((entry) => entry.startsWith("effect:") || entry === "J")).toBe(
			false,
		);

		const absent = await fixture();
		expect(await absent.enroll()).toMatchObject({ status: "enrolled" });
		expect(absent.admission()).toMatchObject({ protocolFloor: 1 });
	});

	test("captured issuer/runtime/families/graph/members must equal the current transaction's", async () => {
		const fx = await fixture();
		fx.state.identityOverride = { policyStoreId: '["other","rolebook"]' };
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "policy_profile_mismatch");
		fx.state.identityOverride = { activeGeneration: "7" };
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "policy_incompatible");
		fx.state.identityOverride = undefined;
		fx.state.registry = "malformed";
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "profile_mismatch");
		fx.state.registry = families.slice(1);
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "profile_mismatch");
		fx.state.registry = families;
		// A capture whose members resolution differs from the runtime's.
		const members = {
			...fx.capture,
			configuration: {
				...configuration,
				members: { ...configuration.members, folder: "folder:read" },
			},
		};
		await refusal(controlEnroll(fx.authority, members, fx.request()), "policy_incompatible");
		// A capture whose graph is not the runtime's graph.
		const graph = hierarchyTypeGraph({
			...policy.resources,
			folder: { actions: structural },
		} as never);
		await refusal(
			controlEnroll(
				fx.authority,
				{ ...fx.capture, configuration: { ...configuration, graph } },
				fx.request(),
			),
			"policy_incompatible",
		);
		// A command map the runtime policy rejects.
		await refusal(
			controlEnroll(
				fx.authority,
				{
					...fx.capture,
					configuration: {
						...configuration,
						commands: {
							...configuration.commands,
							types: {
								...configuration.commands.types,
								folder: { delete: "folder:nope", move: "folder:move" },
							},
						},
					},
				},
				fx.request(),
			),
			"policy_incompatible",
		);
		// An enrollment the static graph rules refuse (a non-enrollable command type set).
		await refusal(
			controlEnroll(
				fx.authority,
				{ ...fx.capture, configuration: { ...configuration, types: ["tenant_admin"] } },
				fx.request(),
			),
			"policy_incompatible",
		);
		expect(fx.admission()).toBeUndefined();
	});

	test("bootstrap: missing/replaced rows are unavailable; a parented row is corrupt", async () => {
		const fx = await fixture();
		fx.state.bootstrap = undefined;
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "corrupt");
		fx.state.bootstrap = { id: "admin", incarnation: "", version: "v1" };
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "corrupt");
		fx.state.bootstrap = { id: "admin", incarnation: "1", version: "v1" };
		await fx.enroll();
		fx.state.bootstrap = { id: "admin", incarnation: "2", version: "v1" };
		await refusal(controlActivate(fx.authority, fx.capture, fx.request("a")), "corrupt");
		// The commit fence re-reads the row: a version change between R and commit refuses.
		fx.state.bootstrap = { id: "admin", incarnation: "1", version: "v1" };
		const original = fx.authority.readBootstrapRow;
		let reads = 0;
		fx.authority.readBootstrapRow = async (tenantId, at) => {
			reads += 1;
			const found = await original(tenantId, at);
			return reads > 1 && found ? { ...found, version: "v2" } : found;
		};
		await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT));
		reads = 0;
		await refusal(controlActivate(fx.authority, fx.capture, fx.request("a")), "corrupt");
	});

	test("J replay: the same request replays; operation/actor/request/epoch/lifecycle mismatches conflict", async () => {
		const fx = await fixture();
		const enrolled = await fx.enroll();
		expect(
			await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request("enroll"))),
		).toEqual(enrolled);
		const stored = [...fx.memory.receipts.entries()][0];
		if (!stored) throw new Error("receipt");
		const [at, receipt] = stored;
		const conflicts = [
			{ operation: "activate" },
			{ actorDigest: controlActorDigest({ type: "user", id: "bob" }) },
			{ requestDigest: controlRequestDigest("enroll", "t2") },
			{ authorityEpoch: "epoch-0" },
			// An authentic receipt of ANOTHER lifecycle (its resultDigest is consistent: RC3).
			{
				lifecycleGeneration: "999",
				resultDigest: `sha256:${createHash("sha256")
					.update(canonicalValueJson({ status: "enrolled", lifecycleGeneration: "999" }))
					.digest("hex")}`,
			},
		];
		for (const change of conflicts) {
			fx.memory.receipts.set(at, { ...(receipt as object), ...change } as never);
			expect({
				change,
				result: await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request("enroll"))),
			}).toEqual({
				change,
				result: { status: "conflict" },
			});
		}
		fx.memory.receipts.set(at, "malformed");
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request("enroll")), "corrupt");
		// RC3: a lifecycle edited WITHOUT its result digest is corrupt, never a masking conflict.
		fx.memory.receipts.set(at, { ...(receipt as object), lifecycleGeneration: "999" } as never);
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request("enroll")), "corrupt");
		fx.memory.receipts.set(at, receipt);
		// A new key on an enrolled tenant: already_enrolled after the decision, no effect.
		expect(await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request("k2")))).toEqual({
			status: "already_enrolled",
			state: "building",
		});
		// The explicit cleanup primitive (codec repair / any ruling-assigned reset) removes J.
		const keep = new Map(fx.memory.receipts);
		await fx.memory.session.deleteControlReceipts("other");
		expect(fx.memory.receipts.size).toBe(1);
		await fx.memory.session.deleteControlReceipts(TENANT);
		expect(fx.memory.receipts.size).toBe(0);
		for (const [at, value] of keep) fx.memory.receipts.set(at, value);
		// The replay lookup runs only after an allowed current Core decision.
		fx.state.resolve = async () => localIdentity([]);
		expect(
			await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request("enroll"))),
		).toEqual({
			status: "denied",
		});
	});

	test("absent A: not_enrolled after the decision; sticky B, malformed A and missing H are corrupt", async () => {
		const fx = await fixture();
		for (const work of [
			() => controlActivate(fx.authority, fx.capture, fx.request()),
			() => controlRelease(fx.authority, fx.capture, fx.request()),
			() => controlHeightRepair(fx.authority, fx.capture, { tenantId: TENANT, actor: alice }),
		])
			expect(await fx.run(work)).toEqual({ status: "not_enrolled" });
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "not_enrolled");
		await refusal(controlRotateAuthorityEpoch(fx.authority, fx.capture, TENANT), "not_enrolled");
		await refusal(
			controlConfirmCorruption(fx.authority, fx.capture, TENANT, {
				kind: "walk",
				start: ref("folder", "f1"),
			}),
			"not_enrolled",
		);
		fx.memory.barriers.set(TENANT, { revision: 4n, enrollment: "4" });
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request()), "corrupt");
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "corrupt");
		await refusal(controlRotateAuthorityEpoch(fx.authority, fx.capture, TENANT), "corrupt");
		await refusal(
			controlConfirmCorruption(fx.authority, fx.capture, TENANT, {
				kind: "walk",
				start: ref("folder", "f1"),
			}),
			"corrupt",
		);
		const fy = await fixture();
		await fy.enroll();
		fy.memory.hRevision.delete(TENANT);
		await refusal(controlActivate(fy.authority, fy.capture, fy.request("a")), "corrupt");
		await refusal(controlInventoryBatch(fy.authority, fy.capture, TENANT), "corrupt");
		await refusal(controlRotateAuthorityEpoch(fy.authority, fy.capture, TENANT), "corrupt");
		await refusal(
			controlConfirmCorruption(fy.authority, fy.capture, TENANT, {
				kind: "walk",
				start: ref("folder", "f1"),
			}),
			"corrupt",
		);
		const original = fy.memory.session.readAdmission;
		fy.memory.session.readAdmission = async () => "malformed";
		for (const work of [
			() => controlActivate(fy.authority, fy.capture, fy.request("a")),
			() => controlInventoryBatch(fy.authority, fy.capture, TENANT),
			() => controlRotateAuthorityEpoch(fy.authority, fy.capture, TENANT),
			() =>
				controlConfirmCorruption(fy.authority, fy.capture, TENANT, {
					kind: "walk",
					start: ref("folder", "f1"),
				}),
		])
			await refusal(work(), "corrupt");
		fy.memory.session.readAdmission = original;
	});
});

describe("C1 control: inventory, activation and readmit", () => {
	test("inventory is server-derived, resumable and blocked/stale only as inventory_incomplete", async () => {
		const fx = await fixture();
		await fx.enroll();
		fx.memory.state.memberships = [
			{
				prefix: "document",
				resourceId: "d1",
				subjectType: "user",
				subjectId: "u1",
				role: "viewer",
			},
			{
				prefix: "document",
				resourceId: "d2",
				subjectType: "user",
				subjectId: "u1",
				role: "viewer",
			},
			{ prefix: "folder", resourceId: "f1", subjectType: "user", subjectId: "u1", role: "viewer" },
		];
		expect(await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT, 1))).toEqual({
			status: "progress",
		});
		expect(fx.memory.inventory.get(TENANT)).toMatchObject({
			relationIndex: 0,
			rowsScanned: "1",
			complete: false,
		});
		expect(await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT, 2))).toEqual({
			status: "progress",
		});
		expect(await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT))).toEqual({
			status: "complete",
		});
		expect(await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT))).toEqual({
			status: "complete",
		});
		expect(() =>
			controlInventoryBatch(fx.authority, fx.capture, TENANT, CONTROL_INVENTORY_MAX_BATCH + 1),
		).toThrow(RangeError);
		// A blocking row (a reaching allow on an inheriting scope) only says inventory_incomplete.
		fx.memory.inventory.clear();
		fx.memory.state.memberships = [
			{ prefix: "folder", resourceId: "f1", subjectType: "user", subjectId: "u2", role: "reader" },
		];
		expect(await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT))).toEqual({
			status: "inventory_incomplete",
		});
		// An unknown stored label is unavailable; an over-long scan is budget exhaustion.
		fx.memory.state.memberships = [
			{ prefix: "folder", resourceId: "f1", subjectType: "user", subjectId: "u2", role: "nope" },
		];
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "policy_incompatible");
		fx.memory.state.memberships = [
			{
				prefix: "document",
				resourceId: "d1",
				subjectType: "user",
				subjectId: "u2",
				role: "viewer",
			},
			{
				prefix: "document",
				resourceId: "d2",
				subjectType: "user",
				subjectId: "u2",
				role: "viewer",
			},
		];
		fx.memory.state.overscan = true;
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT, 1), "budget_exhausted");
		fx.memory.state.overscan = false;
		fx.memory.state.malformedInventory = true;
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "corrupt");
		fx.memory.state.malformedInventory = false;
		fx.memory.state.malformedRegistry = true;
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "corrupt");
		fx.memory.state.malformedRegistry = false;
		// A registered family of an undeclared type is unavailable.
		fx.memory.state.families = [
			...families,
			{ sharingTablePrefix: "ghost", resourceType: "ghost", descriptorBinding: "g" },
		];
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "policy_incompatible");
		fx.memory.state.families = families;
		// A diverged tuple (policy published since enrollment): nothing to scan before readmit.
		await publish(fx.store, policy2, "2");
		expect(await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT))).toEqual({
			status: "inventory_incomplete",
		});
	});

	test("final activation needs complete exactly matching progress; readmit rebinds and clears", async () => {
		const fx = await fixture();
		await fx.enroll();
		expect(await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("a")))).toEqual({
			status: "inventory_incomplete",
		});
		fx.memory.state.malformedInventory = true;
		await refusal(controlActivate(fx.authority, fx.capture, fx.request("a")), "corrupt");
		fx.memory.state.malformedInventory = false;
		fx.state.resolve = async () =>
			localIdentity([operator, { ...operator, role: "tenant_no_activate" }]);
		expect(await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("a")))).toEqual({
			status: "denied",
		});
		fx.state.resolve = async () => localIdentity();
		await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT));
		const activated = await fx.run(() =>
			controlActivate(fx.authority, fx.capture, fx.request("a")),
		);
		expect(activated).toMatchObject({ status: "activated" });
		expect(fx.admission()).toMatchObject({
			state: "active",
			inheritingTypes: ["document", "folder", "workspace"],
			receiptBootstrapDigest: DIGEST,
		});
		expect(fx.admission().receiptDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("a")))).toEqual(
			activated,
		);
		await refusal(
			controlActivate(fx.authority, fx.capture, fx.request("a2")),
			"lifecycle_mismatch",
		);
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "lifecycle_mismatch");
		// Readmit: committed, no J, new building lifecycle, tuple rebound, inventory/progress gone.
		await publish(fx.store, policy2, "2");
		const before = fx.admission();
		fx.memory.progress.set(TENANT, "malformed");
		expect(
			await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("readmit"))),
		).toEqual({
			status: "inventory_incomplete",
		});
		const after = fx.admission();
		expect(after).toMatchObject({
			state: "building",
			receiptDigest: null,
			receiptBootstrapDigest: null,
			inheritingTypes: [],
			policyGeneration: "2",
		});
		expect(Number(after.lifecycleGeneration)).toBeGreaterThan(Number(before.lifecycleGeneration));
		expect(fx.memory.inventory.has(TENANT)).toBe(false);
		expect(fx.memory.progress.has(TENANT)).toBe(false);
		expect(
			[...fx.memory.receipts.values()].map(
				(receipt) => (receipt as { operation: string }).operation,
			),
		).toEqual(["enroll", "activate"]);
		// A storage-level lifecycle race on readmit or activation is closed.
		const reset = fx.memory.session.resetAdmission;
		fx.memory.session.resetAdmission = async () => false;
		await publish(fx.store, policy, "3");
		await refusal(
			controlActivate(fx.authority, fx.capture, fx.request("r2")),
			"lifecycle_mismatch",
		);
		fx.memory.session.resetAdmission = reset;
		await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("r2")));
		await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT));
		const activateAdmission = fx.memory.session.activateAdmission;
		fx.memory.session.activateAdmission = async () => false;
		await refusal(
			controlActivate(fx.authority, fx.capture, fx.request("a3")),
			"lifecycle_mismatch",
		);
		fx.memory.session.activateAdmission = activateAdmission;
		// Never from quarantined.
		const current = fx.admission();
		fx.memory.admissions.set(TENANT, {
			...current,
			state: "quarantined",
			resumes: "building",
			quarantine: { ref: ref("folder", "f1"), reason: "missing_row" },
		});
		await refusal(controlActivate(fx.authority, fx.capture, fx.request("a4")), "quarantined");
		await refusal(controlInventoryBatch(fx.authority, fx.capture, TENANT), "quarantined");
		expect(controlInheritingTypes(current)).toEqual(["document", "folder", "workspace"]);
	});
});

describe("C1 control: confirmation, verifier, repair and release", () => {
	test("confirmation detectors: walk, chain (enrolled types) and heights; repeated only", async () => {
		const fx = await fixture();
		await fx.activate();
		const confirm = (kind: "walk" | "chain" | "heights", start: HierarchyRef) =>
			fx.run(() => controlConfirmCorruption(fx.authority, fx.capture, TENANT, { kind, start }));
		fx.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		fx.memory.putLink(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
		for (const kind of ["walk", "chain", "heights"] as const)
			expect(await confirm(kind, ref("folder", "f1"))).toEqual({ status: "not_corrupt" });
		// heights: a stale-high cache is out of range; a missing row and an over-long path too.
		fx.memory.putLink(TENANT, ref("workspace", "w1"), null, 3);
		expect(await confirm("heights", ref("folder", "f1"))).toMatchObject({ status: "quarantined" });
		expect(fx.admission()).toMatchObject({
			state: "quarantined",
			resumes: "active",
			quarantine: { ref: ref("workspace", "w1"), reason: "height_out_of_range" },
		});
		expect(await confirm("walk", ref("folder", "f1"))).toEqual({ status: "already_quarantined" });
		const fy = await fixture();
		await fy.enroll();
		const confirmY = (kind: "walk" | "chain" | "heights", start: HierarchyRef) =>
			fy.run(() => controlConfirmCorruption(fy.authority, fy.capture, TENANT, { kind, start }));
		expect(await confirmY("heights", ref("folder", "missing"))).toMatchObject({
			status: "quarantined",
		});
		expect(fy.admission()).toMatchObject({
			resumes: "building",
			quarantine: { reason: "missing_row" },
		});
		const fz = await fixture();
		await fz.enroll();
		// A self-loop of 18 rows for the heights detector: chain_too_long within 17 rows.
		for (let index = 0; index < 18; index += 1)
			fz.memory.putLink(
				TENANT,
				ref("folder", `x${index}`),
				index === 17 ? null : ref("folder", `x${index + 1}`),
				index,
			);
		const confirmZ = (kind: "walk" | "chain" | "heights", start: HierarchyRef) =>
			fz.run(() => controlConfirmCorruption(fz.authority, fz.capture, TENANT, { kind, start }));
		expect(await confirmZ("heights", ref("folder", "x0"))).toMatchObject({ status: "quarantined" });
		expect(fz.admission()).toMatchObject({ quarantine: { reason: "chain_too_long" } });
		const fw = await fixture();
		await fw.enroll();
		fw.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		fw.memory.putLink(TENANT, ref("tenant_admin", "t"), ref("workspace", "w1"), 0);
		const confirmW = (kind: "walk" | "chain" | "heights", start: HierarchyRef) =>
			fw.run(() => controlConfirmCorruption(fw.authority, fw.capture, TENANT, { kind, start }));
		expect(await confirmW("heights", ref("workspace", "w1"))).toEqual({ status: "not_corrupt" });
		// The chain detector also requires every chain row to be an enrolled type.
		fw.memory.putLink(TENANT, ref("tenant_admin", "t"), null, 0);
		expect(await confirmW("walk", ref("tenant_admin", "t"))).toEqual({ status: "not_corrupt" });
		expect(await confirmW("chain", ref("tenant_admin", "t"))).toMatchObject({
			status: "quarantined",
		});
		// A lifecycle race and a policy change after the detector are closed (no quarantine claim).
		const fv = await fixture();
		await fv.enroll();
		const update = fv.memory.session.updateAdmissionLifecycle;
		fv.memory.session.updateAdmissionLifecycle = async () => false;
		await refusal(
			controlConfirmCorruption(fv.authority, fv.capture, TENANT, {
				kind: "walk",
				start: ref("folder", "nope"),
			}),
			"lifecycle_mismatch",
		);
		fv.memory.session.updateAdmissionLifecycle = update;
		let reads = 0;
		fv.state.identityOverride = undefined;
		const read = fv.authority.readPolicyIdentity;
		fv.authority.readPolicyIdentity = async (tenantId) => {
			reads += 1;
			const value = await read(tenantId);
			return reads > 1 ? { ...value, catalogGeneration: "9" } : value;
		};
		await refusal(
			controlConfirmCorruption(fv.authority, fv.capture, TENANT, {
				kind: "walk",
				start: ref("folder", "nope"),
			}),
			"policy_incompatible",
		);
	});

	test("release: verify batch inside the call, release to active writes J and deletes progress", async () => {
		const fx = await fixture();
		await fx.quarantine();
		// Active/building tenants have no release.
		const fy = await fixture();
		await fy.activate();
		await refusal(controlRelease(fy.authority, fy.capture, fy.request("r")), "lifecycle_mismatch");
		await refusal(
			controlHeightRepair(fy.authority, fy.capture, { tenantId: TENANT, actor: alice }),
			"lifecycle_mismatch",
		);
		const fz = await fixture();
		await fz.enroll();
		await refusal(controlRelease(fz.authority, fz.capture, fz.request("r")), "building");
		// The stale cache: verify-only refuses unchanged; repair converges; release to active.
		await refusal(controlRelease(fx.authority, fx.capture, fx.request("r")), "corrupt");
		expect(fx.memory.progress.has(TENANT)).toBe(false);
		expect(
			await fx.run(() =>
				controlHeightRepair(fx.authority, fx.capture, { tenantId: TENANT, actor: alice }),
			),
		).toEqual({
			status: "repairing",
		});
		expect(
			await fx.run(() =>
				controlHeightRepair(fx.authority, fx.capture, { tenantId: TENANT, actor: alice }),
			),
		).toEqual({
			status: "repaired",
		});
		expect(
			await fx.run(() =>
				controlHeightRepair(fx.authority, fx.capture, { tenantId: TENANT, actor: alice }),
			),
		).toEqual({
			status: "repaired",
		});
		const released = await fx.run(() => controlRelease(fx.authority, fx.capture, fx.request("r")));
		expect(released).toMatchObject({ status: "released", state: "active" });
		expect(fx.admission()).toMatchObject({ state: "active", resumes: null, quarantine: null });
		expect(fx.memory.progress.has(TENANT)).toBe(false);
		expect(await fx.run(() => controlRelease(fx.authority, fx.capture, fx.request("r")))).toEqual(
			released,
		);
		// Verify-only success inside the release call (no repair needed): one clean batch.
		const fv = await fixture();
		await fv.quarantine();
		fv.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		const verified = await fv.run(() => controlRelease(fv.authority, fv.capture, fv.request("r")));
		expect(verified).toMatchObject({ status: "released", state: "active" });
		expect([...fv.memory.receipts.values()].at(-1)).toMatchObject({
			resultKind: "released_active",
		});
	});

	test("release to building: resumes=building or a changed witness clears receipt/inheriting", async () => {
		const fx = await fixture();
		await fx.quarantine();
		fx.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		await publish(fx.store, policy2, "2");
		const released = await fx.run(() => controlRelease(fx.authority, fx.capture, fx.request("r")));
		expect(released).toMatchObject({ status: "released", state: "building" });
		expect(fx.admission()).toMatchObject({
			state: "building",
			receiptDigest: null,
			inheritingTypes: [],
		});
		expect([...fx.memory.receipts.values()].at(-1)).toMatchObject({
			resultKind: "released_building",
		});
		// Many rows: release returns `verifying` (committed progress, no J) until clean.
		const fy = await fixture();
		await fy.quarantine();
		fy.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		for (let index = 0; index < 70; index += 1)
			fy.memory.putLink(
				TENANT,
				ref("folder", `g${String(index).padStart(2, "0")}`),
				ref("workspace", "w1"),
				0,
			);
		expect(await fy.run(() => controlRelease(fy.authority, fy.capture, fy.request("r")))).toEqual({
			status: "verifying",
		});
		expect(fy.memory.progress.get(TENANT)).toMatchObject({ pass: 1, cursor: ref("folder", "g62") });
		expect(
			await fy.run(() => controlRelease(fy.authority, fy.capture, fy.request("r"))),
		).toMatchObject({
			status: "released",
			state: "active",
		});
		// Storage races on the release writes are closed.
		const fz = await fixture();
		await fz.quarantine();
		fz.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		const update = fz.memory.session.updateAdmissionLifecycle;
		fz.memory.session.updateAdmissionLifecycle = async () => false;
		await refusal(controlRelease(fz.authority, fz.capture, fz.request("r")), "lifecycle_mismatch");
		fz.memory.session.updateAdmissionLifecycle = update;
		await publish(fz.store, policy2, "2");
		fz.memory.session.resetAdmission = async () => false;
		await refusal(controlRelease(fz.authority, fz.capture, fz.request("r")), "lifecycle_mismatch");
	});

	test("operator rotation: inverted epoch rule, no J, quarantine kept with resumes=building", async () => {
		const fx = await fixture();
		await fx.activate();
		expect(
			await fx.run(() => controlRotateAuthorityEpoch(fx.authority, fx.capture, TENANT)),
		).toEqual({ status: "noop" });
		const rotated = await fx.run(() =>
			controlRotateAuthorityEpoch(
				fx.authority,
				{ ...fx.capture, authorityEpoch: "epoch-2" },
				TENANT,
			),
		);
		expect(rotated).toMatchObject({ status: "rotated" });
		expect(fx.admission()).toMatchObject({
			state: "building",
			authorityEpoch: "epoch-2",
			receiptDigest: null,
			inheritingTypes: [],
		});
		expect(fx.trace.slice(fx.trace.lastIndexOf("B X")).includes("J")).toBe(false);
		expect(fx.memory.receipts.size).toBe(2);
		// The old deployment's actor APIs are closed by the epoch.
		await refusal(controlActivate(fx.authority, fx.capture, fx.request("x")), "epoch_mismatch");
		const fy = await fixture();
		await fy.quarantine();
		expect(
			await fy.run(() =>
				controlRotateAuthorityEpoch(
					fy.authority,
					{ ...fy.capture, authorityEpoch: "epoch-2" },
					TENANT,
				),
			),
		).toMatchObject({ status: "rotated" });
		expect(fy.admission()).toMatchObject({
			state: "quarantined",
			resumes: "building",
			authorityEpoch: "epoch-2",
		});
		fy.memory.session.resetAdmission = async () => false;
		await refusal(
			controlRotateAuthorityEpoch(
				fy.authority,
				{ ...fy.capture, authorityEpoch: "epoch-3" },
				TENANT,
			),
			"lifecycle_mismatch",
		);
	});
});

describe("C1 verifier: bounded passes, reads and CAS", () => {
	const quarantined = async () => {
		const fx = await fixture();
		await fx.enroll();
		const current = fx.admission();
		fx.memory.admissions.set(TENANT, {
			...current,
			state: "quarantined",
			resumes: "building",
			quarantine: { ref: ref("folder", "f1"), reason: "missing_row" },
		});
		return { fx, admission: () => fx.admission() };
	};

	test("a 16-ancestor row costs exactly 18 reads; a 17th ancestor with a parent is corrupt without a read", async () => {
		const { fx, admission } = await quarantined();
		fx.memory.putLink(TENANT, ref("workspace", "w"), null, 16);
		for (let index = 0; index < 16; index += 1)
			fx.memory.putLink(
				TENANT,
				ref("folder", `c${String(index).padStart(2, "0")}`),
				index === 0
					? ref("workspace", "w")
					: ref("folder", `c${String(index - 1).padStart(2, "0")}`),
				15 - index,
			);
		// A recursive folder graph is needed for folder→folder edges.
		const graph = hierarchyTypeGraph({
			...policy.resources,
			folder: { parent: "workspace", recursive: true, actions: structural },
		} as never);
		const reads: number[] = [];
		const result = await runVerifierBatch(fx.memory.session, {
			admission: admission(),
			graph,
			mode: "verify",
			onRowReads: (count) => reads.push(count),
		});
		expect(result.status).toBe("clean");
		expect(Math.max(...reads)).toBe(VERIFIER_MAX_READS_PER_ROW);
		expect(VERIFIER_MAX_READS_PER_ROW).toBe(18);
		// One more level: the deepest row's 16th ancestor still has a parent.
		const { fx: fy, admission: admissionY } = await quarantined();
		fy.memory.putLink(TENANT, ref("workspace", "w"), null, 16);
		for (let index = 0; index < 17; index += 1)
			fy.memory.putLink(
				TENANT,
				ref("folder", `c${String(index).padStart(2, "0")}`),
				index === 0
					? ref("workspace", "w")
					: ref("folder", `c${String(index - 1).padStart(2, "0")}`),
				Math.max(0, 15 - index),
			);
		fy.memory.state.reads = 0;
		await refusal(
			runVerifierBatch(fy.memory.session, { admission: admissionY(), graph, mode: "verify" }),
			"corrupt",
		);
	});

	const recursiveGraph = hierarchyTypeGraph({
		...policy.resources,
		folder: { parent: "workspace", recursive: true, actions: structural },
	} as never);
	const folder = (prefix: string, index: number) =>
		ref("folder", `${prefix}${String(index).padStart(2, "0")}`);
	/** 64 siblings `a00`–`a63` that scan first, all below the same chain `c14` … `c00`, `w`. */
	const sharedChain = async () => {
		const { fx, admission } = await quarantined();
		const { putLink, session } = fx.memory;
		putLink(TENANT, ref("workspace", "w"), null, 16);
		for (let index = 0; index < 15; index += 1)
			putLink(
				TENANT,
				folder("c", index),
				index === 0 ? ref("workspace", "w") : folder("c", index - 1),
				15 - index,
			);
		for (let index = 0; index < 64; index += 1)
			putLink(TENANT, folder("a", index), folder("c", 14), 0);
		const calls = { links: [] as string[], aggregates: 0, rows: [] as number[] };
		const counted: typeof session = {
			...session,
			readLink(tenantId, at) {
				calls.links.push(`${at.type}:${at.id}`);
				return session.readLink(tenantId, at);
			},
			highestChildHeight(tenantId, at) {
				calls.aggregates += 1;
				return session.highestChildHeight(tenantId, at);
			},
		};
		const batch = (mode: "verify" | "repair", batchSize = 64, using = counted) => {
			calls.links = [];
			calls.aggregates = 0;
			calls.rows = [];
			return runVerifierBatch(using, {
				admission: admission(),
				graph: recursiveGraph,
				mode,
				batchSize,
				onRowReads: (count) => calls.rows.push(count),
			});
		};
		return { fx, calls, batch, counted };
	};

	test("a verify batch reads a shared ancestor once, and every row still counts its whole chain", async () => {
		const { calls, batch } = await sharedChain();
		expect(await batch("verify")).toMatchObject({
			status: "progress",
			progress: { pass: 1, cursor: folder("a", 63), changedInPass: false },
		});
		expect(calls.links).toEqual([
			...Array.from({ length: 15 }, (_, index) => `folder:${folder("c", 14 - index).id}`),
			"workspace:w",
		]);
		expect(calls.aggregates).toBe(64);
		expect(calls.rows).toEqual(Array(64).fill(VERIFIER_MAX_READS_PER_ROW));
		// The next batch keeps nothing: it reads the 15 ancestors of its own rows again.
		expect(await batch("verify")).toMatchObject({ status: "clean" });
		expect(calls.links).toHaveLength(15);
		expect(new Set(calls.links).size).toBe(15);
		expect(calls.rows).toEqual([...Array.from({ length: 15 }, (_, index) => index + 3), 2]);
	});

	test("a repair batch reads every ancestor of every row", async () => {
		const { fx, calls, batch } = await sharedChain();
		fx.memory.putLink(TENANT, folder("c", 14), folder("c", 13), 0);
		expect(await batch("repair")).toMatchObject({ status: "progress" });
		expect(calls.links).toHaveLength(64 * 16);
		expect(calls.aggregates).toBe(64);
		expect(calls.rows).toEqual(Array(64).fill(VERIFIER_MAX_READS_PER_ROW));
		expect(await batch("repair")).toMatchObject({ progress: { pass: 2 } });
		expect(fx.memory.links(TENANT).get("folder\u0000c14")?.subtreeHeight).toBe(1);
	});

	test("a link that breaks after one batch is found by the next revision's batch", async () => {
		for (const broken of ["missing", "malformed", "cycle"] as const) {
			const { fx, batch } = await sharedChain();
			expect(await batch("verify", 1)).toMatchObject({ progress: { hRevision: "2" } });
			expect(await batch("verify", 1)).toMatchObject({ progress: { hRevision: "3" } });
			if (broken === "missing") fx.memory.links(TENANT).delete("folder\u0000c07");
			else if (broken === "malformed")
				fx.memory.putLink(TENANT, folder("c", 7), folder("c", 6), 8, { linkRevision: "x" });
			else fx.memory.putLink(TENANT, folder("c", 7), folder("c", 14), 8);
			const saved = fx.memory.progress.get(TENANT);
			await refusal(batch("verify", 1), "corrupt");
			expect(fx.memory.progress.get(TENANT)).toEqual(saved);
		}
	});

	test("a row one level too deep is corrupt when its whole chain is already known", async () => {
		const { fx, calls, batch } = await sharedChain();
		fx.memory.putLink(TENANT, folder("a", 0), folder("c", 14), 1);
		fx.memory.putLink(TENANT, folder("a", 1), folder("a", 0), 0);
		await refusal(batch("verify"), "corrupt");
		// `a00` passed with 18 reads; `a01` read only its new direct parent before the refusal.
		expect(calls.rows).toEqual([VERIFIER_MAX_READS_PER_ROW]);
		expect(calls.links).toHaveLength(17);
	});

	test("a missing or malformed parent of a later row is corrupt after a sound row", async () => {
		for (const parent of ["missing", "malformed"] as const) {
			const { fx, calls, batch } = await sharedChain();
			fx.memory.putLink(TENANT, folder("a", 1), folder("b", 0), 0);
			if (parent === "malformed")
				fx.memory.putLink(TENANT, folder("b", 0), folder("c", 0), 1, { linkRevision: "0" });
			await refusal(batch("verify"), "corrupt");
			expect(calls.rows).toEqual([VERIFIER_MAX_READS_PER_ROW]);
		}
	});

	test("known ancestors are told apart by type and exact ID", async () => {
		const { fx, admission } = await quarantined();
		const { putLink, session } = fx.memory;
		// One ID under two types, and IDs that contain the characters of an encoded key.
		putLink(TENANT, ref("workspace", "same"), null, 2);
		putLink(TENANT, ref("folder", "same"), ref("workspace", "same"), 1);
		putLink(TENANT, ref("folder", "a1"), ref("folder", "same"), 0);
		putLink(TENANT, ref("workspace", 'x","y'), null, 1);
		putLink(TENANT, ref("folder", "a2"), ref("workspace", 'x","y'), 0);
		putLink(TENANT, ref("workspace", "x"), null, 1);
		putLink(TENANT, ref("folder", "a3"), ref("workspace", "x"), 0);
		const rows: number[] = [];
		expect(
			await runVerifierBatch(session, {
				admission: admission(),
				graph: recursiveGraph,
				mode: "verify",
				onRowReads: (count) => rows.push(count),
			}),
		).toMatchObject({ status: "clean" });
		// a1, a2, a3, folder "same", then the three roots.
		expect(rows).toEqual([4, 3, 3, 3, 2, 2, 2]);
	});

	test("a session that reuses one row object cannot change a checked parent", async () => {
		const { calls, batch, counted } = await sharedChain();
		const parent = { type: "", id: "" };
		const reused = { type: "", id: "", parent: null, subtreeHeight: 0, linkRevision: "1" };
		const reusing: typeof counted = {
			...counted,
			async readLink(tenantId, at) {
				const row = await counted.readLink(tenantId, at);
				if (row === undefined) return undefined;
				return Object.assign(reused, row, {
					parent: row.parent && Object.assign(parent, row.parent),
				});
			},
		};
		expect(await batch("verify", 64, reusing)).toMatchObject({ status: "progress" });
		expect(calls.links).toHaveLength(16);
		expect(calls.rows).toEqual(Array(64).fill(VERIFIER_MAX_READS_PER_ROW));
	});

	test("structural findings are corrupt; cache findings: verify refuses, repair rewrites only heights", async () => {
		const graph = hierarchyTypeGraph(policy.resources);
		const cases: [
			string,
			(put: Awaited<ReturnType<typeof fixture>>["memory"]["putLink"]) => void,
		][] = [
			["missing parent", (put) => put(TENANT, ref("folder", "f1"), ref("workspace", "nope"), 0)],
			["root on a parented type", (put) => put(TENANT, ref("folder", "f1"), null, 0)],
			[
				"edge not allowed",
				(put) => {
					put(TENANT, ref("folder", "f0"), null, 1);
					put(TENANT, ref("document", "d1"), ref("workspace", "f0"), 0);
				},
			],
			[
				"undecodable revision",
				(put) => put(TENANT, ref("workspace", "w1"), null, 0, { linkRevision: "0" }),
			],
			["self parent", (put) => put(TENANT, ref("workspace", "w1"), ref("workspace", "w1"), 0)],
			["non-enrolled type", (put) => put(TENANT, ref("tenant_admin", "a"), null, 0)],
			[
				"undecodable ancestor",
				(put) => {
					put(TENANT, ref("workspace", "w1"), null, 1, { linkRevision: "x" });
					put(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
				},
			],
			[
				"cycle",
				(put) => {
					put(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
					put(TENANT, ref("workspace", "w1"), ref("folder", "f1"), 1);
				},
			],
			[
				"invalid child height",
				(put) => {
					put(TENANT, ref("workspace", "w1"), null, 1);
					put(TENANT, ref("folder", "f1"), ref("workspace", "w1"), Number.NaN);
				},
			],
		];
		for (const [name, seed] of cases) {
			const { fx, admission } = await quarantined();
			seed(fx.memory.putLink);
			const error = await runVerifierBatch(fx.memory.session, {
				admission: admission(),
				graph,
				mode: "repair",
			}).then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect({ name, reason: (error as { reason?: string })?.reason }).toEqual({
				name,
				reason: "corrupt",
			});
		}
		// Stale caches alone never make a sound tree unrepairable, whatever the scan order: here
		// every cache says 16 and the parents scan before the child whose cache is wrong.
		const recursive = hierarchyTypeGraph({
			...policy.resources,
			folder: { parent: "workspace", recursive: true, actions: structural },
		} as never);
		const { fx: deep, admission: deepAdmission } = await quarantined();
		deep.memory.putLink(TENANT, ref("folder", "top"), ref("workspace", "w"), 16);
		deep.memory.putLink(TENANT, ref("workspace", "w"), null, 16);
		deep.memory.putLink(TENANT, ref("folder", "zkid"), ref("folder", "top"), 16);
		let repaired = "progress";
		for (let batch = 0; batch < 8 && repaired !== "clean"; batch += 1)
			repaired = (
				await runVerifierBatch(deep.memory.session, {
					admission: deepAdmission(),
					graph: recursive,
					mode: "repair",
				})
			).status;
		expect(repaired).toBe("clean");
		expect(
			["workspace\u0000w", "folder\u0000top", "folder\u0000zkid"].map(
				(key) => deep.memory.links(TENANT).get(key)?.subtreeHeight,
			),
		).toEqual([2, 1, 0]);
		// The same caches never pass a verify-only batch.
		const { fx: unverified, admission: unverifiedAdmission } = await quarantined();
		unverified.memory.putLink(TENANT, ref("folder", "top"), ref("workspace", "w"), 16);
		unverified.memory.putLink(TENANT, ref("workspace", "w"), null, 16);
		unverified.memory.putLink(TENANT, ref("folder", "zkid"), ref("folder", "top"), 16);
		await refusal(
			runVerifierBatch(unverified.memory.session, {
				admission: unverifiedAdmission(),
				graph: recursive,
				mode: "verify",
			}),
			"corrupt",
		);
		// Real depth beyond 16 is structural: repair refuses it whatever the caches say.
		const { fx: tall, admission: tallAdmission } = await quarantined();
		tall.memory.putLink(TENANT, ref("workspace", "w"), null, 16);
		let above = ref("workspace", "w");
		for (let level = 0; level < 17; level += 1) {
			const folder = ref("folder", `f${String(level).padStart(2, "0")}`);
			tall.memory.putLink(TENANT, folder, above, Math.max(0, 16 - level - 1));
			above = folder;
		}
		await refusal(
			runVerifierBatch(tall.memory.session, {
				admission: tallAdmission(),
				graph: recursive,
				mode: "repair",
			}),
			"corrupt",
		);
		// Cache only: a stale height.
		const { fx, admission } = await quarantined();
		fx.memory.putLink(TENANT, ref("workspace", "w1"), null, 0);
		fx.memory.putLink(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
		await refusal(
			runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "verify" }),
			"corrupt",
		);
		expect(fx.memory.links(TENANT).get("workspace\u0000w1")?.subtreeHeight).toBe(0);
		expect(
			await runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
		).toMatchObject({
			status: "progress",
			progress: { pass: 2, changedInPass: false },
		});
		expect(fx.memory.links(TENANT).get("workspace\u0000w1")).toMatchObject({
			subtreeHeight: 1,
			parent: null,
		});
		expect(
			await runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "verify" }),
		).toMatchObject({
			status: "clean",
		});
		expect(await currentCleanVerifier(fx.memory.session, admission())).toBe(true);
		expect(
			await runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "verify" }),
		).toMatchObject({
			status: "clean",
		});
	});

	test("a changed pass 17 is budget exhaustion; bounds, state and CAS refusals are closed", async () => {
		const graph = hierarchyTypeGraph(policy.resources);
		const { fx, admission } = await quarantined();
		fx.memory.putLink(TENANT, ref("workspace", "w1"), null, 0);
		fx.memory.putLink(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
		const current = fx.memory.hRevision.get(TENANT);
		fx.memory.progress.set(TENANT, {
			tenantId: TENANT,
			authorityEpoch: EPOCH,
			lifecycleGeneration: admission().lifecycleGeneration,
			pass: VERIFIER_PASSES,
			cursor: null,
			changedInPass: false,
			hRevision: String(current),
			clean: false,
		});
		await refusal(
			runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
			"budget_exhausted",
		);
		expect(() =>
			runVerifierBatch(fx.memory.session, {
				admission: admission(),
				graph,
				mode: "verify",
				batchSize: 0,
			}),
		).toThrow(RangeError);
		await refusal(
			runVerifierBatch(fx.memory.session, {
				admission: { ...admission(), state: "active" },
				graph,
				mode: "verify",
			}),
			"lifecycle_mismatch",
		);
		// Stale H CAS refuses unchanged.
		fx.memory.hRevision.set(TENANT, (current ?? 0n) + 5n);
		const saved = fx.memory.progress.get(TENANT);
		await refusal(
			runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
			"lifecycle_mismatch",
		);
		expect(fx.memory.progress.get(TENANT)).toEqual(saved);
		expect(await currentCleanVerifier(fx.memory.session, admission())).toBe(false);
		// An epoch mismatch discards the saved pass-17 progress and restarts at pass 1 (the memory
		// session has no rollback: the budget-exhausted batch above already rewrote the cache).
		fx.memory.progress.set(TENANT, { ...(saved as object), authorityEpoch: "epoch-0" } as never);
		expect(
			await runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
		).toMatchObject({
			status: "clean",
			progress: { pass: 1, authorityEpoch: EPOCH },
		});
		fx.memory.progress.delete(TENANT);
		// A failed CAS write, malformed progress, missing H and an overscan are closed.
		fx.memory.state.failProgressWrite = true;
		await refusal(
			runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
			"lifecycle_mismatch",
		);
		fx.memory.state.failProgressWrite = false;
		fx.memory.state.overscan = true;
		await refusal(
			runVerifierBatch(fx.memory.session, {
				admission: admission(),
				graph,
				mode: "repair",
				batchSize: 1,
			}),
			"budget_exhausted",
		);
		fx.memory.state.overscan = false;
		fx.memory.progress.set(TENANT, "malformed");
		await refusal(
			runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
			"corrupt",
		);
		await refusal(currentCleanVerifier(fx.memory.session, admission()), "corrupt");
		fx.memory.hRevision.delete(TENANT);
		await refusal(
			runVerifierBatch(fx.memory.session, { admission: admission(), graph, mode: "repair" }),
			"corrupt",
		);
		await refusal(currentCleanVerifier(fx.memory.session, admission()), "corrupt");
	});
});

describe("C1 boundary: bridge-only control surface", () => {
	test("the control/verifier/session symbols are on the internal bridge only, never the package root", () => {
		const root = sharingRoot as Record<string, unknown>;
		const bridge = bridgeModule as Record<string, unknown>;
		for (const name of [
			"controlEnroll",
			"controlActivate",
			"controlRelease",
			"controlHeightRepair",
			"controlInventoryBatch",
			"controlRotateAuthorityEpoch",
			"controlConfirmCorruption",
			"HierarchyControlOutcome",
			"VERIFIER_PASSES",
			"VERIFIER_MAX_READS_PER_ROW",
			"VERIFIER_MAX_BATCH",
		]) {
			expect({ name, root: name in root }).toEqual({ name, root: false });
			expect({ name, bridge: name in bridge }).toEqual({ name, bridge: true });
		}
		for (const name of [
			"createPostgresHierarchyControl",
			"createSqliteHierarchyControl",
			"runVerifierBatch",
			"currentCleanVerifier",
			"establishControlPoint",
			"backendFor",
		])
			expect({ name, bridge: name in bridge }).toEqual({ name, bridge: false });
		expect(typeof establishControlPoint).toBe("function");
	});
});

describe("C1 completion §B/§C: Q3 J history and progress, Q4 enrolled types (engine)", () => {
	const receiptsOf = (fx: Awaited<ReturnType<typeof fixture>>) =>
		new Map([...fx.memory.receipts.entries()].map(([at, row]) => [at, JSON.stringify(row)]));
	const seedProgress = (fx: Awaited<ReturnType<typeof fixture>>) => {
		const admission = fx.admission();
		fx.memory.progress.set(TENANT, {
			tenantId: TENANT,
			authorityEpoch: admission.authorityEpoch,
			lifecycleGeneration: admission.lifecycleGeneration,
			pass: 2,
			cursor: ref("folder", "f0"),
			changedInPass: true,
			hRevision: String(fx.memory.hRevision.get(TENANT)),
			clean: false,
		});
	};
	const expectKept = (
		fx: Awaited<ReturnType<typeof fixture>>,
		before: Map<string, string>,
		added: number,
	) => {
		const after = receiptsOf(fx);
		for (const [at, row] of before) expect(after.get(at)).toBe(row);
		expect(after.size).toBe(before.size + added);
	};

	test("Q3: readmit, rotation and release keep every J row unchanged and remove verifier progress", async () => {
		const fx = await fixture();
		await fx.activate();
		let before = receiptsOf(fx);
		seedProgress(fx);
		await publish(fx.store, policy2, "2");
		expect(
			await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("readmit"))),
		).toEqual({
			status: "inventory_incomplete",
		});
		expect(fx.memory.progress.has(TENANT)).toBe(false);
		expect(fx.admission()).toMatchObject({ receiptDigest: null, receiptBootstrapDigest: null });
		expectKept(fx, before, 0);
		before = receiptsOf(fx);
		seedProgress(fx);
		expect(
			await fx.run(() =>
				controlRotateAuthorityEpoch(
					fx.authority,
					{ ...fx.capture, authorityEpoch: "epoch-2" },
					TENANT,
				),
			),
		).toMatchObject({ status: "rotated" });
		expect(fx.memory.progress.has(TENANT)).toBe(false);
		expectKept(fx, before, 0);
		// Never re-keyed: every J row keeps the epoch it was written under.
		expect(
			[...fx.memory.receipts.values()].every(
				(row) => (row as { authorityEpoch: string }).authorityEpoch === EPOCH,
			),
		).toBe(true);
		const fy = await fixture();
		await fy.quarantine();
		fy.memory.putLink(TENANT, ref("workspace", "w1"), null, 1);
		before = receiptsOf(fy);
		expect(
			await fy.run(() => controlRelease(fy.authority, fy.capture, fy.request("release"))),
		).toMatchObject({
			status: "released",
		});
		expect(fy.memory.progress.has(TENANT)).toBe(false);
		expectKept(fy, before, 1);
	});

	test("Q3: a mismatched replay is a typed conflict that writes no new J and changes no admission", async () => {
		const fx = await fixture();
		await fx.activate();
		const before = receiptsOf(fx);
		const admission = JSON.stringify(fx.admission());
		const bob = { type: "user", id: "bob" } as unknown as typeof alice;
		fx.state.resolve = async (): Promise<LocalIdentityResolution | undefined> => {
			const local = localIdentity();
			return {
				...local,
				principal: {
					...local.principal,
					subject: bob,
					assignments: [{ ...operator, subject: bob }] as never,
					authorizationFacts: local.principal.authorizationFacts?.map((fact) => ({
						...fact,
						subject: bob,
					})),
				},
			} as LocalIdentityResolution;
		};
		expect(
			await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("activate", bob))),
		).toEqual({
			status: "conflict",
		});
		expectKept(fx, before, 0);
		expect(JSON.stringify(fx.admission())).toBe(admission);
	});

	test("Q4: enrollment persists the canonical captured types; invalid/duplicate/undeclared sets refuse; drift never rewrites them", async () => {
		const fx = await fixture();
		// A capture listing the same types in another order still persists the canonical sorted set.
		const unsorted = {
			...fx.capture,
			configuration: { ...configuration, types: ["workspace", "document", "folder"] },
		};
		expect(
			await fx.run(() => controlEnroll(fx.authority, unsorted, fx.request("e"))),
		).toMatchObject({
			status: "enrolled",
		});
		expect(fx.admission().enrolledTypes).toEqual(["document", "folder", "workspace"]);
		expect(Object.isFrozen(fx.admission().enrolledTypes)).toBe(true);
		for (const types of [["folder", "folder"], ["ghost"], []]) {
			const fy = await fixture();
			await refusal(
				controlEnroll(
					fy.authority,
					{ ...fy.capture, configuration: { ...configuration, types } },
					fy.request("e"),
				),
				"policy_incompatible",
			);
			expect(fy.admission()).toBeUndefined();
		}
		// Post-enrollment configuration drift (another configuration generation and type list): the
		// readmit rebinds the mutable tuple but never the enrolled authority set.
		await fx.run(() => controlInventoryBatch(fx.authority, fx.capture, TENANT));
		expect(
			await fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("a"))),
		).toMatchObject({
			status: "activated",
		});
		expect(fx.admission().inheritingTypes).toEqual(["document", "folder", "workspace"]);
		const drifted = {
			...fx.capture,
			configurationGeneration: `config-2#cmd-${configuration.digest}`,
			configuration: { ...configuration, types: ["folder", "workspace"] },
		};
		// sharing.inheritance/1: a deployment whose command types differ from the persisted enrolled
		// set cannot re-admit the tenant (it would activate the old set under the new definition).
		// Refused before any reset: the admission, its inheriting set and its tuple stay as they were.
		const before = fx.admission();
		await expect(
			fx.run(() => controlActivate(fx.authority, drifted, fx.request("r"))),
		).rejects.toMatchObject({ reason: "policy_incompatible" });
		expect(fx.admission()).toEqual(before);
		// The same types under a new configuration generation still readmit through the inventory.
		const regenerated = {
			...fx.capture,
			configurationGeneration: `config-2#cmd-${configuration.digest}`,
		};
		expect(
			await fx.run(() => controlActivate(fx.authority, regenerated, fx.request("r2"))),
		).toEqual({
			status: "inventory_incomplete",
		});
		await fx.run(() => controlInventoryBatch(fx.authority, regenerated, TENANT));
		expect(
			await fx.run(() => controlActivate(fx.authority, regenerated, fx.request("a2"))),
		).toMatchObject({
			status: "activated",
		});
		expect(fx.admission().inheritingTypes).toEqual(["document", "folder", "workspace"]);
		const drifted2 = regenerated;
		await fx.run(() =>
			controlRotateAuthorityEpoch(fx.authority, { ...drifted2, authorityEpoch: "epoch-2" }, TENANT),
		);
		expect(fx.admission()).toMatchObject({
			enrolledTypes: ["document", "folder", "workspace"],
			inheritingTypes: [],
		});
	});
});

describe("C1 RC1/RC3 corrections (engine)", () => {
	const confirmRead = (
		fx: Awaited<ReturnType<typeof fixture>>,
		predicate: Parameters<typeof controlConfirmReadCorruption>[3],
	) => fx.run(() => controlConfirmReadCorruption(fx.authority, fx.capture, TENANT, predicate));

	test("RC1 read-walk: only a still-absent start link of a still-physical row quarantines", async () => {
		const start = ref("workspace", "w1");
		// Physical absent (both absent after deletion): not a repeat.
		const fa = await fixture();
		await fa.activate();
		fa.state.physical = new Set();
		expect(await confirmRead(fa, { kind: "read-walk", start })).toEqual({ status: "not_corrupt" });
		expect(fa.admission()).toMatchObject({ state: "active" });
		expect(fa.trace).toContain("physical");
		// Physical present, link restored: not a repeat.
		const fb = await fixture();
		await fb.activate();
		fb.memory.putLink(TENANT, start, null, 0);
		expect(await confirmRead(fb, { kind: "read-walk", start })).toEqual({ status: "not_corrupt" });
		// Physical present, link still absent: the matching repeat quarantines (missing_row at start).
		const fc = await fixture();
		await fc.activate();
		expect(await confirmRead(fc, { kind: "read-walk", start })).toMatchObject({
			status: "quarantined",
		});
		expect(fc.admission()).toMatchObject({
			state: "quarantined",
			quarantine: { ref: start, reason: "missing_row" },
		});
	});

	test("RC1 link-present / physical-absent: neither read-origin predicate is a repeat (physical re-proof first)", async () => {
		const start = ref("workspace", "w1");
		const linkOf = (fx: Awaited<ReturnType<typeof fixture>>) =>
			fx.memory.links(TENANT).get(`workspace\u0000w1`);
		// read-walk: the start link is PRESENT (restored), the physical row is ABSENT.
		const walk = await fixture();
		await walk.activate();
		walk.memory.putLink(TENANT, start, null, 0);
		walk.state.physical = new Set();
		expect(linkOf(walk)).toBeDefined();
		expect(await confirmRead(walk, { kind: "read-walk", start })).toEqual({
			status: "not_corrupt",
		});
		expect(walk.trace).toContain("physical");
		expect(walk.admission()).toMatchObject({ state: "active" });
		// read-chain: the SAME invalid start link is retained (it would otherwise be the exact
		// matching predicate), but the physical row is ABSENT ⇒ no repeat.
		const chain = await fixture();
		await chain.activate();
		chain.memory.putLink(TENANT, ref("workspace", "w8"), null, 1);
		chain.memory.putLink(TENANT, start, ref("workspace", "w8"), 0);
		const graph = hierarchyTypeGraph(policy.resources);
		const recorded = await firstChainPredicate(
			graph,
			chain.admission().enrolledTypes,
			start,
			async (at) => chain.memory.links(TENANT).get(`${at.type}\u0000${at.id}`),
		);
		expect(recorded).toEqual({ reason: "edge_not_allowed", at: start });
		chain.state.physical = new Set();
		expect(linkOf(chain)).toBeDefined();
		expect(
			await confirmRead(chain, {
				kind: "read-chain",
				start,
				...(recorded as { reason: "edge_not_allowed"; at: typeof start }),
			}),
		).toEqual({ status: "not_corrupt" });
		expect(chain.trace).toContain("physical");
		expect(chain.admission()).toMatchObject({ state: "active" });
	});

	test("RC1 read-chain: only the exact recorded first predicate of a still-physical row quarantines", async () => {
		const start = ref("workspace", "w1");
		const graph = hierarchyTypeGraph(policy.resources);
		// The recorded predicate of w1 under w8 (workspace→workspace is no edge).
		const seed = async () => {
			const fx = await fixture();
			await fx.activate();
			fx.memory.putLink(TENANT, ref("workspace", "w8"), null, 1);
			fx.memory.putLink(TENANT, start, ref("workspace", "w8"), 0);
			return fx;
		};
		const fx = await seed();
		const recorded = await firstChainPredicate(
			graph,
			fx.admission().enrolledTypes,
			start,
			async (at) => fx.memory.links(TENANT).get(`${at.type}\u0000${at.id}`),
		);
		expect(recorded).toEqual({ reason: "edge_not_allowed", at: start });
		const predicate = {
			kind: "read-chain" as const,
			start,
			...(recorded as { reason: "edge_not_allowed"; at: typeof start }),
		};
		// Matching repeat: quarantines with the same finding.
		expect(await confirmRead(fx, predicate)).toMatchObject({ status: "quarantined" });
		expect(fx.admission()).toMatchObject({
			quarantine: { ref: start, reason: "edge_not_allowed" },
		});
		// Both absent after removal: not a repeat.
		const fa = await seed();
		fa.state.physical = new Set();
		fa.memory.links(TENANT).delete(`workspace\u0000w1`);
		expect(await confirmRead(fa, predicate)).toEqual({ status: "not_corrupt" });
		// Physical present but the START link is gone: a walk condition, never a matching chain.
		const fb = await seed();
		fb.memory.links(TENANT).delete(`workspace\u0000w1`);
		expect(await confirmRead(fb, predicate)).toEqual({ status: "not_corrupt" });
		// Changed predicate: the invalid edge replaced by a different invalidity (w1 a root whose
		// stored height is out of range).
		const fc = await seed();
		fc.memory.putLink(TENANT, start, null, 17);
		expect(
			await firstChainPredicate(graph, fc.admission().enrolledTypes, start, async (at) =>
				fc.memory.links(TENANT).get(`${at.type}\u0000${at.id}`),
			),
		).not.toEqual(recorded);
		expect(await confirmRead(fc, predicate)).toEqual({ status: "not_corrupt" });
		// Repaired chain: not a repeat.
		const fd = await seed();
		fd.memory.putLink(TENANT, start, null, 0);
		expect(await confirmRead(fd, predicate)).toEqual({ status: "not_corrupt" });
		for (const f of [fa, fb, fc, fd]) expect(f.admission()).toMatchObject({ state: "active" });
		// An undeclared/non-enrolled chain type is its own exact predicate.
		expect(
			await firstChainPredicate(graph, ["folder"], ref("folder", "f1"), async (at) =>
				at.type === "folder"
					? {
							type: "folder",
							id: "f1",
							parent: ref("workspace", "w1"),
							subtreeHeight: 0,
							linkRevision: "1",
						}
					: { type: "workspace", id: "w1", parent: null, subtreeHeight: 1, linkRevision: "1" },
			),
		).toEqual({ reason: "undeclared_type", at: ref("workspace", "w1") });
	});

	test("RC1 legacy/operator walk and heights confirmation keep their pre-existing semantics", async () => {
		// A legacy `walk` from a start with no link quarantines `missing_row` regardless of physical rows
		// (no physical re-proof on the operator path).
		const fx = await fixture();
		await fx.activate();
		fx.state.physical = new Set();
		expect(
			await fx.run(() =>
				controlConfirmCorruption(fx.authority, fx.capture, TENANT, {
					kind: "walk",
					start: ref("workspace", "nope"),
				}),
			),
		).toMatchObject({ status: "quarantined" });
		expect(fx.admission()).toMatchObject({ quarantine: { reason: "missing_row" } });
		expect(fx.trace).not.toContain("physical");
		// heights unchanged: a stale cache quarantines with its own reason.
		const fy = await fixture();
		await fy.activate();
		fy.memory.putLink(TENANT, ref("workspace", "w1"), null, 0);
		fy.memory.putLink(TENANT, ref("folder", "f1"), ref("workspace", "w1"), 0);
		expect(
			await fy.run(() =>
				controlConfirmCorruption(fy.authority, fy.capture, TENANT, {
					kind: "heights",
					start: ref("folder", "f1"),
				}),
			),
		).toMatchObject({ status: "quarantined" });
		expect(fy.admission()).toMatchObject({ quarantine: { reason: "height_below_child" } });
		expect(fy.trace).not.toContain("physical");
	});

	test("RC3 replay: a legitimate receipt replays exactly; a resultDigest mismatch is corrupt before any effect", async () => {
		const fx = await fixture();
		const enrolled = await fx.enroll();
		expect(
			await fx.run(() => controlEnroll(fx.authority, fx.capture, fx.request("enroll"))),
		).toEqual(enrolled);
		const [at, receipt] = [...fx.memory.receipts.entries()][0] as unknown as [
			string,
			Record<string, unknown>,
		];
		fx.memory.receipts.set(at, { ...receipt, resultDigest: `sha256:${"0".repeat(64)}` } as never);
		const admission = JSON.stringify(fx.admission());
		const traced = fx.trace.length;
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request("enroll")), "corrupt");
		expect(
			fx.trace.slice(traced).some((entry) => entry.startsWith("effect:") || entry === "J"),
		).toBe(false);
		expect(JSON.stringify(fx.admission())).toBe(admission);
		expect(fx.memory.receipts.size).toBe(1);
		// A digest mismatch is corrupt even where the other fields would otherwise be a conflict.
		fx.memory.receipts.set(at, {
			...receipt,
			actorDigest: `sha256:${"1".repeat(64)}`,
			resultDigest: `sha256:${"0".repeat(64)}`,
		} as never);
		await refusal(controlEnroll(fx.authority, fx.capture, fx.request("enroll")), "corrupt");
	});
});

test("the bootstrap-authorized scan binds its continuation to the candidate and membership revision", async () => {
	const fx = await fixture();
	await fx.activate();
	fx.memory.state.memberships.push({
		prefix: "folder",
		resourceId: "f1",
		subjectType: "user",
		subjectId: "recipient",
		role: "reader",
	});
	const configs = Object.fromEntries(
		TYPES.map((type) => {
			const { adapter, ...config } = sharingConfig(type, {});
			return [type, config];
		}),
	);
	const scan = (candidatePolicy: typeof policy, cursor?: string) =>
		fx.run(() =>
			bridgeModule.previewPublishReadmission(fx.authority, fx.capture, TENANT, alice, {
				candidatePolicy,
				candidateConfig: configs,
				limit: 1,
				...(cursor ? { cursor } : {}),
			}),
		);
	const first = await scan(policy);
	if (!("nextCursor" in first) || !first.nextCursor) throw new Error("Missing first page");
	expect(await scan(policy, first.nextCursor)).toMatchObject({ status: "readmit_eligible" });
	await expect(scan(policy2, first.nextCursor)).rejects.toMatchObject({ code: "INVALID_CURSOR" });
	fx.memory.admissions.set(TENANT, { ...fx.admission(), membershipRevision: "100" });
	await expect(scan(policy, first.nextCursor)).rejects.toMatchObject({ code: "INVALID_CURSOR" });
	expect(await scan(policy2)).toMatchObject({ blocking: [{ role: "reader", expired: false }] });
});

test("an inheriting custom role binds its template even when the effective rules match", async () => {
	const fx = await fixture();
	const identity = await fx.authority.readPolicyIdentity(TENANT);
	const compiled = definePolicy({
		...policy,
		roles: { ...policy.roles, "rolebook.custom.folder.special": roles.folder_reader },
	});
	const record = (template: string) =>
		authoritySemantics(
			{
				policy: compiled,
				inheritingTypes: ["folder"],
				relations: families,
				configurations: (type) => sharingConfig(type, {}) as never,
				customRoleViews: [
					{ resourceType: "folder", name: "custom:special", template, status: "available" },
				],
			},
			identity,
		);
	expect(record("reader").semanticsDigest).not.toBe(record("viewer").semanticsDigest);
});

test("an active pre-upgrade tenant stays available and establishes its first baseline after a generation change", async () => {
	const fx = await fixture();
	await fx.activate();
	const prior = fx.admission();
	fx.memory.admissions.set(TENANT, {
		...prior,
		lastAdmittedLifecycleGeneration: null,
		lastAdmittedReceiptDigest: null,
	});
	const unchanged = fx.admission();
	fx.memory.state.memberships.push({
		prefix: "folder",
		resourceId: "f1",
		subjectType: "user",
		subjectId: "alice",
		role: "reader",
	});
	await expect(
		fx.run(() => controlActivate(fx.authority, fx.capture, fx.request("unchanged"))),
	).rejects.toMatchObject({ reason: "lifecycle_mismatch" });
	expect(fx.admission()).toEqual(unchanged);
	const scan = () =>
		fx.run(() =>
			bridgeModule.previewPublishReadmission(fx.authority, fx.capture, TENANT, alice, {
				candidatePolicy: policy,
			}),
		);
	expect(await scan()).toMatchObject({ status: "blocked", blocking: [{ role: "reader" }] });
	fx.memory.state.memberships.length = 0;
	expect(await scan()).toMatchObject({ status: "baseline_missing", blocking: [] });
	const capture = {
		...fx.capture,
		configurationGeneration: `config-2#cmd-${configuration.digest}`,
	};
	const activate = (key: string) =>
		fx.run(() => controlActivate(fx.authority, capture, fx.request(key)));
	expect(await activate("upgrade-start")).toMatchObject({ status: "inventory_incomplete" });
	expect(await fx.run(() => controlInventoryBatch(fx.authority, capture, TENANT))).toEqual({
		status: "complete",
	});
	expect(await activate("upgrade-complete")).toMatchObject({ status: "activated" });
	expect(fx.admission().lastAdmittedReceiptDigest).toBe(fx.admission().receiptDigest);
	expect(fx.admission().receiptDigest).not.toBe(prior.receiptDigest);
});

test("authority projection canonicalizes optional fields, duplicate types and tied prefixes", async () => {
	const fx = await fixture();
	const identity = await fx.authority.readPolicyIdentity(TENANT);
	const relations = TYPES.map((resourceType) => ({ resourceType, sharingTablePrefix: "shared" }));
	const input = {
		policy,
		relations,
		inheritingTypes: TYPES,
		configurations: (type: string) => sharingConfig(type, {}) as never,
	};
	const expected = authoritySemantics(input, identity);
	expect(
		authoritySemantics(
			{
				...input,
				inheritingTypes: [...TYPES, ...TYPES],
				relations: [...relations].reverse(),
				configurations: (type) => {
					const config = sharingConfig(type, {});
					return { ...config, management: { ...config.management, inspect: undefined } } as never;
				},
			},
			identity,
		),
	).toEqual(expected);
});

test("store and control activation persist the same effective authority", async () => {
	const control = await fixture();
	await control.activate();
	const store = await fixture();
	await store.enroll();
	const runtime = await store.authority.buildRuntime(TENANT, NOW);
	const hierarchy = bridgeModule.hierarchyReadRuntime(runtime.runtime.access);
	if (!hierarchy) throw new Error("Missing hierarchy runtime");
	const input = {
		tenantId: TENANT,
		authorityEpoch: EPOCH,
		configurationGeneration,
		policy: runtime.runtime.access.policy,
		graph: hierarchy.graph,
		relations: families,
		inheritingTypes: TYPES,
		configurations: hierarchy.configurations,
		customRoleViews: runtime.customRoleViews ?? [],
		expectedPolicy: runtime.expectedPolicy,
	};
	const provider = {
		status: "resolved" as const,
		readTenantIdentity: () => store.authority.readPolicyIdentity(TENANT),
	};
	expect(
		await bridgeModule.runInventoryBatch(
			{ ...store.memory.session, unplacedResource: store.authority.unplacedResource },
			input,
			provider,
		),
	).toMatchObject({ status: "complete" });
	expect(
		await bridgeModule.activateHierarchyTenant(
			{ ...store.memory.session, unplacedResource: store.authority.unplacedResource },
			input,
			provider,
			{
				descriptorDigest: DIGEST,
				lockAndProve: async () => {},
			},
		),
	).toMatchObject({ status: "activated" });
	const row = (fx: typeof store) =>
		fx.memory.session.readAuthoritySemantics(TENANT, fx.admission().lifecycleGeneration);
	const expected = await row(control);
	expect(expected?.semantics_digest).toMatch(/^sha256:/);
	expect((await row(store))?.semantics_digest).toBe(expected?.semantics_digest);
});

test("readmission rejects malformed positions, missing candidate resources and prototype keys", async () => {
	const fx = await fixture();
	await fx.activate();
	const scan = (
		authority: HierarchyControlAuthority,
		input: bridgeModule.ReadmissionPreviewInput,
	) =>
		fx.run(() =>
			bridgeModule.previewPublishReadmission(authority, fx.capture, TENANT, alice, input),
		);
	const config = Object.fromEntries(
		TYPES.map((type) => {
			const { adapter, ...config } = sharingConfig(type, {});
			return [
				type,
				{
					...config,
					inheritance: undefined,
					management: { ...config.management, inspect: undefined },
				},
			];
		}),
	);
	expect(
		await scan(fx.authority, { candidatePolicy: policy, candidateConfig: config as never }),
	).toMatchObject({ status: "readmit_eligible" });
	for (const type of ["constructor", "toString", "__proto__"])
		await expect(
			scan(fx.authority, {
				candidatePolicy: policy,
				candidateConfig: { ...config, [type]: config.folder } as never,
			}),
		).rejects.toMatchObject({ reason: "policy_incompatible" });
	const { folder, ...missing } = config;
	await expect(
		scan(fx.authority, { candidatePolicy: policy, candidateConfig: missing as never }),
	).rejects.toMatchObject({ reason: "policy_incompatible" });
	const position = { relation: 0, after: null, at: NOW, blocked: false };
	for (const payload of [
		"{",
		"[]",
		"null",
		...[
			{ ...position, relation: -1 },
			{ ...position, relation: families.length },
			{ ...position, relation: 0.5 },
			{ ...position, blocked: 0 },
			{ ...position, at: "invalid" },
			{ ...position, after: {} },
			{ ...position, after: { resourceId: "", subjectType: "user", subjectId: "a" } },
			{ ...position, extra: true },
		].map((value) => JSON.stringify(value)),
	]) {
		const authority = {
			...fx.authority,
			async buildRuntime(...args: Parameters<typeof fx.authority.buildRuntime>) {
				const build = await fx.authority.buildRuntime(...args);
				return { ...build, readmissionCursors: { seal: () => "", unseal: () => payload } };
			},
		};
		await expect(
			scan(authority, { candidatePolicy: policy, cursor: "sealed" }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
	}
});

test("the readmission scan classifies grants reaching a newly opted-in candidate type", async () => {
	const fx = await fixture();
	await fx.activate();
	const prior = {
		...fx.admission(),
		enrolledTypes: ["workspace", "folder"],
		inheritingTypes: ["workspace", "folder"],
	};
	fx.memory.admissions.set(TENANT, prior);
	fx.memory.state.memberships.push({
		prefix: "folder",
		resourceId: "f1",
		subjectType: "user",
		subjectId: "alice",
		role: "reader",
	});
	const build = await fx.authority.buildRuntime(TENANT, NOW);
	const adapter = build.runtime.access.resources.document?.adapter;
	if (!adapter) throw new Error("Missing registered document adapter");
	bridgeModule.registerHierarchyReadEntry(adapter, {
		read: async () => ({ kind: "flat" }),
		claimStorage: () => {},
		storageClaimable: () => true,
		storageToken: () => adapter,
	});
	const config = Object.fromEntries(
		TYPES.map((type) => {
			const { adapter, ...config } = sharingConfig(type, {});
			return [type, { ...config, ...(type === "document" ? { inheritance: "ancestors" } : {}) }];
		}),
	);
	const scan = (optIn: boolean) =>
		fx.run(() =>
			bridgeModule.previewPublishReadmission(fx.authority, fx.capture, TENANT, alice, {
				candidatePolicy: policy2,
				...(optIn ? { candidateConfig: config as never } : {}),
			}),
		);
	expect(await scan(false)).toMatchObject({ blocking: [] });
	expect(await scan(true)).toMatchObject({ status: "blocked", blocking: [{ role: "reader" }] });
});

test("inconsistent receipt links are corrupt and malformed receipt preimages cannot authenticate a baseline", async () => {
	const fx = await fixture();
	await fx.activate();
	const admission = fx.admission();
	const scan = (authority = fx.authority) =>
		fx.run(() =>
			bridgeModule.previewPublishReadmission(authority, fx.capture, TENANT, alice, {
				candidatePolicy: policy,
			}),
		);
	for (const link of [
		{ lastAdmittedLifecycleGeneration: null },
		{ lastAdmittedLifecycleGeneration: "0" },
		{ lastAdmittedReceiptDigest: null },
		{ lastAdmittedReceiptDigest: "bad" },
	]) {
		fx.memory.admissions.set(TENANT, { ...admission, ...link });
		await expect(scan()).rejects.toMatchObject({ reason: "corrupt" });
	}
	for (const text of ["{", "null", "[]", "false"]) {
		const digest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
		fx.memory.admissions.set(TENANT, {
			...admission,
			receiptDigest: digest,
			lastAdmittedReceiptDigest: digest,
		});
		const row = await fx.memory.session.readAuthoritySemantics(
			TENANT,
			admission.lifecycleGeneration,
		);
		if (!row) throw new Error("Missing prior record");
		expect(
			await scan({
				...fx.authority,
				session: {
					...fx.memory.session,
					readAuthoritySemantics: async () => ({
						...row,
						receipt_digest: digest,
						receipt_preimage_json: text,
					}),
				},
			}),
		).toMatchObject({ status: "baseline_missing" });
	}
});

test("adoption snapshots bounded placements and authorizes before disclosing resource state", async () => {
	const fx = await fixture();
	const control = await import("../src/hierarchy-control.js");
	const root = { resource: ref("workspace", "w"), parent: null };
	const child = { resource: ref("folder", "f"), parent: root.resource };
	fx.memory.putResource(TENANT, root.resource);
	fx.memory.putResource(TENANT, child.resource);
	const reads: PropertyKey[] = [];
	const sharedRoot = new Proxy(root.resource, {
		getOwnPropertyDescriptor(target, key) {
			reads.push(key);
			return Reflect.getOwnPropertyDescriptor(target, key);
		},
	});
	const captured = control.snapshotPlacements([
		{ ...child, parent: sharedRoot },
		{ resource: sharedRoot, parent: null },
	]);
	expect(reads).toEqual(["type", "id"]);
	expect(captured).toEqual([child, root]);
	const batch = { ...fx.request("batch"), placements: [child, root] };
	await refusal(control.controlAdoptBatch(fx.authority, fx.capture, batch), "policy_incompatible");
	await refusal(controlEnroll(fx.authority, fx.capture, fx.request(), true), "policy_incompatible");
	for (const invalid of [
		[],
		new Array(101),
		{},
		[root, root],
		[{ ...child, parent: { type: "workspace", id: "", tenant: "other" } }],
		new Array(1),
	])
		expect(() => control.snapshotPlacements(invalid)).toThrow();
	const capture = {
		...fx.capture,
		configuration: {
			...fx.capture.configuration,
			commands: {
				...fx.capture.configuration.commands,
				bootstrap: {
					type: "tenant_admin",
					actions: { ...commandsInput.bootstrap.actions, adoption: "tenant_admin:adopt" },
				},
			},
		},
	};
	await refusal(
		controlEnroll(
			{ ...fx.authority, uninitializedResource: undefined as never },
			capture,
			fx.request(),
			true,
		),
		"profile_mismatch",
	);
	await refusal(
		control.controlAdoptBatch(
			{ ...fx.authority, lockInitializedResource: undefined as never },
			capture,
			batch,
		),
		"profile_mismatch",
	);
	expect(
		await fx.run(() => controlEnroll(fx.authority, capture, fx.request(), true)),
	).toMatchObject({ status: "enrolled" });
	await refusal(
		controlActivate(
			{ ...fx.authority, unplacedResource: undefined as never },
			capture,
			fx.request("missing-port"),
		),
		"profile_mismatch",
	);
	const placeChild = () =>
		fx.run(() =>
			control.controlAdoptBatch(fx.authority, capture, { ...batch, placements: [child] }),
		);
	expect(await placeChild()).toEqual({ status: "conflict" });
	const document = ref("document", "d");
	fx.memory.putResource(TENANT, document);
	fx.memory.putLink(TENANT, child.resource, root.resource);
	await refusal(
		control.controlAdoptBatch(fx.authority, capture, {
			...batch,
			placements: [{ resource: document, parent: child.resource }],
		}),
		"corrupt",
	);
	fx.memory.links(TENANT).clear();
	// A compatible policy publication during the maintenance window must not strand unplaced rows.
	await publish(fx.store, policy2, "2");
	const adopted = await fx.run(() => control.controlAdoptBatch(fx.authority, capture, batch));
	expect(adopted).toMatchObject({ status: "adopted" });
	expect(
		await fx.run(() =>
			control.controlAdoptBatch(fx.authority, capture, { ...batch, placements: [root, child] }),
		),
	).toEqual(adopted);
	expect(
		await fx.run(() =>
			control.controlAdoptBatch(fx.authority, capture, {
				...batch,
				idempotencyKey: "cycle",
				placements: [{ resource: child.resource, parent: child.resource }],
			}),
		),
	).toEqual({ status: "conflict" });
});
