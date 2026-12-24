import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalPolicyJson, definePolicy, type PolicyRule } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createSharing,
	createVersionedSharing,
	defineSharing,
	MAX_POLICY_COUNTER,
	MAX_POLICY_DOCUMENT_BYTES,
	PolicyAdministrationError,
	PolicyStoreError,
	PolicyUnavailableError,
	type StoredPolicyVersion,
	policyDigest as sharingDigest,
} from "../src/index.js";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	invitationKey,
	invitee,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const actor = owner;

function digestOf(version: "contract-v1" | "contract-v2"): string {
	return sharingDigest(contractPolicy(version));
}

describe("policy versions", () => {
	test("digest is stable and excludes the label", () => {
		const labeled = contractPolicy("contract-v1");
		const renamed = definePolicy({
			version: "other-label",
			resources: labeled.resources,
			roles: labeled.roles,
		} as never);
		expect(sharingDigest(labeled)).toBe(sharingDigest(renamed));
		expect(sharingDigest(labeled)).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(canonicalPolicyJson(labeled)).toBe(canonicalPolicyJson(renamed));
	});

	test("an empty store activates the seed as generation 1", async () => {
		const lab = await createPolicyLab();
		expect(lab.sharing.current()).toMatchObject({
			generation: "1",
			digest: digestOf("contract-v1"),
			label: "contract-v1",
			seedMatchesActive: true,
		});
		const activations = await lab.inner.listActivations({ limit: 10 });
		expect(activations.activations.map((activation) => activation.generation)).toEqual(["1"]);
	});

	test("require-active refuses an empty store", async () => {
		await expect(createPolicyLab({ seed: "require-active" })).rejects.toMatchObject({
			code: "NO_ACTIVE_POLICY",
		});
	});

	test("two instances seeding concurrently converge on one generation", async () => {
		const store = createMemoryPolicyStore();
		const adapter = createMemorySharingAdapter({ fencePolicy: store.fence });
		const policy = contractPolicy("contract-v1");
		const definition = defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter,
				},
			},
		});
		let ids = 0;
		const options = {
			definition,
			identity: {
				resolvePrincipal: async () => {
					throw new Error("unused");
				},
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: {
				issue: () => ({ secret: "s", digest: "d" }),
				digest: () => "d",
			},
			clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
			ids: { next: () => `seed-${++ids}` },
			policyStore: store,
			monotonicNow: () => 0,
		};
		const [left, right] = await Promise.all([
			createVersionedSharing(options),
			createVersionedSharing(options),
		]);
		expect(left.current().generation).toBe("1");
		expect(right.current().generation).toBe("1");
		expect(left.current().digest).toBe(right.current().digest);
		expect((await store.listActivations({ limit: 10 })).activations).toHaveLength(1);
	});

	test("a tampered stored document is refused at start and at publish", async () => {
		const lab = await createPolicyLab();
		const digest = lab.sharing.current().digest;
		lab.hooks.readVersion = async (input) => {
			const stored = await lab.inner.readVersion(input);
			if (!stored || stored.digest !== digest) return stored;
			return { ...stored, document: '{"resources":{},"roles":{}}' };
		};
		await expect(lab.open()).rejects.toMatchObject({ code: "ACTIVE_VERSION_INVALID" });
		const published = await lab.sharing.policies.publish({
			digest,
			expectedGeneration: "1",
			actor,
		});
		expect(published).toMatchObject({ ok: false, code: "VERSION_CORRUPT" });
		expect(lab.sharing.current().generation).toBe("1");
	});

	test("saveDraft refuses invalid, oversized, reserved and incompatible policies", async () => {
		const lab = await createPolicyLab();
		const policies = lab.sharing.policies;
		const invalid = await policies.saveDraft({
			policy: { resources: {}, roles: {} } as never,
			actor,
		});
		expect(invalid).toMatchObject({ ok: false, code: "POLICY_INVALID" });
		const typed = JSON.parse(
			readFileSync(
				new URL("../../../verification/acceptance/reduced.json", import.meta.url),
				"utf8",
			),
		).policy;
		// Its numeric `version` is no label either, so name one to reach the policy itself.
		expect(await policies.saveDraft({ policy: typed, label: "typed", actor })).toMatchObject({
			ok: false,
			code: "POLICY_INVALID",
		});
		expect(() => defineSharing({ policy: typed, resources: {} })).toThrow(
			"Invalid Rolebook policy",
		);
		const filler = "x".repeat(512);
		const rules: PolicyRule[] = Array.from({ length: 256 }, () => ({
			effect: "allow" as const,
			permission: "project:read",
			where: { fact: "subject.id" as const, operator: "equals" as const, value: filler },
		}));
		const roles: Record<string, { scope: string; rules: readonly PolicyRule[] }> = {
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
			project_editor: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
			project_viewer: {
				scope: "project",
				rules: [{ effect: "allow", permission: "project:read" }],
			},
		};
		for (let index = 0; index < 8; index += 1) roles[`bulk${index}`] = { scope: "project", rules };
		const oversizedPolicy = definePolicy({
			resources: contractPolicy("contract-v1").resources,
			roles,
		} as never);
		expect(Buffer.byteLength(canonicalPolicyJson(oversizedPolicy), "utf8")).toBeGreaterThan(
			MAX_POLICY_DOCUMENT_BYTES,
		);
		const oversized = await policies.saveDraft({ policy: oversizedPolicy, actor });
		expect(oversized).toMatchObject({ ok: false, code: "POLICY_TOO_LARGE" });
		const reserved = await policies.saveDraft({
			policy: definePolicy({
				resources: contractPolicy("contract-v1").resources,
				roles: {
					...contractPolicy("contract-v1").roles,
					"rolebook.custom.project.extra": {
						scope: "project",
						rules: [{ effect: "allow", permission: "project:read" }],
					},
				},
			}),
			actor,
		});
		expect(reserved).toMatchObject({ ok: false, code: "RESERVED_ROLE_NAME" });
		const base = contractPolicy("contract-v1");
		const { project_viewer: _omitted, ...withoutViewer } = base.roles;
		const incompatible = await policies.saveDraft({
			policy: definePolicy({ resources: base.resources, roles: withoutViewer } as never),
			actor,
		});
		expect(incompatible).toMatchObject({ ok: false, code: "DEFINITION_INCOMPATIBLE" });
	});

	test("saveDraft of the same content returns EXISTS", async () => {
		const lab = await createPolicyLab();
		const policy = contractPolicy("contract-v2");
		const first = await lab.sharing.policies.saveDraft({ policy, actor });
		const second = await lab.sharing.policies.saveDraft({ policy, actor });
		expect(first).toMatchObject({ ok: true, code: "SAVED" });
		expect(second).toMatchObject({
			ok: true,
			code: "EXISTS",
			digest: first.ok ? first.digest : "",
		});
	});

	test("publish is a compare-and-swap on the generation", async () => {
		const lab = await createPolicyLab();
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		const stale = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "0",
			actor,
		});
		expect(stale).toMatchObject({
			ok: false,
			code: "GENERATION_CONFLICT",
			activeGeneration: "1",
		});
		expect(lab.sharing.current().generation).toBe("1");
		const published = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "1",
			actor,
		});
		expect(published).toMatchObject({ ok: true, code: "ACTIVATED", generation: "2" });
		expect(lab.sharing.current()).toMatchObject({ generation: "2", digest: saved.digest });
	});

	test("publish of the active digest is ALREADY_ACTIVE", async () => {
		const lab = await createPolicyLab();
		const result = await lab.sharing.policies.publish({
			digest: lab.sharing.current().digest,
			expectedGeneration: "1",
			actor,
		});
		expect(result).toMatchObject({ ok: false, code: "ALREADY_ACTIVE", activeGeneration: "1" });
	});

	test("an operation pins one runtime even when a swap happens mid-call", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const v1 = `${lab.sharing.current().generation}:${lab.sharing.current().digest}`;
		let release: () => void = () => undefined;
		lab.principalWait = new Promise((resolve) => {
			release = resolve;
		});
		const pending = lab.tenant(viewer).authorize({
			resource: projectRef,
			action: "comment",
		});
		while (!lab.principalEntered) await Promise.resolve();
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "1",
			actor,
		});
		release();
		const decision = await pending;
		expect(decision.allowed).toBe(true);
		expect(decision.decision?.policyVersion).toBe(v1);
		const next = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		expect(next.allowed).toBe(false);
		expect(next.decision?.policyVersion).toBe(
			`${lab.sharing.current().generation}:${saved.digest}`,
		);
	});

	test("concurrent operations share one pointer refresh", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.advance(1_000);
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = lab.hooks.readActivePointer;
		let held = false;
		lab.hooks.readActivePointer = async () => {
			if (!held) {
				held = true;
				await gate;
			}
			return original?.() ?? lab.inner.readActivePointer();
		};
		const before = lab.counts.readActivePointer ?? 0;
		const first = lab.tenant().authorize({ resource: projectRef, action: "read" });
		const second = lab.tenant().authorize({ resource: projectRef, action: "read" });
		await Promise.resolve();
		release();
		await Promise.all([first, second]);
		expect((lab.counts.readActivePointer ?? 0) - before).toBe(1);
	});

	test("reads use the previous generation only within refreshIntervalMs", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({ policy: contractPolicy("contract-v2"), actor });
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor });
		const during = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		expect(during.allowed).toBe(true);
		expect(during.decision?.policyVersion?.startsWith("1:")).toBe(true);
		lab.advance(1_000);
		const after = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		expect(after.allowed).toBe(false);
		expect(after.decision?.policyVersion).toBe(`2:${saved.digest}`);
	});

	test("an unreachable store fails closed after maxStalenessMs", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.advance(5_001);
		lab.inner.failWith(new Error("store down"));
		const reads = lab.adapterReads;
		await expect(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toBeInstanceOf(PolicyUnavailableError);
		const executed = await lab.tenant().execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "viewer",
			idempotencyKey: "unreachable",
		});
		expect(executed).toEqual({ ok: false, code: "POLICY_UNAVAILABLE" });
		expect(lab.adapterReads).toBe(reads);
	});

	test("an unfenced adapter refuses to start", async () => {
		const store = createMemoryPolicyStore();
		const adapter = createMemorySharingAdapter();
		await expect(
			createVersionedSharing({
				definition: defineSharing({
					policy: contractPolicy("contract-v1"),
					resources: {
						project: {
							memberRoles: { editor: "project_editor", viewer: "project_viewer" },
							ownershipRole: "project_owner",
							actions: { read: "project:read" },
							management: {
								members: "project:manage_members",
								invitations: "project:manage_invitations",
								ownership: "project:transfer_ownership",
							},
							adapter,
						},
					},
				}),
				identity: {
					resolvePrincipal: async () => {
						throw new Error("unused");
					},
					matchesInvitationRecipient: async () => false,
				},
				invitationTokens: { issue: () => ({ secret: "s", digest: "d" }), digest: () => "d" },
				clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
				ids: { next: () => "id" },
				policyStore: store,
				monotonicNow: () => 0,
			}),
		).rejects.toMatchObject({ code: "ADAPTER_NOT_FENCED" });
	});

	test("option bounds are enforced", async () => {
		const base = {
			definition: defineSharing({
				policy: contractPolicy("contract-v1"),
				resources: {
					project: {
						memberRoles: { editor: "project_editor", viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter: createMemorySharingAdapter({
							fencePolicy: createMemoryPolicyStore().fence,
						}),
					},
				},
			}),
			identity: {
				resolvePrincipal: async () => {
					throw new Error("unused");
				},
				matchesInvitationRecipient: async () => false,
			},
			invitationTokens: { issue: () => ({ secret: "s", digest: "d" }), digest: () => "d" },
			clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
			ids: { next: () => "id" },
			monotonicNow: () => 0,
		};
		const cases = [
			{ refreshIntervalMs: 99 },
			{ refreshIntervalMs: 60_001 },
			{ refreshIntervalMs: 1.5 },
			{ maxStalenessMs: 300_001 },
			{ maxStalenessMs: 1.5 },
			{ tenantCacheSize: 0 },
			{ tenantCacheSize: 65_537 },
			{ seed: "nope" as "activate-if-empty" },
			{ requiredPolicyRoles: ["Not A Role"] },
			{ requiredPolicyRoles: Array.from({ length: 129 }, (_, index) => `role${index}`) },
			{ monotonicNow: "nope" as unknown as () => number },
			{ onSeedDrift: "nope" as unknown as () => void },
			{ policyStore: undefined },
		];
		for (const extra of cases) {
			const store = createMemoryPolicyStore();
			await expect(
				createVersionedSharing({
					...base,
					policyStore: store,
					...extra,
					definition: defineSharing({
						policy: contractPolicy("contract-v1"),
						resources: {
							project: {
								...base.definition.resources.project,
								adapter: createMemorySharingAdapter({ fencePolicy: store.fence }),
							},
						},
					}),
				} as Parameters<typeof createVersionedSharing>[0]),
			).rejects.toMatchObject({ name: "PolicyStoreError", code: "INVALID_OPTIONS" });
		}
		expect(PolicyStoreError).toBeDefined();
	});

	test("plain createSharing sends no expectedPolicy and reports no policyVersion", async () => {
		const adapter = createMemorySharingAdapter({
			clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
		});
		adapter.seed({
			tenantId: "tenant_a",
			resourceId: "project_1",
			resource: (await import("@rolebook/core")).trustedResource(projectRef),
			owner,
		});
		const seen: unknown[] = [];
		const watched = {
			...adapter,
			async applyMutation(input: Parameters<typeof adapter.applyMutation>[0]) {
				seen.push(input.expectedPolicy);
				return adapter.applyMutation(input);
			},
		};
		const sharing = createSharing({
			definition: defineSharing({
				policy: definePolicy({
					resources: {
						project: {
							actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
						},
					},
					roles: {
						project_owner: {
							scope: "project",
							rules: [
								{ effect: "allow", permission: "project:manage_members" },
								{ effect: "allow", permission: "project:manage_invitations" },
								{ effect: "allow", permission: "project:transfer_ownership" },
								{ effect: "allow", permission: "project:read" },
							],
						},
						project_editor: {
							scope: "project",
							rules: [{ effect: "allow", permission: "project:read" }],
						},
						project_viewer: {
							scope: "project",
							rules: [{ effect: "allow", permission: "project:read" }],
						},
					},
				}),
				resources: {
					project: {
						memberRoles: { editor: "project_editor", viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter: watched,
					},
				},
			}),
			identity: {
				async resolvePrincipal({ tenantId, subject }) {
					return {
						eligible: true,
						subject,
						tenantScope: { type: "workspace", id: tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: {
				issue: () => ({ secret: "secret", digest: "digest" }),
				digest: () => "digest",
			},
			clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
			ids: { next: () => "plain-id" },
		});
		const granted = await sharing.forTenant({ tenantId: "tenant_a", actor: owner }).execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "viewer",
			idempotencyKey: "plain-grant",
		});
		expect(granted.ok).toBe(true);
		if (granted.ok) expect(granted.policyVersion).toBeUndefined();
		expect(seen).toEqual([undefined]);
		const decision = await sharing
			.forTenant({ tenantId: "tenant_a", actor: editor })
			.authorize({ resource: projectRef, action: "read" });
		expect(decision.decision?.policyVersion).toBeUndefined();
	});

	test("plain createSharing answers ROLE_NOT_ALLOWED for a custom label", async () => {
		const adapter = createMemorySharingAdapter();
		adapter.seed({
			tenantId: "tenant_a",
			resourceId: "project_1",
			resource: (await import("@rolebook/core")).trustedResource(projectRef),
			owner,
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy: contractPolicy("contract-v1"),
				resources: {
					project: {
						memberRoles: { editor: "project_editor", viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter,
					},
				},
			}),
			identity: {
				async resolvePrincipal({ tenantId, subject }) {
					return {
						eligible: true,
						subject,
						tenantScope: { type: "workspace", id: tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: {
				issue: () => ({ secret: "secret", digest: "digest" }),
				digest: () => "digest",
			},
			ids: { next: () => "custom-label" },
		});
		const granted = await sharing.forTenant({ tenantId: "tenant_a", actor: owner }).execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "custom:commenter",
			idempotencyKey: "custom-label",
		});
		expect(granted).toMatchObject({ ok: false, code: "ROLE_NOT_ALLOWED" });
	});
});

describe("policy store invariants", () => {
	const now = new Date("2025-01-01T00:00:00.000Z");
	const audit = (
		id: string,
		action:
			| "policy.version_saved"
			| "policy.activated"
			| "custom_role.defined"
			| "custom_role.deleted",
	) => Object.freeze({ id, action, actor, occurredAt: now });

	function version(digest = `sha256:${"ab".repeat(32)}`, document = '{"resources":{},"roles":{}}') {
		return Object.freeze({
			digest,
			document,
			createdAt: now,
			createdBy: actor,
		}) satisfies StoredPolicyVersion;
	}

	test("S1 generations increase by exactly one", async () => {
		const store = createMemoryPolicyStore();
		const first = version(`sha256:${"aa".repeat(32)}`);
		const second = version(`sha256:${"bb".repeat(32)}`);
		expect(
			await store.saveVersion({ version: first, audit: audit("s1", "policy.version_saved") }),
		).toBe("saved");
		expect(
			await store.saveVersion({ version: second, audit: audit("s1b", "policy.version_saved") }),
		).toBe("saved");
		const one = await store.activate({
			digest: first.digest,
			expectedGeneration: "0",
			activatedAt: now,
			activatedBy: actor,
			audit: audit("a1", "policy.activated"),
		});
		const two = await store.activate({
			digest: second.digest,
			expectedGeneration: "1",
			activatedAt: now,
			activatedBy: actor,
			audit: audit("a2", "policy.activated"),
		});
		expect(one).toMatchObject({ status: "activated", generation: "1" });
		expect(two).toMatchObject({ status: "activated", generation: "2" });
		expect(BigInt(two.status === "activated" ? two.generation : "0") - 1n).toBe(1n);
	});

	test("S2 activate precedence is conflict, already_active, not_found, exhausted", async () => {
		const store = createMemoryPolicyStore();
		const stored = version();
		await store.saveVersion({ version: stored, audit: audit("s2", "policy.version_saved") });
		expect(
			await store.activate({
				digest: stored.digest,
				expectedGeneration: "9",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("c", "policy.activated"),
			}),
		).toMatchObject({ status: "conflict", generation: "0" });
		expect(
			await store.activate({
				digest: stored.digest,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("d", "policy.activated"),
			}),
		).toMatchObject({ status: "activated", generation: "1" });
		expect(
			await store.activate({
				digest: stored.digest,
				expectedGeneration: "1",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("e", "policy.activated"),
			}),
		).toMatchObject({ status: "already_active", generation: "1" });
		expect(
			await store.activate({
				digest: `sha256:${"cd".repeat(32)}`,
				expectedGeneration: "1",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("f", "policy.activated"),
			}),
		).toEqual({ status: "not_found" });
		store.setCounters({ generation: MAX_POLICY_COUNTER.toString() });
		await store.saveVersion({
			version: version(`sha256:${"ef".repeat(32)}`, "{}"),
			audit: audit("g", "policy.version_saved"),
		});
		expect(
			await store.activate({
				digest: `sha256:${"ef".repeat(32)}`,
				expectedGeneration: MAX_POLICY_COUNTER.toString(),
				activatedAt: now,
				activatedBy: actor,
				audit: audit("h", "policy.activated"),
			}),
		).toEqual({ status: "exhausted" });
		expect((await store.readActivePointer()).generation).toBe(MAX_POLICY_COUNTER.toString());
	});

	test("S3 versions are immutable", async () => {
		const store = createMemoryPolicyStore();
		const stored = version();
		expect(
			await store.saveVersion({ version: stored, audit: audit("i", "policy.version_saved") }),
		).toBe("saved");
		expect(
			await store.saveVersion({
				version: { ...stored, document: "{}" },
				audit: audit("j", "policy.version_saved"),
			}),
		).toBe("exists");
		expect((await store.readVersion({ digest: stored.digest }))?.document).toBe(stored.document);
	});

	test("a row that changed after its write check is refused on read, not served", async () => {
		// The write checks and the read checks are the same predicates, so only an input that reads
		// valid when checked and invalid afterwards can plant a row the store cannot read.
		function changesAfterCheck<T extends object>(target: T, key: keyof T, invalid: unknown): T {
			const valid = target[key];
			let reads = 0;
			return Object.defineProperty({ ...target }, key, {
				enumerable: true,
				get: () => (reads++ === 0 ? valid : invalid),
			});
		}
		async function unreadableRow(read: Promise<unknown>, reason: string): Promise<void> {
			const error = await read.then(
				() => undefined,
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({
				name: "PolicyStoreRowError",
				message: `policy store holds a row this store cannot read: ${reason}`,
			});
		}

		const roles = createMemoryPolicyStore();
		const role = {
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:planted" as const,
			template: "viewer",
			rules: "[]",
			createdAt: now,
			createdBy: actor,
			updatedAt: now,
			updatedBy: actor,
		};
		expect(
			await roles.writeTenantRole({
				role: changesAfterCheck(role, "tenantId", ""),
				expectedRevision: "0",
				expectedGeneration: "0",
				audit: audit("r1", "custom_role.defined"),
			}),
		).toMatchObject({ status: "applied" });
		await unreadableRow(roles.readTenantRoles({ tenantId: "" }), "tenant_id");
		await unreadableRow(roles.listTenantsWithCustomRoles({ limit: 10 }), "tenant_id");

		const versions = createMemoryPolicyStore();
		expect(
			await versions.saveVersion({
				version: changesAfterCheck(version(), "digest", "sha256:planted"),
				audit: audit("v1", "policy.version_saved"),
			}),
		).toBe("saved");
		await unreadableRow(versions.listVersions({ limit: 10 }), "digest");

		const audits = createMemoryPolicyStore();
		expect(
			await audits.saveVersion({
				version: version(),
				audit: changesAfterCheck(audit("a1", "policy.version_saved"), "id", ""),
			}),
		).toBe("saved");
		await unreadableRow(audits.listAudit({ limit: 10 }), "event_id");
	});

	test("S4 writeTenantRole check order", async () => {
		const store = createMemoryPolicyStore();
		const role = (name: string) => ({
			tenantId: "tenant_a",
			resourceType: "project",
			name: name as `custom:${string}`,
			template: "viewer",
			rules: "[]",
			createdAt: now,
			createdBy: actor,
			updatedAt: now,
			updatedBy: actor,
		});
		await store.writeTenantRole({
			role: role("custom:gone"),
			expectedRevision: "0",
			expectedGeneration: "0",
			audit: audit("w1", "custom_role.defined"),
		});
		await store.deleteTenantRole({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:gone",
			expectedRevision: "1",
			deletedAt: now,
			deletedBy: actor,
			audit: audit("w2", "custom_role.deleted"),
		});
		expect(
			await store.writeTenantRole({
				role: role("custom:gone"),
				expectedRevision: "0",
				expectedGeneration: "9",
				audit: audit("w3", "custom_role.defined"),
			}),
		).toEqual({ status: "retired" });
		for (let index = 0; index < 32; index += 1) {
			const written = await store.writeTenantRole({
				role: role(`custom:r${index}`),
				expectedRevision: String(index + 2),
				expectedGeneration: "0",
				audit: audit(`w${index + 10}`, "custom_role.defined"),
			});
			expect(written.status).toBe("applied");
		}
		expect(
			await store.writeTenantRole({
				role: role("custom:overflow"),
				expectedRevision: "0",
				expectedGeneration: "9",
				audit: audit("w70", "custom_role.defined"),
			}),
		).toEqual({ status: "too_many" });
		expect(
			await store.writeTenantRole({
				role: role("custom:r0"),
				expectedRevision: "0",
				expectedGeneration: "9",
				audit: audit("w71", "custom_role.defined"),
			}),
		).toEqual({ status: "generation_conflict" });
		expect(
			await store.writeTenantRole({
				role: role("custom:r0"),
				expectedRevision: "0",
				expectedGeneration: "0",
				audit: audit("w72", "custom_role.defined"),
			}),
		).toEqual({ status: "conflict" });
	});

	test("S5 deleteTenantRole of a missing role is not_found", async () => {
		const store = createMemoryPolicyStore();
		expect(
			await store.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:missing",
				expectedRevision: "4",
				deletedAt: now,
				deletedBy: actor,
				audit: audit("d1", "custom_role.deleted"),
			}),
		).toEqual({ status: "not_found" });
	});

	test("S6 audit is atomic with the write", async () => {
		const store = createMemoryPolicyStore();
		const stored = version();
		store.failNextAudit();
		await expect(
			store.saveVersion({ version: stored, audit: audit("f1", "policy.version_saved") }),
		).rejects.toThrow("policy audit append failed");
		expect(await store.readVersion({ digest: stored.digest })).toBeUndefined();
		expect(
			await store.saveVersion({ version: stored, audit: audit("f2", "policy.version_saved") }),
		).toBe("saved");
		store.failNextAudit();
		await expect(
			store.activate({
				digest: stored.digest,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("f3", "policy.activated"),
			}),
		).rejects.toThrow("policy audit append failed");
		expect((await store.readActivePointer()).generation).toBe("0");
		expect(store.readAudit()).toHaveLength(1);
	});

	test("S7 tenant reads are exact", async () => {
		const store = createMemoryPolicyStore();
		await store.writeTenantRole({
			role: {
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: "[]",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			},
			expectedRevision: "0",
			expectedGeneration: "0",
			audit: audit("t1", "custom_role.defined"),
		});
		const other = await store.readTenantRoles({ tenantId: "tenant_b" });
		expect(other).toEqual({ revision: "0", roles: [] });
		const own = await store.readTenantRoles({ tenantId: "tenant_a" });
		expect(own.roles.map((role) => role.name)).toEqual(["custom:reader"]);
	});

	test("S8 exhaustion writes nothing", async () => {
		const store = createMemoryPolicyStore();
		const stored = version();
		await store.saveVersion({ version: stored, audit: audit("e1", "policy.version_saved") });
		store.setCounters({ generation: MAX_POLICY_COUNTER.toString() });
		const audits = store.readAudit().length;
		expect(
			await store.activate({
				digest: stored.digest,
				expectedGeneration: MAX_POLICY_COUNTER.toString(),
				activatedAt: now,
				activatedBy: actor,
				audit: audit("e2", "policy.activated"),
			}),
		).toEqual({ status: "exhausted" });
		expect((await store.readActivePointer()).digest).toBeNull();
		expect(store.readAudit()).toHaveLength(audits);
		store.setCounters({ tenantRevisions: { tenant_a: MAX_POLICY_COUNTER.toString() } });
		const before = store.readAudit().length;
		expect(
			await store.writeTenantRole({
				role: {
					tenantId: "tenant_a",
					resourceType: "project",
					name: "custom:late",
					template: "viewer",
					rules: "[]",
					createdAt: now,
					createdBy: actor,
					updatedAt: now,
					updatedBy: actor,
				},
				expectedRevision: MAX_POLICY_COUNTER.toString(),
				expectedGeneration: MAX_POLICY_COUNTER.toString(),
				audit: audit("e3", "custom_role.defined"),
			}),
		).toEqual({ status: "exhausted" });
		expect(await store.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe(
			MAX_POLICY_COUNTER.toString(),
		);
		expect(store.readAudit()).toHaveLength(before);
	});

	test("listAudit pages newest first", async () => {
		const store = createMemoryPolicyStore();
		const stored = version();
		await store.saveVersion({
			version: stored,
			audit: { ...audit("old", "policy.version_saved"), occurredAt: new Date(1) },
		});
		await store.saveVersion({
			version: { ...stored, digest: `sha256:${"11".repeat(32)}` },
			audit: { ...audit("new", "policy.version_saved"), occurredAt: new Date(2) },
		});
		const page = await store.listAudit({ limit: 1 });
		expect(page.events.map((event) => event.id)).toEqual(["new"]);
		if (page.nextCursor === undefined) throw new Error("listAudit omitted its cursor");
		const rest = await store.listAudit({ limit: 1, cursor: page.nextCursor });
		expect(rest.events.map((event) => event.id)).toEqual(["old"]);
		await expect(store.listAudit({ limit: 0 })).rejects.toBeInstanceOf(PolicyAdministrationError);
	});
});

const readRule: PolicyRule = { effect: "allow", permission: "project:read" };

async function until(ready: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100 && !ready(); attempt += 1) await Promise.resolve();
	expect(ready()).toBe(true);
}

function laterPolicy() {
	const base = contractPolicy("contract-v2");
	return definePolicy({
		version: "contract-v3",
		resources: base.resources,
		roles: {
			...base.roles,
			project_viewer: {
				scope: "project",
				rules: [readRule, { effect: "allow", permission: "project:export" }],
			},
		},
	} as never);
}

describe("policy version runtime", () => {
	test("generation ordering survives the 9 to 10 rollover", async () => {
		const lab = await createPolicyLab();
		lab.inner.setCounters({ generation: "9" });
		const peer = await lab.open();
		expect(peer.current().generation).toBe("9");
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		const published = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: "9",
			actor,
		});
		expect(published).toMatchObject({ ok: true, code: "ACTIVATED", generation: "10" });
		lab.advance(1_000);
		expect((await peer.refresh()).generation).toBe("10");
		lab.hooks.readActivePointer = async () => ({
			generation: "9",
			digest: digestOf("contract-v1"),
		});
		await expect(peer.refresh()).rejects.toMatchObject({ reason: "POINTER_REGRESSED" });
	});

	test("counters at the maximum exhaust without writing", async () => {
		const max = "9223372036854775807";
		const before = "9223372036854775806";
		const lab = await createPolicyLab();
		lab.inner.setCounters({ generation: before });
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		const activated = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: before,
			actor,
		});
		expect(activated).toMatchObject({ ok: true, generation: max });
		const pointer = await lab.inner.readActivePointer();
		const audits = lab.inner.readAudit().length;
		const exhausted = await lab.sharing.policies.publish({
			digest: digestOf("contract-v1"),
			expectedGeneration: max,
			actor,
		});
		expect(exhausted).toMatchObject({ ok: false, code: "GENERATION_EXHAUSTED" });
		expect(await lab.inner.readActivePointer()).toEqual(pointer);
		expect(lab.inner.readAudit()).toHaveLength(audits);

		const roles = await createPolicyLab();
		roles.inner.setCounters({ tenantRevisions: { tenant_a: before } });
		const defined = await roles.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [readRule],
			expectedRevision: before,
			actor,
		});
		expect(defined).toMatchObject({ ok: true, code: "DEFINED", revision: max });
		const revision = await roles.inner.readTenantRolesRevision({ tenantId: "tenant_a" });
		const roleAudits = roles.inner.readAudit().length;
		const again = await roles.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:other",
			template: "viewer",
			rules: [readRule],
			expectedRevision: max,
			actor,
		});
		expect(again).toMatchObject({ ok: false, code: "REVISION_EXHAUSTED" });
		expect(await roles.inner.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe(revision);
		expect(roles.inner.readAudit()).toHaveLength(roleAudits);
	});

	test("a lower pointer fails the instance closed until restart", async () => {
		const lab = await createPolicyLab();
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		await lab.sharing.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor });
		expect(lab.sharing.current().generation).toBe("2");
		lab.hooks.readActivePointer = async () => ({
			generation: "1",
			digest: digestOf("contract-v1"),
		});
		lab.advance(1_000);
		await expect(lab.sharing.refresh()).rejects.toMatchObject({ reason: "POINTER_REGRESSED" });
		const reads = lab.counts.readActivePointer ?? 0;
		await expect(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "POINTER_REGRESSED" });
		expect(lab.counts.readActivePointer).toBe(reads);
		const restarted = await lab.open();
		expect(restarted.current()).toMatchObject({
			generation: "1",
			digest: digestOf("contract-v1"),
		});
	});

	test("a transient readVersion failure keeps the grace window", async () => {
		const lab = await createPolicyLab();
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({ policy: contractPolicy("contract-v2"), actor });
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor });
		let fail = true;
		lab.hooks.readVersion = async (input) => {
			if (fail) throw new Error("version read failed");
			return lab.inner.readVersion(input);
		};
		lab.advance(1_000);
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const cached = await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" });
		expect(cached.allowed).toBe(true);
		fail = false;
		lab.advance(1_000);
		const installed = await lab
			.tenant(viewer)
			.authorize({ resource: projectRef, action: "comment" });
		expect(installed.allowed).toBe(false);
		expect(installed.decision?.policyVersion).toBe(`2:${saved.digest}`);
		const next = await peer.policies.saveDraft({ policy: laterPolicy(), actor });
		if (!next.ok) throw new Error(next.code);
		await peer.policies.publish({ digest: next.digest, expectedGeneration: "2", actor });
		fail = true;
		lab.setMono(lab.mono() + 5_001);
		await expect(
			lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" }),
		).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
		fail = false;
		const recovered = await lab.tenant(viewer).authorize({ resource: projectRef, action: "read" });
		expect(recovered.allowed).toBe(true);
	});

	test("missing or corrupt version data is sticky VERSION_INVALID", async () => {
		const missing = await createPolicyLab();
		missing.hooks.readActivePointer = async () => ({
			generation: "2",
			digest: `sha256:${"12".repeat(32)}`,
		});
		missing.advance(1_000);
		await expect(missing.sharing.refresh()).rejects.toMatchObject({ reason: "VERSION_INVALID" });
		const reads = missing.counts.readActivePointer ?? 0;
		await expect(missing.sharing.refresh()).rejects.toMatchObject({ reason: "VERSION_INVALID" });
		expect(missing.counts.readActivePointer).toBe(reads);

		const corrupt = await createPolicyLab();
		const digest = corrupt.sharing.current().digest;
		corrupt.hooks.readActivePointer = async () => ({ generation: "2", digest });
		corrupt.hooks.readVersion = async (input) => {
			const stored = await corrupt.inner.readVersion(input);
			if (!stored) return stored;
			return { ...stored, document: canonicalPolicyJson(contractPolicy("contract-v2")) };
		};
		corrupt.advance(1_000);
		await expect(corrupt.sharing.refresh()).rejects.toMatchObject({ reason: "VERSION_INVALID" });
		const corruptReads = corrupt.counts.readActivePointer ?? 0;
		await expect(corrupt.sharing.refresh()).rejects.toMatchObject({ reason: "VERSION_INVALID" });
		expect(corrupt.counts.readActivePointer).toBe(corruptReads);
	});

	test("tenant-wide corruption fails that tenant closed", async () => {
		const revision = await createPolicyLab();
		revision.seed("project_1", [], "tenant_a");
		revision.seed("project_c", [], "tenant_c");
		revision.hooks.readTenantRolesRevision = async ({ tenantId }) =>
			tenantId === "tenant_a" ? "nope" : revision.inner.readTenantRolesRevision({ tenantId });
		await expect(
			revision.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "TENANT_ROLES_INVALID" });
		const other = await revision
			.tenant(owner, "tenant_c")
			.authorize({ resource: { type: "project", id: "project_c" }, action: "read" });
		expect(other.allowed).toBe(true);

		const foreign = await createPolicyLab();
		foreign.seed("project_1", [], "tenant_a");
		foreign.seed("project_c", [], "tenant_c");
		foreign.hooks.readTenantRoles = async ({ tenantId }) => {
			if (tenantId !== "tenant_a") return foreign.inner.readTenantRoles({ tenantId });
			return {
				revision: "0",
				roles: [
					{
						tenantId: "tenant_b",
						resourceType: "project",
						name: "custom:reader",
						template: "viewer",
						rules: "[]",
						definedAtRevision: "1",
						createdAt: new Date(0),
						createdBy: actor,
						updatedAt: new Date(0),
						updatedBy: actor,
					},
				],
			};
		};
		await expect(
			foreign.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "TENANT_ROLES_INVALID" });
		expect(
			(
				await foreign
					.tenant(owner, "tenant_c")
					.authorize({ resource: { type: "project", id: "project_c" }, action: "read" })
			).allowed,
		).toBe(true);
	});

	test("one undecodable custom-role row makes only that role unavailable", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: editor, role: "custom:gone" }]);
		const reader = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [readRule],
			expectedRevision: "0",
			actor,
		});
		expect(reader).toMatchObject({ ok: true, revision: "1" });
		const gone = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:gone",
			template: "viewer",
			rules: [readRule],
			expectedRevision: "1",
			actor,
		});
		expect(gone).toMatchObject({ ok: true, revision: "2" });
		expect(
			await lab.sharing.customRoles.remove({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:gone",
				expectedRevision: "2",
				actor,
			}),
		).toMatchObject({ ok: true, revision: "3" });
		lab.hooks.readTenantRoles = async ({ tenantId }) => {
			const stored = await lab.inner.readTenantRoles({ tenantId });
			return {
				revision: stored.revision,
				roles: [
					{ resourceType: "project", name: "custom:gone", undecodable: true },
					{
						tenantId,
						resourceType: "project",
						name: "custom:broken",
						template: "viewer",
						rules: "{",
						definedAtRevision: "1",
						createdAt: new Date(0),
						createdBy: actor,
						updatedAt: new Date(0),
						updatedBy: actor,
					},
					...stored.roles.filter((role) => role.name === "custom:reader"),
				],
			};
		};
		const listed = await lab.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed.ok).toBe(true);
		if (listed.ok) {
			expect(listed.roles.find((role) => role.name === "custom:gone")?.status).toBe("invalid");
			expect(listed.roles.find((role) => role.name === "custom:broken")?.status).toBe("invalid");
			expect(listed.roles.find((role) => role.name === "custom:reader")?.status).toBe("available");
		}
		const held = await lab.tenant(editor).authorize({ resource: projectRef, action: "read" });
		expect(held.allowed).toBe(false);
		const described = await lab.tenant().describeAccess({ resource: projectRef });
		expect(described.ok).toBe(true);
		if (described.ok) {
			expect(described.access.members).toContainEqual(
				expect.objectContaining({ role: "custom:gone", roleUnavailable: true }),
			);
		}
		expect(
			await lab.tenant().execute({
				kind: "revokeMember",
				resource: projectRef,
				subject: editor,
				idempotencyKey: "revoke-gone",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:gone",
				template: "viewer",
				rules: [readRule],
				expectedRevision: "3",
				actor,
			}),
		).toMatchObject({ ok: false, code: "CUSTOM_ROLE_NAME_RETIRED" });
	});

	test("store corruption fails closed immediately without the staleness grace", async () => {
		const undecodable = await createPolicyLab();
		undecodable.advance(1_000);
		undecodable.hooks.readActivePointer = async () => ({ generation: "nope", digest: null });
		await expect(undecodable.sharing.refresh()).rejects.toMatchObject({
			reason: "POINTER_INVALID",
		});
		const reads = undecodable.counts.readActivePointer ?? 0;
		await expect(undecodable.sharing.refresh()).rejects.toMatchObject({
			reason: "POINTER_INVALID",
		});
		expect(undecodable.counts.readActivePointer).toBe(reads);

		const row = await createPolicyLab();
		row.advance(1_000);
		row.hooks.readActivePointer = async () => {
			const error = new Error("row");
			error.name = "PolicyStoreRowError";
			throw error;
		};
		await expect(row.sharing.refresh()).rejects.toMatchObject({ reason: "POINTER_INVALID" });

		const ordinary = await createPolicyLab();
		ordinary.seed();
		ordinary.advance(1_000);
		ordinary.hooks.readActivePointer = async () => {
			throw new Error("down");
		};
		expect(
			(await ordinary.tenant().authorize({ resource: projectRef, action: "read" })).allowed,
		).toBe(true);
	});

	test("an equal generation with a different digest fails closed", async () => {
		const lab = await createPolicyLab();
		lab.advance(1_000);
		lab.hooks.readActivePointer = async () => ({
			generation: lab.sharing.current().generation,
			digest: `sha256:${"cd".repeat(32)}`,
		});
		await expect(lab.sharing.refresh()).rejects.toMatchObject({
			reason: "POINTER_DIGEST_MISMATCH",
		});
	});

	test("a failed refresh is judged against a fresh clock reading", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.advance(1_000);
		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		lab.hooks.readActivePointer = async () => {
			started = true;
			await gate;
			throw new Error("down");
		};
		const pending = lab.tenant().authorize({ resource: projectRef, action: "read" });
		await until(() => started);
		lab.setMono(6_000);
		release();
		await expect(pending).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
	});

	test("a non-finite clock reading fails closed", async () => {
		const lab = await createPolicyLab();
		lab.setMono(Number.NaN);
		await expect(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "CLOCK_FAULT" });
		const executed = await lab.tenant().execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "viewer",
			idempotencyKey: "clock",
		});
		expect(executed).toEqual({ ok: false, code: "POLICY_UNAVAILABLE" });
	});

	test("a wall clock stepping back never extends freshness", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		await lab.sharing.refresh();
		const confirmed = lab.mono();
		lab.setNow(new Date(lab.now().getTime() - 10_000));
		lab.setMono(confirmed + 1_000);
		const before = lab.counts.readActivePointer ?? 0;
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		expect(lab.counts.readActivePointer).toBe(before + 1);
		const confirmedAt = lab.mono();
		lab.inner.failWith(new Error("down"));
		lab.setMono(confirmedAt + 5_000);
		expect((await lab.tenant().authorize({ resource: projectRef, action: "read" })).allowed).toBe(
			true,
		);
		lab.setMono(confirmedAt + 5_001);
		await expect(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "STORE_UNREACHABLE" });
	});

	test("a backwards monotonic reading is clamped, a non-finite one is CLOCK_FAULT", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.setMono(500);
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		const reads = lab.counts.readActivePointer ?? 0;
		lab.setMono(100);
		await lab.tenant().authorize({ resource: projectRef, action: "read" });
		expect(lab.counts.readActivePointer).toBe(reads);
		lab.setMono(Number.NaN);
		await expect(
			lab.tenant().authorize({ resource: projectRef, action: "read" }),
		).rejects.toMatchObject({ reason: "CLOCK_FAULT" });
	});

	test("a delayed refresh never overwrites a newer publish", async () => {
		const lab = await createPolicyLab();
		const second = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!second.ok) throw new Error(second.code);
		const third = await lab.sharing.policies.saveDraft({ policy: laterPolicy(), actor });
		if (!third.ok) throw new Error(third.code);
		await lab.sharing.policies.publish({ digest: second.digest, expectedGeneration: "1", actor });
		expect(lab.sharing.current().generation).toBe("2");
		lab.advance(1_000);
		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		lab.hooks.readActivePointer = async () => {
			const snapshot = await lab.inner.readActivePointer();
			started = true;
			await gate;
			return snapshot;
		};
		const pending = lab.sharing.refresh();
		await until(() => started);
		await lab.sharing.policies.publish({ digest: third.digest, expectedGeneration: "2", actor });
		expect(lab.sharing.current().generation).toBe("3");
		release();
		expect((await pending).generation).toBe("3");
		expect(lab.sharing.current().generation).toBe("3");
	});

	test("a refresh read that started before a local install is discarded, not a regression", async () => {
		const lab = await createPolicyLab();
		const second = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!second.ok) throw new Error(second.code);
		const third = await lab.sharing.policies.saveDraft({ policy: laterPolicy(), actor });
		if (!third.ok) throw new Error(third.code);
		await lab.sharing.policies.publish({ digest: second.digest, expectedGeneration: "1", actor });
		lab.advance(1_000);
		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		lab.hooks.readActivePointer = async () => {
			const snapshot = await lab.inner.readActivePointer();
			if (!held) {
				held = true;
				started = true;
				await gate;
				return snapshot;
			}
			return lab.inner.readActivePointer();
		};
		const pending = lab.sharing.refresh();
		await until(() => started);
		await lab.sharing.policies.publish({ digest: third.digest, expectedGeneration: "2", actor });
		release();
		await expect(pending).resolves.toMatchObject({ generation: "3" });
		lab.hooks.readActivePointer = async () => ({ generation: "2", digest: second.digest });
		lab.advance(1_000);
		await expect(lab.sharing.refresh()).rejects.toMatchObject({ reason: "POINTER_REGRESSED" });
	});

	test("a delayed tenant load never repopulates an invalidated entry", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		lab.hooks.readTenantRoles = async (input) => {
			const snapshot = await lab.inner.readTenantRoles(input);
			if (!held) {
				held = true;
				started = true;
				await gate;
				return snapshot;
			}
			return lab.inner.readTenantRoles(input);
		};
		const pending = lab.tenant().authorize({ resource: projectRef, action: "read" });
		await until(() => started);
		const defined = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [readRule],
			expectedRevision: "0",
			actor,
		});
		expect(defined).toMatchObject({ ok: true });
		release();
		await pending;
		const listed = await lab.sharing.customRoles.list({ tenantId: "tenant_a" });
		expect(listed.ok).toBe(true);
		if (listed.ok) expect(listed.roles.map((role) => role.name)).toContain("custom:reader");
	});

	test("inputs are captured before runtime resolution", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		lab.advance(1_000);
		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		lab.hooks.readActivePointer = async () => {
			started = true;
			await gate;
			return lab.inner.readActivePointer();
		};
		const command: {
			kind: "grantRole";
			resource: typeof projectRef;
			subject: typeof editor;
			role: string;
			idempotencyKey: string;
		} = {
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "viewer",
			idempotencyKey: "captured-grant",
		};
		const granted = lab.tenant().execute(command);
		const listingInput: {
			type: "project";
			action: "read";
			limit: number;
			cursor?: string;
		} = { type: "project", action: "read", limit: 10 };
		const listed = lab.tenant().listAccessible(listingInput);
		const pairs: { subject: typeof viewer | typeof editor; resource: typeof projectRef }[] = [
			{ subject: viewer, resource: projectRef },
		];
		const preview = lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs,
		});
		await until(() => started);
		command.role = "editor";
		listingInput.cursor = "x".repeat(400);
		pairs[0] = { subject: editor, resource: projectRef };
		release();
		expect(await granted).toMatchObject({ ok: true, code: "APPLIED" });
		const state = await lab.adapter.readAccess({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.memberships.find((membership) => membership.subject.id === "editor")?.role).toBe(
			"viewer",
		);
		// A strict listing never resolves the cached runtime: it captured its request when called,
		// so the later cursor change cannot reach it (no InvalidCursorError), and this lab's counting
		// store wrapper cannot supply in-snapshot policy evidence.
		await expect(listed).rejects.toMatchObject({ reason: "policy_evidence_missing" });
		const impact = await preview;
		expect(impact.ok).toBe(true);
		if (impact.ok) {
			expect(impact.changes.some((change) => change.subject.id === "viewer")).toBe(true);
			expect(impact.changes.some((change) => change.subject.id === "editor")).toBe(false);
		}
		const before = JSON.stringify(lab.counts);
		const accessor: Record<string, unknown> = {};
		Object.defineProperty(accessor, "kind", { enumerable: true, get: () => "grantRole" });
		const refused = await lab.tenant().execute(accessor as never);
		expect(refused).toMatchObject({ ok: false });
		expect(JSON.stringify(lab.counts)).toBe(before);
	});

	test("nested rule mutations after the call starts change nothing", async () => {
		const lab = await createPolicyLab();
		lab.advance(1_000);
		let started = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		lab.hooks.readActivePointer = async () => {
			started = true;
			await gate;
			return lab.inner.readActivePointer();
		};
		const nested = { fact: "subject.id" as const, operator: "equals" as const, value: "a" };
		const where = { all: [nested] };
		const fields = ["title"];
		const rules = [{ effect: "allow" as const, permission: "project:read", where, fields }];
		const defined = lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules,
			expectedRevision: "0",
			actor,
		});
		await until(() => started);
		(where as { value?: string }).value = "mutated";
		where.all[0] = { fact: "subject.id", operator: "equals", value: "b" };
		fields.push("body");
		Object.defineProperty(nested, "operator", { get: () => "notEquals" });
		release();
		expect(await defined).toMatchObject({ ok: true });
		const stored = await lab.inner.readTenantRoles({ tenantId: "tenant_a" });
		const role = stored.roles.find((item) => item.name === "custom:reader");
		expect(role && "rules" in role ? JSON.parse(role.rules) : []).toEqual([
			{
				effect: "allow",
				permission: "project:read",
				where: { all: [{ fact: "subject.id", operator: "equals", value: "a" }] },
				fields: ["title"],
			},
		]);
	});

	test("versioned sharing constructs and authorizes on Node without an injected clock", async () => {
		const lab = await createPolicyLab({ defaultClock: true });
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		expect(
			await lab.tenant(viewer).authorize({ resource: projectRef, action: "read" }),
		).toMatchObject({ allowed: true });
		const script = fileURLToPath(new URL("./versioned-sharing.node-smoke.ts", import.meta.url));
		const preload = new URL("./node-resolve-rolebook.ts", import.meta.url).href;
		const ran = spawnSync("node", ["--experimental-strip-types", "--import", preload, script], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8",
		});
		expect(ran.status, `${ran.stdout}\n${ran.stderr}`).toBe(0);
		expect(ran.stdout).toContain('"allowed":true');
	});

	test("a mutated publish input cannot activate different content from the installed policy", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const v1 = digestOf("contract-v1");
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		const input = { digest: v1, expectedGeneration: "1", actor };
		lab.hooks.readVersion = async (query) => {
			const stored = await lab.inner.readVersion(query);
			input.digest = saved.digest;
			input.expectedGeneration = "9";
			return stored;
		};
		const published = await lab.sharing.policies.publish(input);
		expect(published).toMatchObject({
			ok: false,
			code: "ALREADY_ACTIVE",
			activeGeneration: "1",
		});
		expect(await lab.inner.readActivePointer()).toEqual({ generation: "1", digest: v1 });
		expect(lab.sharing.current()).toMatchObject({ generation: "1", digest: v1 });
		expect(
			await lab.tenant(viewer).authorize({ resource: projectRef, action: "comment" }),
		).toMatchObject({ allowed: true });
	});

	test("a malformed tenant id never reaches the store", async () => {
		const lab = await createPolicyLab();
		const before = JSON.stringify(lab.counts);
		const api = lab.sharing.forTenant({ tenantId: "", actor: owner });
		expect((await api.authorize({ resource: projectRef, action: "read" })).allowed).toBe(false);
		expect(
			await api.execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "viewer",
				idempotencyKey: "malformed",
			}),
		).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
		const page = await api.listAccessible({ type: "project", action: "read", limit: 10 });
		expect(page.resources).toEqual([]);
		expect(await api.describeAccess({ resource: projectRef })).toMatchObject({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(await api.permissions({ resource: projectRef })).toMatchObject({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(await api.auditHistory({ resource: projectRef, limit: 10 })).toMatchObject({
			ok: false,
		});
		expect(JSON.stringify(lab.counts)).toBe(before);
	});

	test("ALREADY_ACTIVE is decided by the store under its lock", async () => {
		const lab = await createPolicyLab();
		const peer = await lab.open();
		const saved = await peer.policies.saveDraft({ policy: contractPolicy("contract-v2"), actor });
		if (!saved.ok) throw new Error(saved.code);
		await peer.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor });
		expect(lab.sharing.current().generation).toBe("1");
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "2",
				actor,
			}),
		).toMatchObject({ ok: false, code: "ALREADY_ACTIVE", activeGeneration: "2" });
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor,
			}),
		).toMatchObject({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "2" });
	});

	test("a committed mutation replays after its custom role is deleted", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [readRule],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true });
		const granted = await lab.tenant().execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "custom:reader",
			idempotencyKey: "grant-reader",
		});
		expect(granted.ok).toBe(true);
		if (!granted.ok) return;
		expect(granted.policyVersion).toContain(";tenant-roles:");
		expect(
			await lab.sharing.customRoles.remove({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: "1",
				actor,
			}),
		).toMatchObject({ ok: true });
		const replay = await lab.tenant().execute({
			kind: "grantRole",
			resource: projectRef,
			subject: editor,
			role: "custom:reader",
			idempotencyKey: "grant-reader",
		});
		expect(replay).toMatchObject({
			ok: true,
			code: "ALREADY_APPLIED",
			policyVersion: granted.policyVersion,
		});
	});

	test("a committed mutation replays after the actor lost the management permission", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: editor, role: "editor" }]);
		const granted = await lab.tenant(editor).execute({
			kind: "grantRole",
			resource: projectRef,
			subject: invitee,
			role: "viewer",
			idempotencyKey: "editor-grants",
		});
		expect(granted).toMatchObject({ ok: true, code: "APPLIED" });
		expect(
			await lab.tenant().execute({
				kind: "changeRole",
				resource: projectRef,
				subject: editor,
				role: "viewer",
				idempotencyKey: "demote-editor",
			}),
		).toMatchObject({ ok: true });
		expect(
			await lab.tenant(editor).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: invitee,
				role: "viewer",
				idempotencyKey: "editor-grants",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
	});

	test("replay still requires a tenant-eligible actor", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: editor, role: "editor" }]);
		expect(
			await lab.tenant(editor).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: invitee,
				role: "viewer",
				idempotencyKey: "eligible-replay",
			}),
		).toMatchObject({ ok: true });
		lab.eligibility.delete("editor");
		expect(
			await lab.tenant(editor).execute({
				kind: "grantRole",
				resource: projectRef,
				subject: invitee,
				role: "viewer",
				idempotencyKey: "eligible-replay",
			}),
		).toMatchObject({ ok: false, code: "NOT_TENANT_MEMBER" });
	});

	test("a team-acceptance retry after leaving the team replays ALREADY_APPLIED", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		const team = Object.freeze({ type: "team", id: "design" });
		lab.groups.set("tenant_a:editor", [team]);
		const issued = await lab.tenant().execute({
			kind: "issueInvitation",
			resource: projectRef,
			recipient: { type: "subject", subject: team },
			role: "editor",
			expiresAt: new Date("2025-01-15T00:00:00.000Z"),
			idempotencyKey: "invite-design",
		});
		expect(issued.ok).toBe(true);
		if (!issued.ok || !issued.invitation) throw new Error("invitation");
		expect(
			await lab.tenant(editor).execute({
				kind: "acceptInvitation",
				resource: projectRef,
				token: issued.invitation.token,
				idempotencyKey: "accept-design",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		lab.groups.delete("tenant_a:editor");
		expect(
			await lab.tenant(editor).execute({
				kind: "acceptInvitation",
				resource: projectRef,
				token: issued.invitation.token,
				idempotencyKey: "accept-design",
			}),
		).toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
		expect(
			(await lab.tenant(editor).authorize({ resource: projectRef, action: "read" })).allowed,
		).toBe(false);
		const plain = createSharing({
			definition: defineSharing({
				policy: contractPolicy("contract-v1"),
				resources: {
					project: {
						memberRoles: { editor: "project_editor", viewer: "project_viewer" },
						ownershipRole: "project_owner",
						actions: { read: "project:read" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter: lab.adapter,
					},
				},
			}),
			identity: {
				async resolvePrincipal({ tenantId, subject }) {
					return {
						eligible: subject.id === "editor",
						subject,
						tenantScope: { type: "workspace", id: tenantId },
						assignments: [],
					};
				},
				async matchesInvitationRecipient() {
					return false;
				},
			},
			invitationTokens: createHmacInvitationTokens(invitationKey),
			clock: { now: () => lab.now() },
			ids: { next: () => "plain-team" },
		});
		expect(
			await plain.forTenant({ tenantId: "tenant_a", actor: editor }).execute({
				kind: "acceptInvitation",
				resource: projectRef,
				token: issued.invitation.token,
				idempotencyKey: "accept-design",
			}),
		).toMatchObject({ ok: false, code: "INVITATION_RECIPIENT_MISMATCH" });
	});

	test("onSeedDrift is called once and cannot change the outcome", async () => {
		let calls = 0;
		const lab = await createPolicyLab({
			onSeedDrift() {
				calls += 1;
				throw new Error("drift");
			},
		});
		expect(calls).toBe(0);
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		if (!saved.ok) throw new Error(saved.code);
		expect(
			await lab.sharing.policies.publish({ digest: saved.digest, expectedGeneration: "1", actor }),
		).toMatchObject({ ok: true, generation: "2" });
		expect(calls).toBe(1);
		await lab.sharing.refresh();
		expect(calls).toBe(1);
		let peerCalls = 0;
		const peer = await lab.open({
			onSeedDrift() {
				peerCalls += 1;
				return Promise.reject(new Error("later"));
			},
		});
		expect(peerCalls).toBe(1);
		expect(peer.current().generation).toBe("2");
	});

	test("a thrown memory policy fence rejects execute and writes nothing", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		const audits = lab.adapter.readAudit().length;
		lab.throwNextFence = true;
		await expect(
			lab.tenant().execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "viewer",
				idempotencyKey: "fence-throw",
			}),
		).rejects.toThrow("policy fence failed");
		const state = await lab.adapter.readAccess({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.memberships).toEqual([]);
		expect(lab.adapter.readAudit()).toHaveLength(audits);
		expect(await lab.inner.readTenantRolesRevision({ tenantId: "tenant_a" })).toBe("0");
		expect(
			await lab.tenant().execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "viewer",
				idempotencyKey: "fence-throw",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
	});

	test("an activation during the memory adapter's awaited eligibility fence is caught by the final fence", async () => {
		const lab = await createPolicyLab();
		lab.seed();
		lab.fenceEligibleSubjects = async () => {
			const saved = await lab.sharing.policies.saveDraft({
				policy: contractPolicy("contract-v2"),
				actor,
			});
			if (!saved.ok) throw new Error(saved.code);
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: "1",
				actor,
			});
			return true;
		};
		expect(
			await lab.tenant().execute({
				kind: "grantRole",
				resource: projectRef,
				subject: editor,
				role: "viewer",
				idempotencyKey: "fenced-activation",
			}),
		).toMatchObject({ ok: false, code: "POLICY_GENERATION_CHANGED" });
		const state = await lab.adapter.readAccess({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			requiredEligibleSubjects: [],
		});
		expect(state?.memberships).toEqual([]);
	});

	test("a failing audit append rolls a policy write back", async () => {
		const store = createMemoryPolicyStore();
		const now = new Date("2025-01-01T00:00:00.000Z");
		const stored = Object.freeze({
			digest: `sha256:${"ab".repeat(32)}`,
			document: "{}",
			createdAt: now,
			createdBy: actor,
		});
		const audit = (
			id: string,
			action:
				| "policy.version_saved"
				| "policy.activated"
				| "custom_role.defined"
				| "custom_role.deleted",
		) => Object.freeze({ id, action, actor, occurredAt: now });
		store.failNextAudit();
		await expect(
			store.saveVersion({ version: stored, audit: audit("roll-save", "policy.version_saved") }),
		).rejects.toThrow("policy audit append failed");
		expect(await store.readVersion({ digest: stored.digest })).toBeUndefined();
		await store.saveVersion({
			version: stored,
			audit: audit("roll-save-2", "policy.version_saved"),
		});
		store.failNextAudit();
		await expect(
			store.activate({
				digest: stored.digest,
				expectedGeneration: "0",
				activatedAt: now,
				activatedBy: actor,
				audit: audit("roll-activate", "policy.activated"),
			}),
		).rejects.toThrow("policy audit append failed");
		expect((await store.readActivePointer()).generation).toBe("0");
		store.failNextAudit();
		await expect(
			store.writeTenantRole({
				role: {
					tenantId: "tenant_a",
					resourceType: "project",
					name: "custom:reader",
					template: "viewer",
					rules: "[]",
					createdAt: now,
					createdBy: actor,
					updatedAt: now,
					updatedBy: actor,
				},
				expectedRevision: "0",
				expectedGeneration: "0",
				audit: audit("roll-write", "custom_role.defined"),
			}),
		).rejects.toThrow("policy audit append failed");
		expect(await store.readTenantRoles({ tenantId: "tenant_a" })).toEqual({
			revision: "0",
			roles: [],
		});
		await store.writeTenantRole({
			role: {
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: "[]",
				createdAt: now,
				createdBy: actor,
				updatedAt: now,
				updatedBy: actor,
			},
			expectedRevision: "0",
			expectedGeneration: "0",
			audit: audit("roll-write-2", "custom_role.defined"),
		});
		store.failNextAudit();
		await expect(
			store.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: "1",
				deletedAt: now,
				deletedBy: actor,
				audit: audit("roll-delete", "custom_role.deleted"),
			}),
		).rejects.toThrow("policy audit append failed");
		const roles = await store.readTenantRoles({ tenantId: "tenant_a" });
		expect(roles.revision).toBe("1");
		expect(roles.roles.some((role) => "deletedAt" in role && role.deletedAt)).toBe(false);
	});

	test("policy lab accessors round-trip", async () => {
		const lab = await createPolicyLab();
		expect(lab.principalWait).toBeUndefined();
		const fence = lab.fenceEligibleSubjects;
		lab.fenceEligibleSubjects = fence;
		expect(fence({ tenantId: "tenant_a", subjects: [owner] })).toBe(true);
		expect(lab.throwNextFence).toBe(false);
	});

	test("administration reads page versions, activations, and diffs", async () => {
		const lab = await createPolicyLab();
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		expect(await lab.sharing.policies.readVersion({ digest: saved.digest })).toMatchObject({
			ok: true,
			code: "FOUND",
			active: false,
		});
		const missingDigest = `sha256:${"cd".repeat(32)}`;
		expect(await lab.sharing.policies.readVersion({ digest: missingDigest })).toMatchObject({
			ok: false,
			code: "VERSION_NOT_FOUND",
		});
		const corrupt = `sha256:${"ab".repeat(32)}`;
		await lab.inner.saveVersion({
			version: {
				digest: corrupt,
				document: "{",
				createdAt: lab.now(),
				createdBy: actor,
			},
			audit: {
				id: "corrupt-save",
				action: "policy.version_saved",
				digest: corrupt,
				actor,
				occurredAt: lab.now(),
			},
		});
		expect(await lab.sharing.policies.readVersion({ digest: corrupt })).toMatchObject({
			ok: false,
			code: "VERSION_CORRUPT",
		});
		expect(await lab.sharing.policies.diff({ from: "active", to: saved.digest })).toMatchObject({
			ok: true,
			code: "DIFFED",
		});
		expect(await lab.sharing.policies.diff({ from: "active", to: missingDigest })).toMatchObject({
			ok: false,
			code: "VERSION_NOT_FOUND",
		});
		expect(await lab.sharing.policies.diff({ from: corrupt, to: "active" })).toMatchObject({
			ok: false,
			code: "VERSION_CORRUPT",
		});
		const versions = await lab.sharing.policies.listVersions({ limit: 1 });
		expect(versions.versions).toHaveLength(1);
		if (versions.nextCursor === undefined) throw new Error("listVersions omitted its cursor");
		expect(
			(await lab.sharing.policies.listVersions({ limit: 1, cursor: versions.nextCursor })).versions
				.length,
		).toBeGreaterThan(0);
		await expect(lab.sharing.policies.listVersions({ limit: 1, cursor: "" })).rejects.toMatchObject(
			{
				code: "INVALID_CURSOR",
			},
		);
		const badVersionCursor = Buffer.from(
			JSON.stringify({ v: 1, kind: "versions", payload: { createdAt: 1, digest: 1 } }),
			"utf8",
		).toString("base64url");
		await expect(
			lab.sharing.policies.listVersions({ limit: 1, cursor: badVersionCursor }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		const foreignCursor = Buffer.from(
			JSON.stringify({ v: 1, kind: "activations", payload: { generation: "1" } }),
			"utf8",
		).toString("base64url");
		await expect(
			lab.sharing.policies.listVersions({ limit: 1, cursor: foreignCursor }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: lab.sharing.current().generation,
				actor,
			}),
		).toMatchObject({ ok: true });
		const activations = await lab.sharing.policies.listActivations({ limit: 1 });
		if (activations.nextCursor === undefined) throw new Error("listActivations omitted its cursor");
		expect(
			(
				await lab.sharing.policies.listActivations({
					limit: 1,
					cursor: activations.nextCursor,
				})
			).activations.length,
		).toBeGreaterThan(0);
		const badActivationCursor = Buffer.from(
			JSON.stringify({ v: 1, kind: "activations", payload: { generation: "nope" } }),
			"utf8",
		).toString("base64url");
		await expect(
			lab.sharing.policies.listActivations({ limit: 1, cursor: badActivationCursor }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_c",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true });
		const tenants = await lab.inner.listTenantsWithCustomRoles({ limit: 1 });
		if (tenants.nextCursor === undefined) throw new Error("listTenants omitted its cursor");
		expect(
			(await lab.inner.listTenantsWithCustomRoles({ limit: 1, cursor: tenants.nextCursor }))
				.tenantIds,
		).toHaveLength(1);
		const badTenantCursor = Buffer.from(
			JSON.stringify({ v: 1, kind: "tenants", payload: { tenantId: 1 } }),
			"utf8",
		).toString("base64url");
		await expect(
			lab.inner.listTenantsWithCustomRoles({ limit: 1, cursor: badTenantCursor }),
		).rejects.toMatchObject({ code: "INVALID_CURSOR" });
		expect(
			await lab.inner.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: "0",
				deletedAt: lab.now(),
				deletedBy: actor,
				audit: {
					id: "delete-conflict",
					action: "custom_role.deleted",
					actor,
					occurredAt: lab.now(),
				},
			}),
		).toEqual({ status: "conflict" });
		lab.inner.setCounters({ tenantRevisions: { tenant_a: MAX_POLICY_COUNTER.toString() } });
		expect(
			await lab.inner.deleteTenantRole({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				expectedRevision: MAX_POLICY_COUNTER.toString(),
				deletedAt: lab.now(),
				deletedBy: actor,
				audit: {
					id: "delete-exhausted",
					action: "custom_role.deleted",
					actor,
					occurredAt: lab.now(),
				},
			}),
		).toEqual({ status: "exhausted" });
		const badAuditCursor = Buffer.from(
			JSON.stringify({ v: 1, kind: "audit", payload: { occurredAt: "x", id: 1 } }),
			"utf8",
		).toString("base64url");
		await expect(lab.inner.listAudit({ limit: 1, cursor: badAuditCursor })).rejects.toMatchObject({
			code: "INVALID_CURSOR",
		});
	});
});
