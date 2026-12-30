import { createHash } from "node:crypto";
import { canonicalValueJson, trustedResource, type ResourceRef } from "@rolebook/core";
import {
	assessCutover,
	createShadowComparison,
	planSharingImport,
	planSharingImportRollback,
	type FalseAllowAcknowledgment,
	type SharingImportSource,
	type SharingImportCommit,
	type SharingImportAssignment,
} from "@rolebook/migrate";
import {
	importSharingResourcesInTransaction,
	rollbackSharingImportInTransaction,
	type SqliteSharingAdapter,
	type ImmediateSqliteTransaction,
} from "../../sharing-sqlite/dist/index.js";
import {
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
	type InvitationTokenProtector,
} from "../../sharing/dist/index.js";

/** The application owns the legacy export, authority tables and reviewed approvals. */
export function reviewSharingImport(
	exported: SharingImportSource,
	cases: readonly {
		readonly subject: ResourceRef;
		readonly resourceId: string;
		readonly permission: string;
		readonly legacy: "allow" | "deny";
	}[],
	reviewedAt: string,
	acknowledgments: readonly FalseAllowAcknowledgment[],
) {
	// Both evaluations consume the same application export, including the reviewed role labels.
	const source: SharingImportSource = JSON.parse(canonicalValueJson(exported));
	const planned = planSharingImport(source);
	if (!planned.ok) throw Error(planned.issues[0]?.code);
	const { plan } = planned;
	// This application's legacy schema grants directly to users. Its shadow matrix would
	// be incomplete if a second assignment store or group principals also granted access.
	if (
		source.target.unrelatedAssignments.length ||
		plan.chunks.some(({ body }) =>
			body.members.some((m) => source.target.groupSubjectTypes.includes(m.subject.type)),
		)
	)
		throw Error("Shadow review requires the full assignment and principal projection");
	// Sample IDs are positions in this ordered matrix. Hash and evaluate the same snapshot,
	// including each legacy observation and the time used to filter expired memberships.
	const review = canonicalValueJson({ planDigest: plan.planDigest, cases, reviewedAt });
	const matrix: typeof cases = JSON.parse(review).cases;
	const shadow = createShadowComparison({
		policy: source.target.policy,
		maxSamples: 128,
		runId: createHash("sha256").update(review, "utf8").digest("hex"),
	});
	for (const sample of matrix) {
		const resource = trustedResource(
			{ type: source.target.resourceType, id: sample.resourceId },
			[],
		);
		const body = plan.chunks.find((chunk) => chunk.body.resourceId === sample.resourceId)?.body;
		if (!body) throw Error("Unknown review resource");
		const rows = [
			{ subject: body.owner, role: source.target.ownershipRole },
			...body.members
				.filter((m) => m.expiresAt === null || m.expiresAt > reviewedAt)
				.map((m) => ({ subject: m.subject, role: source.target.memberRoles[m.label] as string })),
		];
		shadow.compare({
			request: {
				subject: sample.subject,
				resource,
				permission: sample.permission,
				// Sharing binds this subject's rows only. Groups were excluded above.
				assignments: rows
					.filter(
						({ subject }) =>
							subject.type === sample.subject.type && subject.id === sample.subject.id,
					)
					.map((row) => ({
						...row,
						scope: {
							resource: { type: source.target.resourceType, id: sample.resourceId },
							appliesTo: "self",
						},
					})),
			},
			legacy: sample.legacy,
			comparability: {
				kind: "attested",
				rolebookSnapshot: plan.planDigest,
				legacySnapshot: plan.planDigest,
				rolebookTime: reviewedAt,
				legacyTime: reviewedAt,
			},
		});
	}
	const report = shadow.report();
	return {
		plan,
		report,
		cutover: assessCutover({
			report,
			explainedFalseAllows: acknowledgments,
			falseDenyBudget: 0,
			dispositions: { false_allow: "Reviewed intentional differences recorded by sample ID." },
		}),
	};
}
type Configuration = Omit<
	SharingImportSource["target"],
	"unrelatedAssignments" | "incarnations" | "priorMemberships"
>;
export function sharingImportApplication(
	configuration: Configuration,
	identity: TenantIdentityAdapter,
	invitationTokens: InvitationTokenProtector,
	adapter: SqliteSharingAdapter,
	review: ReturnType<typeof reviewSharingImport>,
	operator: ResourceRef,
) {
	const configurationJson = canonicalValueJson(configuration);
	const sharing = createSharing({
		identity,
		invitationTokens,
		definition: defineSharing({
			policy: configuration.policy,
			resources: {
				document: {
					adapter,
					ownershipRole: configuration.ownershipRole,
					memberRoles: configuration.memberRoles,
					actions: { read: "document:read" },
					management: {
						members: "document:edit",
						invitations: "document:edit",
						ownership: "document:edit",
					},
				},
			},
		}),
	});
	const { plan, cutover } = review;
	if (!cutover.ready) throw Error("Review shadow differences before applying");
	// This recipe stores its complete live configuration and expanded unrelated assignments as
	// tenant-scoped JSON. SQLite's write lock fences these and the operator grant through commit.
	const fence = async (tx: ImmediateSqliteTransaction, tenant: string, actor: ResourceRef) => {
		const row = (
			await tx.query(
				"SELECT configuration, assignments, approved_plan, approved_rollback FROM import_authority WHERE tenant=?",
				[tenant],
			)
		).rows[0];
		const grants = await tx.query(
			"SELECT role FROM import_operator WHERE tenant=? AND subject_type=? AND subject_id=?",
			[tenant, actor.type, actor.id],
		);
		if (!row || canonicalValueJson(JSON.parse(String(row.configuration))) !== configurationJson)
			throw Error("CONFLICT");
		return {
			authorityExpiresAt: null,
			configuration: JSON.parse(configurationJson) as Configuration,
			unrelatedAssignments: JSON.parse(String(row.assignments)) as SharingImportAssignment[],
			binding: {
				subject: actor,
				assignments: grants.rows.map((grant) => ({
					subject: actor,
					role: String(grant.role),
					scope: { resource: { type: "tenant", id: tenant }, appliesTo: "self" as const },
				})),
			},
			reviewedPlanDigest: String(row.approved_plan),
			reviewedRollbackDigest: String(row.approved_rollback),
		};
	};
	function command(chunkIndex: number) {
		const chunk = plan.chunks[chunkIndex];
		if (!chunk) throw Error("Unknown chunk");
		return {
			operator,
			planDigest: plan.planDigest,
			manifest: plan.manifest,
			chunk,
			chunkIndex,
			importId: plan.manifest.importId,
		};
	}
	return {
		sharing,
		apply: (index: number) => importSharingResourcesInTransaction(adapter, command(index), fence),
		previewRollback: (
			index: number,
			commit: SharingImportCommit,
			current: {
				incarnation: string | null;
				revision: string;
				restoreEpoch: string;
				reviewedAt: string;
				unrelatedAssignments: readonly SharingImportAssignment[];
			},
		) => planSharingImportRollback({ plan, chunkIndex: index, commit, ...current }),
		rollback: (
			index: number,
			rollback: Extract<ReturnType<typeof planSharingImportRollback>, { ok: true }>["plan"],
			acknowledgeDenyLifting?: string,
		) =>
			rollbackSharingImportInTransaction(
				adapter,
				{ ...command(index), rollback, ...(acknowledgeDenyLifting && { acknowledgeDenyLifting }) },
				fence,
			),
	};
}
