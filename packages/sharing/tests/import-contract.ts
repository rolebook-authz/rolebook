import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalValueJson } from "@rolebook/core";
import type {
	ImportAuthorityFence,
	ImportChunkCommand,
	ImportRollbackCommand,
	SharingImportResult,
} from "../src/internal/sharing-import.js";
function digest(value: unknown) {
	return createHash("sha256").update(canonicalValueJson(value)).digest("hex");
}
/** Independent wire fixture. The database packages can verify it without loading the planner. */
export async function exerciseImport<T>(
	apply: (
		input: ImportChunkCommand,
		fence: ImportAuthorityFence<T>,
	) => Promise<SharingImportResult>,
	rollback: (
		input: ImportRollbackCommand,
		fence: ImportAuthorityFence<T>,
	) => Promise<SharingImportResult>,
	mutate: (revision: number) => Promise<void>,
	probe?: (input: ImportChunkCommand, fence: ImportAuthorityFence<T>) => Promise<void>,
) {
	const tenantId = "org",
		operator = { type: "user", id: "operator" };
	const configuration = {
		memberRoles: { reader: "reader" },
		ownershipRole: "owner",
		tenantId,
		resourceType: "document",
		restoreEpoch: "first",
		groupSubjectTypes: ["team"],
		expectedPolicy: { generation: "1", tenantRolesRevision: "0" },
		inheritingTypes: [],
		governedTypes: [],
		policy: {
			resources: { tenant: { actions: ["import"] } },
			roles: {
				admin: { scope: "tenant", rules: [{ effect: "allow", permission: "tenant:import" }] },
			},
		},
	} as const;
	const member = {
		label: "reader",
		subject: { type: "user", id: "reader" },
		denies: ["document:read"],
		expiresAt: null,
	};
	const body = {
		resourceId: "book",
		owner: { type: "user", id: "owner" },
		ownerDenies: [],
		members: [
			member,
			{
				...member,
				subject: { ...member.subject, id: "expired" },
				expiresAt: "2000-01-01T00:00:00.000Z",
			},
		],
	};
	const chunk = { body, chunkDigest: digest(body) };
	const secondBody = {
		...body,
		resourceId: "other",
		owner: operator,
		members: [{ ...member, subject: { type: "team", id: "readers" } }],
	};
	const second = { body: secondBody, chunkDigest: digest(secondBody) };
	const manifest = {
		importId: "batch",
		ownershipRole: configuration.ownershipRole,
		groupSubjectTypes: configuration.groupSubjectTypes,
		acknowledgeGroupDenies: true,
		tenantId,
		resourceType: "document",
		restoreEpoch: "first",
		configurationDigest: digest(configuration),
		assignmentsDigest: digest([]),
		chunks: [chunk.chunkDigest, second.chunkDigest],
	};
	const input = {
		importId: "batch",
		operator,
		manifest,
		chunk,
		chunkIndex: 0,
		planDigest: digest(manifest),
	};
	const authority = {
		configuration,
		binding: {
			subject: operator,
			assignments: [
				{
					subject: operator,
					role: "admin",
					scope: { resource: { type: "tenant", id: tenantId }, appliesTo: "self" as const },
				},
			],
		},
		reviewedPlanDigest: input.planDigest,
		authorityExpiresAt: "9999-12-31T23:59:59.999Z",
		unrelatedAssignments: [],
	};
	const fence = async () => authority;
	await expect(
		apply(input, async () => ({ ...authority, binding: { subject: operator, assignments: [] } })),
	).rejects.toThrow("DENIED");
	await expect(
		apply(input, async () => ({
			...authority,
			configuration: { ...configuration, restoreEpoch: "next" },
		})),
	).rejects.toThrow("CONFLICT");
	await expect(
		apply({ ...input, chunk: { ...chunk, body: { ...body, owner: operator } } }, fence),
	).rejects.toThrow("CONFLICT");
	await expect(
		apply(input, async () => ({ ...authority, authorityExpiresAt: "2000-01-01T00:00:00.000Z" })),
	).rejects.toThrow("DENIED");
	const assignments = [
		{
			resourceId: "book",
			subject: member.subject,
			expiresAt: null,
			rules: [{ effect: "allow", permission: "document:*" }],
		},
	] as const;
	await expect(
		apply(input, async () => ({ ...authority, unrelatedAssignments: assignments })),
	).rejects.toThrow("CONFLICT");
	async function applyAs(actor: typeof operator) {
		return apply({ ...input, operator: actor }, async () => ({
			...authority,
			binding: {
				subject: actor,
				assignments: authority.binding.assignments.map((a) => ({ ...a, subject: actor })),
			},
		}));
	}
	await expect(applyAs({ type: "team", id: "operator" })).rejects.toThrow("DENIED");
	await expect(applyAs({ type: "user", id: "ineligible" })).rejects.toThrow("IDENTITY_INELIGIBLE");
	const next = { ...input, chunk: second, chunkIndex: 1 };
	const unacknowledged = { ...manifest, acknowledgeGroupDenies: false };
	const unapprovedPlan = digest(unacknowledged);
	await expect(
		apply({ ...next, manifest: unacknowledged, planDigest: unapprovedPlan }, async () => ({
			...authority,
			reviewedPlanDigest: unapprovedPlan,
		})),
	).rejects.toThrow("ACKNOWLEDGMENT_REQUIRED");
	await probe?.(input, fence);
	for (const invalid of [
		{ ...member, subject: body.owner },
		{ ...member, label: "unknown" },
		{ ...member, expiresAt: "tomorrow" },
	]) {
		const invalidBody = { ...body, members: [invalid] };
		const chunkDigest = digest(invalidBody);
		const manifest = { ...input.manifest, chunks: [chunkDigest] };
		const planDigest = digest(manifest);
		await expect(
			apply(
				{ ...input, manifest, planDigest, chunk: { body: invalidBody, chunkDigest } },
				async () => ({ ...authority, reviewedPlanDigest: planDigest }),
			),
		).rejects.toThrow("CONFLICT");
	}
	const applied = await apply(input, fence);
	// Even a free chunk slot cannot be claimed by a different approved plan.
	const changed = { ...manifest, chunks: [second.chunkDigest, second.chunkDigest] };
	await expect(
		apply({ ...next, manifest: changed, planDigest: digest(changed) }, async () => ({
			...authority,
			reviewedPlanDigest: digest(changed),
		})),
	).rejects.toThrow("CONFLICT");
	// The authenticated operator is also the mapped owner of the second resource.
	expect((await apply(next, fence)).replayed).toBe(false);
	expect((await apply(next, fence)).replayed).toBe(true);

	expect(applied).toMatchObject({
		replayed: false,
		droppedExpired: 1,
		commit: { revision: "1", planDigest: input.planDigest },
	});
	await expect(apply({ ...input, importId: "second" }, fence)).rejects.toThrow("CONFLICT");
	const otherBody = { ...body, resourceId: "other" },
		otherDigest = digest(otherBody);
	const otherManifest = { ...manifest, chunks: [otherDigest] },
		otherPlan = digest(otherManifest);
	await expect(
		apply(
			{
				...input,
				manifest: otherManifest,
				planDigest: otherPlan,
				chunk: { body: otherBody, chunkDigest: otherDigest },
			},
			async () => ({ ...authority, reviewedPlanDigest: otherPlan }),
		),
	).rejects.toThrow("CONFLICT");
	const preview = {
		commit: applied.commit,
		reviewedAt: applied.commit.appliedAt,
		restoreEpoch: "first",
		assignmentsDigest: digest(assignments.map(canonicalValueJson).sort()),
		denyLifting: ["document:read"],
	};
	const reverse = { ...input, rollback: { body: preview, rollbackDigest: digest(preview) } };
	const approved = async () => ({
		...authority,
		unrelatedAssignments: assignments,
		reviewedRollbackDigest: reverse.rollback.rollbackDigest,
	});
	await expect(rollback(reverse, approved)).rejects.toThrow("ACKNOWLEDGMENT_REQUIRED");
	const missingRisk = { ...preview, denyLifting: [] };
	const missingDigest = digest(missingRisk);
	await expect(
		rollback(
			{
				...input,
				rollback: { body: missingRisk, rollbackDigest: missingDigest },
				acknowledgeDenyLifting: missingDigest,
			},
			async () => ({ ...(await approved()), reviewedRollbackDigest: missingDigest }),
		),
	).rejects.toThrow("ACKNOWLEDGMENT_REQUIRED");
	const acknowledged = { ...reverse, acknowledgeDenyLifting: reverse.rollback.rollbackDigest };
	await mutate(2);
	expect((await apply(input, fence)).replayed).toBe(true);
	await expect(rollback(acknowledged, approved)).rejects.toThrow("CONFLICT");
	await mutate(1);
	expect((await rollback(acknowledged, approved)).replayed).toBe(false);
	expect((await rollback(acknowledged, approved)).replayed).toBe(true);
	expect((await apply(input, fence)).replayed).toBe(true);
}
