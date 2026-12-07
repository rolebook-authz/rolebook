import { describe, expect, test } from "bun:test";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	type CreateVersionedSharingOptions,
	defineSharing,
	type InspectionLimiter,
	type InspectionResult,
	type PolicyStore,
	type SharingAdapter,
	type TenantPrincipal,
} from "../src/index.js";
import { MAX_ACTIVE_INSPECTIONS } from "../src/inspection.js";
import {
	computeEffectivePolicyDigest,
	getVersionedTransactionRuntime,
} from "../src/internal/transaction-runtime.js";
import { deferred, flush } from "./inspection-fixture.js";
import { contractPolicy, invitationKey } from "./policy-harness.js";

const owner = Object.freeze({ type: "user", id: "owner" });
const viewer = Object.freeze({ type: "user", id: "viewer" });
const reader = Object.freeze({ type: "user", id: "reader" });
const project = Object.freeze({ type: "project", id: "project_1" });
const request = { resource: project, action: "read", subject: viewer } as const;

async function setupVersioned(
	options: { readonly limiter?: InspectionLimiter; readonly inspection?: unknown } = {},
) {
	const inner = createMemoryPolicyStore();
	const failures = { tenantReads: false };
	const storeCalls = { count: 0 };
	// Every policy-store call is counted, so a test can prove a call read no policy state.
	const counted = Object.fromEntries(
		Object.entries(inner).map(([name, value]) => [
			name,
			typeof value === "function"
				? (...args: unknown[]) => {
						storeCalls.count += 1;
						return (value as (...input: unknown[]) => unknown).apply(inner, args);
					}
				: value,
		]),
	) as unknown as typeof inner;
	const store: PolicyStore = {
		...counted,
		readTenantRolesRevision: async (input) => {
			storeCalls.count += 1;
			if (failures.tenantReads) throw new Error("policy store offline");
			return inner.readTenantRolesRevision(input);
		},
	};
	const wall = Date.parse("2025-01-01T00:00:00.000Z");
	const clock = { now: () => new Date(wall) };
	const memory = createMemorySharingAdapter({
		clock,
		fencePolicy: (input) => inner.fence(input),
	});
	const resolved: ResourceRef[] = [];
	const identity = {
		async resolvePrincipal(input: {
			readonly tenantId: string;
			readonly subject: ResourceRef;
		}): Promise<TenantPrincipal> {
			resolved.push(input.subject);
			return {
				eligible: input.tenantId === "tenant_a" || input.tenantId === "tenant_c",
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	for (const tenantId of ["tenant_a", "tenant_c"]) {
		memory.seed({
			tenantId,
			resourceId: project.id,
			resource: trustedResource(project),
			owner,
			memberships: [{ subject: viewer, role: "viewer" }],
		});
	}
	const audits: unknown[] = [];
	const sharingOptions: CreateVersionedSharingOptions = {
		definition: defineSharing({
			policy: contractPolicy("contract-v1"),
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read", update: "project:update" },
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter: memory as SharingAdapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(invitationKey),
		clock,
		ids: { next: () => crypto.randomUUID() },
		policyStore: store,
		monotonicNow: () => 0,
		...(options.inspection === undefined
			? {
					inspection: {
						audit: {
							append: async (event) => {
								audits.push(event);
							},
						},
						limiter: options.limiter ?? {
							acquire: async () => ({ allowed: true, release: () => {} }),
						},
					},
				}
			: options.inspection === false
				? {}
				: {
						inspection: options.inspection as NonNullable<
							CreateVersionedSharingOptions["inspection"]
						>,
					}),
	};
	const sharing = await createVersionedSharing(sharingOptions);
	return { sharing, inner, memory, failures, storeCalls, audits, resolved, sharingOptions };
}

function explained(result: InspectionResult) {
	if (!result.ok) throw new Error(`expected an explanation, got ${result.code}`);
	return result.explanation;
}

test("versioned authorize audits the pinned policy and preserves a policy error when the sink fails", async () => {
	const lab = await setupVersioned();
	let calls = 0;
	const sharing = await createVersionedSharing({
		...lab.sharingOptions,
		decisionAudit: {
			mode: "strict",
			sink: {
				append() {
					calls++;
					throw new Error("offline");
				},
			},
		},
	});
	expect(
		await sharing
			.forTenant({ tenantId: "", actor: owner })
			.authorize({ resource: project, action: "read" }),
	).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
	expect(calls).toBe(0);
	const tenant = sharing.forTenant({ tenantId: "tenant_a", actor: owner });
	await expect(tenant.authorize({ resource: project, action: "read" })).rejects.toMatchObject({
		name: "AuditUnavailableError",
	});
	lab.failures.tenantReads = true;
	await expect(
		sharing
			.forTenant({ tenantId: "fresh", actor: owner })
			.authorize({ resource: project, action: "read" }),
	).rejects.toMatchObject({ name: "PolicyUnavailableError" });
	expect(calls).toBe(2);
	expect(sharing.decisionAuditMetrics?.errorCount).toBe(2);
});

describe("TenantSharing.explain on a versioned instance", () => {
	test("explains under the pinned runtime and reports its version and effective digest", async () => {
		const lab = await setupVersioned();
		expect(lab.sharing.inspectionEnabled).toBe(true);
		const envelope = explained(
			await lab.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).explain(request),
		);
		const pointer = await lab.inner.readActivePointer();
		expect(envelope.policyDigest).toBe(pointer.digest?.slice("sha256:".length) as string);
		expect(envelope.policyVersion).toBe(`${pointer.generation}:${pointer.digest}`);
		expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(lab.audits).toHaveLength(1);
	});

	test("digests the effective policy with custom roles exactly as the transaction runtime builds it", async () => {
		const lab = await setupVersioned();
		const defined = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: "0",
			actor: owner,
		});
		expect(defined.ok).toBe(true);
		const granted = await lab.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).execute({
			kind: "grantRole",
			resource: project,
			subject: reader,
			role: "custom:reader",
			idempotencyKey: "grant-reader",
		} as never);
		expect(granted.ok).toBe(true);
		const envelope = explained(
			await lab.sharing
				.forTenant({ tenantId: "tenant_a", actor: owner })
				.explain({ resource: project, action: "read", subject: reader }),
		);
		expect(envelope.decision).toMatchObject({ allowed: true, code: "ALLOWED" });
		const pointer = await lab.inner.readActivePointer();
		expect(envelope.policyDigest).not.toBe(pointer.digest?.slice("sha256:".length) as string);
		expect(envelope.policyVersion).toContain(";tenant-roles:");
		const bridge = getVersionedTransactionRuntime(lab.sharing);
		const built = bridge.buildFromStoredState({
			tenantId: "tenant_a",
			pointer,
			version: await lab.inner.readVersion({ digest: pointer.digest as string }),
			tenantRoles: await lab.inner.readTenantRoles({ tenantId: "tenant_a" }),
			evaluatedAt: new Date(envelope.evaluatedAt).toISOString(),
		});
		expect(envelope.policyDigest).toBe(computeEffectivePolicyDigest(built.runtime.access.policy));
	});

	test("an inspector holding a retired custom role cannot tell an existing resource from a missing one", async () => {
		const lab = await setupVersioned();
		const tenant = (actor: ResourceRef) => lab.sharing.forTenant({ tenantId: "tenant_a", actor });
		// Publish a new active policy version, so the instance runs a published policy.
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor: owner,
		});
		if (!saved.ok) throw new Error(`saveDraft: ${saved.code}`);
		const published = await lab.sharing.policies.publish({
			digest: saved.digest,
			expectedGeneration: lab.sharing.current().generation,
			actor: owner,
		});
		expect(published.ok).toBe(true);
		await lab.sharing.refresh();
		const defined = await lab.sharing.customRoles.define({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			template: "viewer",
			rules: [{ effect: "allow", permission: "project:read" }],
			expectedRevision: "0",
			actor: owner,
		});
		if (!defined.ok) throw new Error(`define: ${defined.code}`);
		const granted = await tenant(owner).execute({
			kind: "grantRole",
			resource: project,
			subject: reader,
			role: "custom:reader",
			idempotencyKey: "grant-reader",
		} as never);
		expect(granted.ok).toBe(true);
		const removed = await lab.sharing.customRoles.remove({
			tenantId: "tenant_a",
			resourceType: "project",
			name: "custom:reader",
			expectedRevision: defined.revision,
			actor: owner,
		});
		expect(removed.ok).toBe(true);
		// The membership survives the retirement; ordinary reads still see it as unavailable.
		const described = await tenant(owner).describeAccess({ resource: project } as never);
		if (!described.ok) throw new Error("describeAccess");
		expect(described.access.members.find((member) => member.subject.id === "reader")).toMatchObject(
			{ role: "custom:reader", roleUnavailable: true },
		);

		lab.resolved.length = 0;
		const existing = await tenant(reader).explain({ resource: project, action: "read" });
		const absent = await tenant(reader).explain({
			resource: { type: "project", id: "project_missing" },
			action: "read",
		});
		expect(existing).toEqual({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		expect(existing).toBe(absent);
		expect(Object.isFrozen(existing)).toBe(true);
		expect(JSON.stringify(existing)).toBe(JSON.stringify(absent));
		expect(lab.audits).toEqual([]);
		expect(lab.resolved).toEqual([reader, reader]);

		// As the target of an authorized inspector the same subject is an audited fault.
		lab.resolved.length = 0;
		expect(
			await tenant(owner).explain({ resource: project, action: "read", subject: reader }),
		).toEqual({ ok: false, code: "INSPECTION_UNAVAILABLE" });
		expect(lab.resolved).toEqual([owner, reader]);
		expect(lab.audits).toHaveLength(1);
		expect(lab.audits[0]).toMatchObject({ outcome: "unavailable", target: reader });
	});

	test("a policy store fault is unavailable and audits nothing", async () => {
		const lab = await setupVersioned();
		lab.failures.tenantReads = true;
		expect(
			await lab.sharing.forTenant({ tenantId: "tenant_c", actor: owner }).explain(request),
		).toEqual({ ok: false, code: "INSPECTION_UNAVAILABLE" });
		expect(lab.audits).toEqual([]);
	});

	test("a limiter refusal or a full slot table reads no policy state", async () => {
		const refusing = await setupVersioned({
			limiter: { acquire: async () => ({ allowed: false }) },
		});
		const before = refusing.storeCalls.count;
		// tenant_c was never loaded, so pinning its runtime would read the policy store.
		expect(
			await refusing.sharing.forTenant({ tenantId: "tenant_c", actor: owner }).explain(request),
		).toEqual({ ok: false, code: "RATE_LIMITED" });
		expect(refusing.storeCalls.count).toBe(before);

		const gate = deferred();
		const full = await setupVersioned({
			limiter: {
				acquire: async () => {
					await gate.promise;
					return { allowed: true, release: () => {} };
				},
			},
		});
		const pending = Array.from({ length: 32 }, () =>
			full.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).explain(request),
		);
		await flush();
		const held = full.storeCalls.count;
		expect(
			await full.sharing.forTenant({ tenantId: "tenant_c", actor: owner }).explain(request),
		).toEqual({ ok: false, code: "RATE_LIMITED" });
		expect(full.storeCalls.count).toBe(held);
		gate.resolve();
		await Promise.all(pending);
	});

	test("a malformed bound context is denied without loading a runtime", async () => {
		const lab = await setupVersioned();
		const before = lab.storeCalls.count;
		expect(await lab.sharing.forTenant({ tenantId: "", actor: owner }).explain(request)).toEqual({
			ok: false,
			code: "NOT_FOUND_OR_DENIED",
		});
		expect(lab.storeCalls.count).toBe(before);
	});

	test("is disabled without configuration and validates hooks at construction", async () => {
		const disabled = await setupVersioned({ inspection: false });
		expect(disabled.sharing.inspectionEnabled).toBe(false);
		expect(
			await disabled.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).explain(request),
		).toEqual({ ok: false, code: "INSPECTION_DISABLED" });
		await expect(
			setupVersioned({ inspection: { audit: { append: async () => {} }, limiter: {} } }),
		).rejects.toThrow(TypeError);
	});

	test("shares one slot table across tenant handles and policy refresh", async () => {
		const gate = deferred();
		const lab = await setupVersioned({
			limiter: {
				acquire: async () => {
					await gate.promise;
					return { allowed: true, release: () => {} };
				},
			},
		});
		const pending: Promise<InspectionResult>[] = [];
		for (let index = 0; index < MAX_ACTIVE_INSPECTIONS; index += 1) {
			pending.push(
				lab.sharing
					.forTenant({ tenantId: index % 2 === 0 ? "tenant_a" : "tenant_c", actor: owner })
					.explain(request),
			);
		}
		await flush();
		await lab.sharing.refresh();
		expect(
			await lab.sharing.forTenant({ tenantId: "tenant_c", actor: owner }).explain(request),
		).toEqual({ ok: false, code: "RATE_LIMITED" });
		gate.resolve();
		for (const result of await Promise.all(pending)) expect(result.ok).toBe(true);
		await flush();
		expect(
			(await lab.sharing.forTenant({ tenantId: "tenant_a", actor: owner }).explain(request)).ok,
		).toBe(true);
	});
});
