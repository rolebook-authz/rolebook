import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import { MAX_IMPACT_PAIRS } from "../src/policy-store.js";
import {
	contractPolicy,
	createPolicyLab,
	editor,
	owner,
	projectRef,
	viewer,
} from "./policy-harness.js";

const actor = owner;

function gainedAndLost() {
	const base = contractPolicy("contract-v1");
	return definePolicy({
		version: "contract-shift",
		resources: base.resources,
		roles: {
			...base.roles,
			project_viewer: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:update" },
				],
			},
		},
	});
}

describe("policy impact", () => {
	test("an inline preview never makes an unsaved digest addressable", async () => {
		const lab = await createPolicyLab();
		lab.seed(projectRef.id, [{ subject: viewer, role: "viewer" }]);
		const query = { tenantId: "tenant_a", pairs: [{ subject: viewer, resource: projectRef }] };
		const policy = contractPolicy("contract-v2");
		const result = await lab.sharing.policies.previewImpact({ ...query, candidate: { policy } });
		if (!result.ok) throw Error(result.code);
		const candidate = result.candidate.digest;
		for (const sharing of [lab.sharing, await lab.open()]) {
			expect((await sharing.policies.previewImpact({ ...query, candidate })).code).toBe(
				"VERSION_NOT_FOUND",
			);
		}
		expect((await lab.sharing.policies.saveDraft({ policy, actor })).ok).toBe(true);
		expect((await lab.sharing.policies.previewImpact({ ...query, candidate })).code).toBe(
			"PREVIEWED",
		);
	});

	test("governance inspection is compared once even when aliased", async () => {
		const initial = contractPolicy("contract-v1");
		const permission = "project:see_requests";
		if (!initial.resources.project || !initial.roles.project_viewer)
			throw new Error("Missing project fixture");
		const policy = definePolicy({
			...initial,
			resources: { project: { actions: [...initial.resources.project.actions, "see_requests"] } },
		} as never);
		const changed = definePolicy({
			...policy,
			roles: {
				...policy.roles,
				project_viewer: {
					scope: "project",
					rules: [...initial.roles.project_viewer.rules, { effect: "allow", permission }],
				},
			},
		} as never);
		for (const [active, candidate, allowed] of [
			[policy, changed, true],
			[changed, policy, false],
		] as const) {
			const lab = await createPolicyLab({ policy: active, governanceInspect: permission });
			lab.seed(projectRef.id, [{ subject: viewer, role: "viewer" }]);
			const result = await lab.sharing.policies.previewImpact({
				tenantId: "tenant_a",
				candidate: { policy: candidate },
				pairs: [{ subject: viewer, resource: projectRef }],
			});
			if (!result.ok) throw Error(result.code);
			expect(result.changes).toMatchObject([
				{ label: "management.governanceInspect", permission, after: { allowed } },
			]);
		}
		const lab = await createPolicyLab({ governanceInspect: "project:comment" });
		lab.seed(projectRef.id, [{ subject: viewer, role: "viewer" }]);
		const result = await lab.sharing.policies.previewImpact({
			tenantId: "tenant_a",
			candidate: { policy: contractPolicy("contract-v2") },
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		if (!result.ok) throw Error(result.code);
		expect(result.changes).toHaveLength(1);
	});

	test("preview records subjects and resources it cannot evaluate", async () => {
		const lab = await createPolicyLab();
		lab.adapter.seed({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			resource: trustedResource(projectRef),
			owner,
			memberships: [
				{ subject: viewer, role: "viewer", expiresAt: new Date("2026-01-01T00:00:00.000Z") },
			],
		});
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [
				{ subject: { type: "user", id: "stranger" }, resource: projectRef },
				{ subject: viewer, resource: { type: "project", id: "missing" } },
				{ subject: viewer, resource: projectRef },
			],
		});
		expect(impact.ok).toBe(true);
		if (!impact.ok) return;
		expect(impact.unevaluable).toEqual([
			{
				subject: { type: "user", id: "stranger" },
				resource: projectRef,
				reason: "SUBJECT_INELIGIBLE",
			},
			{
				subject: viewer,
				resource: { type: "project", id: "missing" },
				reason: "RESOURCE_NOT_FOUND",
			},
		]);
		expect(impact.summary.pairsEvaluated).toBe(1);
	});

	test("preview resolves each subject once however many pairs name it", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [
			{ subject: viewer, role: "viewer" },
			{ subject: editor, role: "editor" },
		]);
		lab.seed("project_2", [{ subject: viewer, role: "viewer" }]);
		const saved = await lab.sharing.policies.saveDraft({ policy: gainedAndLost(), actor });
		if (!saved.ok) throw new Error(saved.code);
		let resolutions = 0;
		const lookup = lab.groups.get.bind(lab.groups);
		lab.groups.get = (key) => {
			resolutions += 1;
			return lookup(key);
		};
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [
				{ subject: viewer, resource: projectRef },
				{ subject: viewer, resource: { type: "project", id: "project_2" } },
				{ subject: editor, resource: projectRef },
			],
		});
		expect(impact).toMatchObject({ ok: true, summary: { pairsEvaluated: 3 } });
		expect(resolutions).toBe(2);
		resolutions = 0;
		const sampled = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			sample: { subjects: [viewer], resourceType: "project", perSubjectLimit: 10 },
		});
		expect(sampled).toMatchObject({ ok: true, summary: { pairsEvaluated: 2 } });
		expect(resolutions).toBe(1);
	});

	test("pairs mode reports gained and lost grants and subject counts", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const saved = await lab.sharing.policies.saveDraft({ policy: gainedAndLost(), actor });
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const before = lab.sharing.current();
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		expect(impact.ok).toBe(true);
		if (!impact.ok) return;
		expect(impact.summary.subjectsGaining).toBe(1);
		expect(impact.summary.subjectsLosing).toBe(1);
		expect(impact.summary.grantsGained).toBeGreaterThan(0);
		expect(impact.summary.grantsLost).toBeGreaterThan(0);
		expect(
			impact.changes.some((change) => change.label === "comment" && !change.after.allowed),
		).toBe(true);
		expect(impact.changes.some((change) => change.label === "update" && change.after.allowed)).toBe(
			true,
		);
		expect(lab.sharing.current()).toMatchObject({
			generation: before.generation,
			digest: before.digest,
		});
	});

	test("sample mode reads at most one candidate page per subject", async () => {
		const lab = await createPolicyLab();
		lab.seed("project_1");
		lab.seed("project_2");
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		let pages = 0;
		const list = lab.adapter.listCandidates.bind(lab.adapter);
		lab.adapter.listCandidates = async (input) => {
			pages += 1;
			return list(input);
		};
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			sample: { subjects: [viewer, editor], resourceType: "project", perSubjectLimit: 1 },
		});
		expect(impact.ok).toBe(true);
		expect(pages).toBe(2);
	});

	test("preview bounds are refused before any callback", async () => {
		const lab = await createPolicyLab();
		const digest = lab.sharing.current().digest;
		const reads = lab.adapterReads;
		const entered = lab.principalEntered;
		const pointerReads = lab.counts.readActivePointer ?? 0;
		const empty = await lab.sharing.policies.previewImpact({
			candidate: digest,
			tenantId: "tenant_a",
			pairs: [],
		});
		const oversized = Array.from({ length: MAX_IMPACT_PAIRS + 1 }, () => ({
			subject: viewer,
			resource: projectRef,
		}));
		const tooMany = await lab.sharing.policies.previewImpact({
			candidate: digest,
			tenantId: "tenant_a",
			pairs: oversized,
		});
		const both = await lab.sharing.policies.previewImpact({
			candidate: digest,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
			sample: { subjects: [viewer], resourceType: "project", perSubjectLimit: 1 },
		} as never);
		expect(empty).toMatchObject({ ok: false, code: "PREVIEW_TOO_LARGE" });
		expect(tooMany).toMatchObject({ ok: false, code: "PREVIEW_TOO_LARGE" });
		expect(both).toMatchObject({ ok: false, code: "INVALID_PREVIEW_INPUT" });
		expect(lab.adapterReads).toBe(reads);
		expect(lab.principalEntered).toBe(entered);
		expect(lab.counts.readActivePointer ?? 0).toBe(pointerReads);
	});

	test("preview never writes", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		let applies = 0;
		const apply = lab.adapter.applyMutation.bind(lab.adapter);
		lab.adapter.applyMutation = async (input) => {
			applies += 1;
			return apply(input);
		};
		const before = {
			generation: lab.sharing.current().generation,
			saveVersion: lab.counts.saveVersion ?? 0,
			activate: lab.counts.activate ?? 0,
			writeTenantRole: lab.counts.writeTenantRole ?? 0,
			deleteTenantRole: lab.counts.deleteTenantRole ?? 0,
			audit: (await lab.store.listAudit({ limit: 100 })).events.length,
		};
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		expect(impact.ok).toBe(true);
		expect(applies).toBe(0);
		expect(lab.counts.saveVersion ?? 0).toBe(before.saveVersion);
		expect(lab.counts.activate ?? 0).toBe(before.activate);
		expect(lab.counts.writeTenantRole ?? 0).toBe(before.writeTenantRole);
		expect(lab.counts.deleteTenantRole ?? 0).toBe(before.deleteTenantRole);
		expect(lab.sharing.current().generation).toBe(before.generation);
		expect((await lab.store.listAudit({ limit: 100 })).events.length).toBe(before.audit);
	});

	test("preview evaluates both versions on one state snapshot", async () => {
		const lab = await createPolicyLab();
		lab.seed("project_1", [{ subject: viewer, role: "viewer" }]);
		lab.seed("project_2", [{ subject: editor, role: "editor" }]);
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const reads = lab.adapterReads;
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [
				{ subject: viewer, resource: projectRef },
				{ subject: editor, resource: { type: "project", id: "project_2" } },
			],
		});
		expect(impact.ok).toBe(true);
		if (impact.ok) expect(impact.summary.pairsEvaluated).toBe(2);
		expect(lab.adapterReads - reads).toBe(2);
	});

	test("preview reports custom roles that lose availability", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:commenter",
				template: "viewer",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:comment" },
				],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true });
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:reader",
				template: "viewer",
				rules: [{ effect: "allow", permission: "project:read" }],
				expectedRevision: "1",
				actor,
			}),
		).toMatchObject({ ok: true });
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const impact = await lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		expect(impact.ok).toBe(true);
		if (!impact.ok) return;
		expect(impact.customRolesLosingAvailability).toEqual(["custom:commenter"]);
	});

	test("previewCustomRoles pages tenants and reports status changes only", async () => {
		const lab = await createPolicyLab();
		const rules = [
			{ effect: "allow" as const, permission: "project:read" },
			{ effect: "allow" as const, permission: "project:comment" },
		];
		for (const tenantId of ["tenant_a", "tenant_c"] as const) {
			expect(
				await lab.sharing.customRoles.define({
					tenantId,
					resourceType: "project",
					name: "custom:commenter",
					template: "viewer",
					rules,
					expectedRevision: "0",
					actor,
				}),
			).toMatchObject({ ok: true });
			expect(
				await lab.sharing.customRoles.define({
					tenantId,
					resourceType: "project",
					name: "custom:reader",
					template: "viewer",
					rules: [{ effect: "allow", permission: "project:read" }],
					expectedRevision: "1",
					actor,
				}),
			).toMatchObject({ ok: true });
		}
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const first = await lab.sharing.policies.previewCustomRoles({
			candidate: saved.digest,
			limit: 1,
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.tenants).toHaveLength(1);
		expect(first.nextCursor).toEqual(expect.any(String));
		if (first.nextCursor === undefined) return;
		expect(first.tenants[0]?.roles.map((role) => role.name)).toEqual(["custom:commenter"]);
		expect(first.tenants[0]?.roles[0]).toMatchObject({
			activeStatus: "available",
			candidateStatus: "exceeds_template",
			permissionsAboveTemplate: ["project:comment"],
		});
		const second = await lab.sharing.policies.previewCustomRoles({
			candidate: saved.digest,
			limit: 1,
			cursor: first.nextCursor,
		});
		expect(second.ok).toBe(true);
		if (!second.ok || !first.tenants[0]) return;
		expect(second.tenants.map((tenant) => tenant.tenantId)).toEqual(
			first.tenants[0].tenantId === "tenant_a" ? ["tenant_c"] : ["tenant_a"],
		);
		expect(second.nextCursor).toBeUndefined();
	});

	test("a candidate document is compared in memory: no version row and no audit event", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		expect(
			await lab.sharing.customRoles.define({
				tenantId: "tenant_a",
				resourceType: "project",
				name: "custom:commenter",
				template: "viewer",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:comment" },
				],
				expectedRevision: "0",
				actor,
			}),
		).toMatchObject({ ok: true });
		const before = {
			saveVersion: lab.counts.saveVersion ?? 0,
			versions: (await lab.store.listVersions({ limit: 100 })).versions.length,
			audit: (await lab.store.listAudit({ limit: 100 })).events.length,
		};
		const candidate = { policy: gainedAndLost() };
		const impact = await lab.sharing.policies.previewImpact({
			candidate,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		expect(impact).toMatchObject({ ok: true, summary: { subjectsGaining: 1, subjectsLosing: 1 } });
		const narrowed = await lab.sharing.policies.previewImpact({
			candidate: { policy: contractPolicy("contract-v2") },
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		expect(narrowed).toMatchObject({
			ok: true,
			customRolesLosingAvailability: ["custom:commenter"],
		});
		const roles = await lab.sharing.policies.previewCustomRoles({
			candidate: { policy: contractPolicy("contract-v2") },
			limit: 10,
		});
		expect(roles).toMatchObject({
			ok: true,
			tenants: [{ tenantId: "tenant_a", roles: [{ name: "custom:commenter" }] }],
		});
		expect(lab.counts.saveVersion ?? 0).toBe(before.saveVersion);
		expect((await lab.store.listVersions({ limit: 100 })).versions).toHaveLength(before.versions);
		expect((await lab.store.listAudit({ limit: 100 })).events).toHaveLength(before.audit);
		// An invalid or incompatible document is refused before anything is read.
		for (const policy of [
			{ resources: {}, roles: "x" },
			{ ...gainedAndLost(), resources: {} },
		]) {
			const refused = await lab.sharing.policies.previewImpact({
				candidate: { policy: policy as never },
				tenantId: "tenant_a",
				pairs: [{ subject: viewer, resource: projectRef }],
			});
			expect(refused.ok).toBe(false);
			const listed = await lab.sharing.policies.previewCustomRoles({
				candidate: { policy: policy as never },
				limit: 1,
			});
			expect(listed.ok).toBe(false);
		}
		expect(
			await lab.sharing.policies.previewImpact({
				candidate: null as never,
				tenantId: "tenant_a",
				pairs: [{ subject: viewer, resource: projectRef }],
			}),
		).toEqual({ ok: false, code: "INVALID_PREVIEW_INPUT" });
	});

	test("preview uses one timestamp for both evaluations", async () => {
		const lab = await createPolicyLab();
		const expiresAt = new Date(lab.now().getTime() + 1);
		lab.adapter.seed({
			tenantId: "tenant_a",
			resourceId: projectRef.id,
			resource: trustedResource(projectRef),
			owner,
			memberships: [{ subject: viewer, role: "viewer", expiresAt }],
		});
		let release: () => void = () => undefined;
		lab.principalWait = new Promise<void>((resolve) => {
			release = resolve;
		});
		const preview = lab.sharing.policies.previewImpact({
			candidate: lab.sharing.current().digest,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		const started = Date.now();
		while (!lab.principalEntered && Date.now() - started < 1_000) {
			await Promise.resolve();
		}
		expect(lab.principalEntered).toBe(true);
		lab.advance(2);
		release();
		const impact = await preview;
		expect(impact.ok).toBe(true);
		if (!impact.ok) return;
		expect(impact.changes).toEqual([]);
		expect(impact.summary.grantsLost).toBe(0);
		expect(impact.summary.pairsEvaluated).toBe(1);
	});

	test("preview reports the generation it evaluated when a publish lands while the candidate loads", async () => {
		const lab = await createPolicyLab();
		lab.seed(undefined, [{ subject: viewer, role: "viewer" }]);
		const saved = await lab.sharing.policies.saveDraft({
			policy: contractPolicy("contract-v2"),
			actor,
		});
		expect(saved.ok).toBe(true);
		if (!saved.ok) return;
		const evaluated = lab.sharing.current();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let held = false;
		let waiting = false;
		lab.hooks.readVersion = async (input) => {
			const stored = await lab.inner.readVersion(input);
			if (!held && input.digest === saved.digest) {
				held = true;
				waiting = true;
				await gate;
			}
			return stored;
		};
		const preview = lab.sharing.policies.previewImpact({
			candidate: saved.digest,
			tenantId: "tenant_a",
			pairs: [{ subject: viewer, resource: projectRef }],
		});
		for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) await Promise.resolve();
		expect(waiting).toBe(true);
		expect(
			await lab.sharing.policies.publish({
				digest: saved.digest,
				expectedGeneration: evaluated.generation,
				actor,
			}),
		).toMatchObject({ ok: true, code: "ACTIVATED", generation: "2" });
		release();
		const impact = await preview;
		expect(impact.ok).toBe(true);
		if (!impact.ok) return;
		expect(impact.active).toEqual({ generation: evaluated.generation, digest: evaluated.digest });
		expect(impact.candidate).toEqual({ digest: saved.digest });
		expect(impact.changes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					permission: "project:comment",
					before: expect.objectContaining({ allowed: true }),
					after: expect.objectContaining({ allowed: false }),
				}),
			]),
		);
		expect(lab.sharing.current()).toMatchObject({ generation: "2", digest: saved.digest });
	});
});
