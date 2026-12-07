import { createHash, randomUUID } from "node:crypto";
import {
	canonicalValueJson,
	createAuthorizer,
	trustedResource,
	type BindInput,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { validOpaqueId } from "../commands.js";
import { captureImportData } from "../delegated-capture.js";

interface ImportMember {
	readonly subject: ResourceRef;
	readonly label: string;
	readonly expiresAt: string | null;
	readonly denies: readonly string[];
}
interface Commit {
	readonly planDigest: string;
	readonly chunkDigest: string;
	readonly incarnation: string;
	readonly revision: string;
	readonly appliedAt: string;
}
interface Rollback {
	readonly body: {
		readonly commit: Commit;
		readonly reviewedAt: string;
		readonly restoreEpoch: string;
		readonly assignmentsDigest: string;
		readonly denyLifting: readonly string[];
	};
	readonly rollbackDigest: string;
}
export interface ImportChunkCommand {
	readonly importId: string;
	readonly operator: ResourceRef;
	readonly planDigest: string;
	readonly manifest: {
		readonly importId: string;
		readonly ownershipRole: string;
		readonly groupSubjectTypes: readonly string[];
		readonly acknowledgeGroupDenies: boolean;
		readonly tenantId: string;
		readonly restoreEpoch: string;
		readonly resourceType: string;
		readonly configurationDigest: string;
		readonly assignmentsDigest: string;
		readonly chunks: readonly string[];
	};
	readonly chunk: {
		readonly chunkDigest: string;
		readonly body: {
			readonly resourceId: string;
			readonly owner: ResourceRef;
			readonly ownerDenies: readonly string[];
			readonly members: readonly ImportMember[];
		};
	};
	readonly chunkIndex: number;
}
export interface ImportRollbackCommand extends ImportChunkCommand {
	readonly rollback: Rollback;
	/** Explicit approval of this exact preview. */
	readonly acknowledgeDenyLifting?: string;
}
interface LiveConfiguration {
	readonly ownershipRole: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly policyVersion?: string;
	readonly policyDigest?: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly restoreEpoch: string;
	readonly inheritingTypes: readonly string[];
	readonly governedTypes: readonly string[];
	readonly groupSubjectTypes: readonly string[];
	readonly policy: RolebookPolicy;
	readonly expectedPolicy?: { readonly generation: string; readonly tenantRolesRevision: string };
}
/** Load from authoritative storage using this transaction. Lock all mutable inputs through commit. */
export type ImportAuthorityFence<T> = (
	tx: T,
	tenantId: string,
	operator: ResourceRef,
) => Promise<{
	readonly configuration: LiveConfiguration;
	readonly unrelatedAssignments: readonly {
		readonly subject: ResourceRef;
		readonly resourceId: string;
		readonly expiresAt: string | null;
		readonly rules: readonly { readonly effect: "allow" | "deny"; readonly permission: string }[];
	}[];
	readonly binding: BindInput;
	/** Earliest expiry of any operator authorization fact, or null for permanent facts. */
	readonly authorityExpiresAt: string | null;
	readonly reviewedPlanDigest: string;
	readonly reviewedRollbackDigest?: string;
}>;
interface ImportTables {
	resourceTable: string;
	tenantColumn: string;
	idColumn: string;
	revisionColumn: string;
	ownerTable: string;
	memberTable: string;
	invitationTable: string;
	idempotencyTable: string;
	revisionFloorTable: string;
	auditTable: string;
}
type Value = string | number | null;
export interface ImportSession<T> {
	readonly transaction: T;
	readonly tables: ImportTables;
	readonly receiptTable: string;
	readonly resourceType: string;
	readonly groupSubjectTypes: ReadonlySet<string>;
	readonly query: (
		sql: string,
		values: readonly Value[],
	) => Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
	readonly policyFence?: (
		tenant: string,
		expected: NonNullable<LiveConfiguration["expectedPolicy"]>,
	) => Promise<unknown>;
	readonly timestamp: (iso: string) => string | number;
	readonly now: () => Promise<string>;
	readonly barrier: (tenant: string, resourceId: string) => Promise<void>;
	readonly lock: (
		tenant: string,
		subjects: readonly ResourceRef[],
		owners: readonly ResourceRef[],
	) => Promise<boolean>;
}
function digest(value: unknown) {
	return createHash("sha256").update(canonicalValueJson(value)).digest("hex");
}
function check(condition: unknown, code = "CONFLICT"): asserts condition {
	if (!condition) throw Object.assign(new Error(code), { code });
}
export interface SharingImportResult {
	readonly replayed: boolean;
	readonly commit: Commit;
	readonly droppedExpired: number;
}
export async function writeSharingImport<T>(
	s: ImportSession<T>,
	raw: ImportChunkCommand,
	fence: ImportAuthorityFence<T>,
	reverse: boolean,
): Promise<SharingImportResult> {
	const input = raw;
	const { manifest, operator, importId, planDigest, chunk, chunkIndex } = input;
	const { tenantId, resourceType, restoreEpoch } = manifest,
		{ body, chunkDigest } = chunk;
	const { resourceId, owner, members } = body;
	const rollback = reverse ? (input as ImportRollbackCommand).rollback : undefined;
	check(!reverse || rollback);
	check(
		Number.isSafeInteger(chunkIndex) &&
			chunkIndex >= 0 &&
			digest(manifest) === planDigest &&
			digest(body) === chunkDigest &&
			manifest.chunks[chunkIndex] === chunkDigest &&
			resourceType === s.resourceType,
	);
	check(
		validOpaqueId(importId) &&
			importId === manifest.importId &&
			validOpaqueId(tenantId) &&
			validOpaqueId(resourceId) &&
			validOpaqueId(operator.type) &&
			validOpaqueId(operator.id),
	);
	await s.barrier(tenantId, resourceId);
	const live = captureImportData(await fence(s.transaction, tenantId, operator));
	const config = live.configuration;
	check(
		live.reviewedPlanDigest === planDigest &&
			digest(config) === manifest.configurationDigest &&
			config.restoreEpoch === restoreEpoch &&
			config.tenantId === tenantId &&
			config.resourceType === resourceType,
	);
	check(
		!config.inheritingTypes.includes(resourceType) && !config.governedTypes.includes(resourceType),
	);
	if (config.expectedPolicy !== undefined) check(s.policyFence);
	if (s.policyFence)
		check(config.expectedPolicy && (await s.policyFence(tenantId, config.expectedPolicy)) === true);
	check(
		config.ownershipRole === manifest.ownershipRole &&
			canonicalValueJson(manifest.groupSubjectTypes) ===
				canonicalValueJson(config.groupSubjectTypes) &&
			new Set(config.groupSubjectTypes).size === s.groupSubjectTypes.size &&
			config.groupSubjectTypes.every((type) => s.groupSubjectTypes.has(type)) &&
			!s.groupSubjectTypes.has(owner.type),
	);
	check(!s.groupSubjectTypes.has(operator.type), "DENIED");
	for (const member of members) {
		check(
			(member.subject.type !== owner.type || member.subject.id !== owner.id) &&
				Object.hasOwn(config.memberRoles, member.label) &&
				config.memberRoles[member.label] !== config.ownershipRole,
		);
		if (member.expiresAt !== null) {
			const time = Date.parse(member.expiresAt);
			check(
				Number.isFinite(time) &&
					member.expiresAt.length === 24 &&
					!member.expiresAt.startsWith("0000") &&
					new Date(time).toISOString() === member.expiresAt,
			);
		}
		check(
			!member.denies.length ||
				!s.groupSubjectTypes.has(member.subject.type) ||
				manifest.acknowledgeGroupDenies === true,
			"ACKNOWLEDGMENT_REQUIRED",
		);
	}
	const binding = live.binding;
	check(
		binding.subject.type === operator.type &&
			binding.subject.id === operator.id &&
			createAuthorizer(config.policy).check({
				...binding,
				subject: { ...binding.subject, type: operator.type, id: operator.id },
				resource: trustedResource({ type: "tenant", id: tenantId }, []),
				permission: "tenant:import",
			}).allowed,
		"DENIED",
	);
	const key = [tenantId, operator.type, operator.id, importId];
	const operation = reverse ? "import_rollback" : "import";
	const receiptKey = "tenant_id=? AND actor_type=? AND actor_id=? AND import_id=? AND operation=?";
	check(
		!(
			await s.query(
				`SELECT 1 FROM ${s.receiptTable} WHERE ${receiptKey} AND plan_digest<>? LIMIT 1`,
				[...key, operation, planDigest],
			)
		).rows.length,
	);
	const readReceipt = async (op: string) =>
		(
			await s.query(
				`SELECT digest,receipt,chunk_digest,plan_digest FROM ${s.receiptTable} WHERE ${receiptKey} AND chunk_index=?`,
				[...key, op, chunkIndex],
			)
		).rows[0];
	const fingerprint = rollback?.rollbackDigest ?? chunkDigest;
	if (rollback) {
		check(
			digest(rollback.body) === fingerprint &&
				live.reviewedRollbackDigest === fingerprint &&
				rollback.body.restoreEpoch === restoreEpoch,
		);
		check(
			!rollback.body.denyLifting.length ||
				(input as ImportRollbackCommand).acknowledgeDenyLifting === fingerprint,
			"ACKNOWLEDGMENT_REQUIRED",
		);
	}
	const previous = await readReceipt(operation);
	if (previous) {
		check((await s.lock(tenantId, [operator], [])) === true, "IDENTITY_INELIGIBLE");
		check(
			previous.digest === fingerprint &&
				previous.chunk_digest === chunkDigest &&
				previous.plan_digest === planDigest,
		);
		const result = JSON.parse(String(previous.receipt)) as SharingImportResult;
		check(result.commit.planDigest === planDigest && result.commit.chunkDigest === chunkDigest);
		await sealAuthority();
		return { ...result, replayed: true };
	}
	async function sealAuthority() {
		if (live.authorityExpiresAt === null) return;
		const deadline = Date.parse(live.authorityExpiresAt);
		check(Number.isFinite(deadline) && deadline > Date.parse(await s.now()), "DENIED");
	}
	check(Array.isArray(live.unrelatedAssignments));
	for (const row of live.unrelatedAssignments) {
		check(
			row &&
				typeof row === "object" &&
				typeof row.resourceId === "string" &&
				row.subject &&
				typeof row.subject === "object" &&
				typeof row.subject.type === "string" &&
				typeof row.subject.id === "string" &&
				(row.expiresAt === null || typeof row.expiresAt === "string") &&
				Array.isArray(row.rules),
		);
		for (const rule of row.rules)
			check(
				rule &&
					typeof rule === "object" &&
					(rule.effect === "allow" || rule.effect === "deny") &&
					typeof rule.permission === "string",
			);
	}
	check(
		digest(live.unrelatedAssignments.map(canonicalValueJson).sort()) ===
			(rollback?.body.assignmentsDigest ?? manifest.assignmentsDigest),
	);
	const subjects = new Map<string, ResourceRef>();
	for (const subject of rollback ? [operator] : [operator, owner, ...members.map((m) => m.subject)])
		subjects.set(canonicalValueJson([subject.type, subject.id]), subject);
	check(
		(await s.lock(
			tenantId,
			[...subjects].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, subject]) => subject),
			rollback ? [] : [owner],
		)) === true,
		"IDENTITY_INELIGIBLE",
	);
	const now = await s.now();
	if (rollback) {
		const reviewed = new Set(rollback.body.denyLifting);
		const permitsRemoval = (subject: ResourceRef, denies: readonly string[]) => {
			for (const row of live.unrelatedAssignments) {
				if (row.resourceId !== resourceId || (row.expiresAt !== null && row.expiresAt <= now))
					continue;
				// Direct subjects overlap only with themselves. A group can overlap any subject.
				if (
					!s.groupSubjectTypes.has(subject.type) &&
					!s.groupSubjectTypes.has(row.subject.type) &&
					(subject.type !== row.subject.type || subject.id !== row.subject.id)
				)
					continue;
				for (const rule of row.rules) {
					if (rule.effect !== "allow") continue;
					const scope = rule.permission.split(":")[0];
					const wildcard = `${scope}:*`;
					for (const permission of denies) {
						if (
							permission === rule.permission ||
							permission === wildcard ||
							(rule.permission === wildcard && permission.startsWith(`${scope}:`))
						)
							check(
								reviewed.has(permission) &&
									(input as ImportRollbackCommand).acknowledgeDenyLifting === fingerprint,
								"ACKNOWLEDGMENT_REQUIRED",
							);
					}
				}
			}
		};
		permitsRemoval(owner, body.ownerDenies);
		for (const member of members)
			if (member.expiresAt === null || member.expiresAt > now)
				permitsRemoval(member.subject, member.denies);
	}

	const {
		ownerTable,
		memberTable,
		resourceTable,
		revisionColumn,
		tenantColumn,
		idColumn,
		revisionFloorTable,
		auditTable,
	} = s.tables;
	const resourceKey = [tenantId, resourceId],
		where = "tenant_id=? AND resource_id=?";
	const appKey = `${tenantColumn}=? AND ${idColumn}=?`;
	let commit: Commit;
	let droppedExpired = 0;
	if (rollback) {
		const original = await readReceipt("import");
		check(original && original.digest === chunkDigest);
		const stored = JSON.parse(String(original.receipt)) as SharingImportResult;
		commit = stored.commit;
		droppedExpired = stored.droppedExpired;
		check(
			digest(commit) === digest(rollback.body.commit) &&
				commit.planDigest === planDigest &&
				now >= rollback.body.reviewedAt,
		);
		check(
			(
				await s.query(
					`UPDATE ${resourceTable} SET ${revisionColumn}=2 WHERE ${appKey} AND ${revisionColumn}=1 RETURNING 1`,
					resourceKey,
				)
			).rows.length === 1,
		);
		check(
			(
				await s.query(
					`DELETE FROM ${ownerTable} WHERE ${where} AND incarnation_id=? AND subject_type=? AND subject_id=? AND created_at=? AND created_by_type=? AND created_by_id=? RETURNING 1`,
					[
						...resourceKey,
						commit.incarnation,
						owner.type,
						owner.id,
						s.timestamp(commit.appliedAt),
						operator.type,
						operator.id,
					],
				)
			).rows.length === 1,
		);
		for (const member of members) {
			if (member.expiresAt !== null && member.expiresAt <= commit.appliedAt) continue;
			check(
				(
					await s.query(
						`DELETE FROM ${memberTable} WHERE ${where} AND subject_type=? AND subject_id=? AND role=? AND created_at=? AND created_by_type=? AND created_by_id=? AND ${member.expiresAt === null ? "expires_at IS NULL" : "expires_at=?"} RETURNING 1`,
						[
							...resourceKey,
							member.subject.type,
							member.subject.id,
							member.label,
							s.timestamp(commit.appliedAt),
							operator.type,
							operator.id,
							...(member.expiresAt === null ? [] : [s.timestamp(member.expiresAt)]),
						],
					)
				).rows.length === 1,
			);
		}
		check(
			!(await s.query(`SELECT 1 FROM ${memberTable} WHERE ${where} LIMIT 1`, resourceKey)).rows
				.length,
		);
		check(
			(
				await s.query(
					`UPDATE ${revisionFloorTable} SET sharing_revision=2 WHERE ${where} AND sharing_revision=1 RETURNING 1`,
					resourceKey,
				)
			).rows.length === 1,
		);
	} else {
		for (const table of [
			ownerTable,
			memberTable,
			s.tables.invitationTable,
			s.tables.idempotencyTable,
			revisionFloorTable,
		]) {
			check(
				!(await s.query(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, resourceKey)).rows.length,
			);
		}
		check(
			(
				await s.query(
					`UPDATE ${resourceTable} SET ${revisionColumn}=1 WHERE ${appKey} AND ${revisionColumn}=0 RETURNING 1`,
					resourceKey,
				)
			).rows.length === 1,
		);
		commit = { planDigest, chunkDigest, appliedAt: now, incarnation: randomUUID(), revision: "1" };
		await s.query(
			`INSERT INTO ${revisionFloorTable} (tenant_id,resource_id,sharing_revision) VALUES (?,?,1)`,
			resourceKey,
		);
		const actorTime = [s.timestamp(now), operator.type, operator.id];
		await s.query(
			`INSERT INTO ${ownerTable} (tenant_id,resource_id,subject_type,subject_id,created_at,created_by_type,created_by_id,incarnation_id) VALUES (?,?,?,?,?,?,?,?)`,
			[...resourceKey, owner.type, owner.id, ...actorTime, commit.incarnation],
		);
		for (const m of members) {
			if (m.expiresAt !== null && m.expiresAt <= now) {
				droppedExpired++;
				continue;
			}
			await s.query(
				`INSERT INTO ${memberTable} (tenant_id,resource_id,subject_type,subject_id,role,created_at,created_by_type,created_by_id,expires_at) VALUES (?,?,?,?,?,?,?,?,?)`,
				[
					...resourceKey,
					m.subject.type,
					m.subject.id,
					m.label,
					...actorTime,
					m.expiresAt === null ? null : s.timestamp(m.expiresAt),
				],
			);
		}
	}
	async function audit(action: string, subject: ResourceRef) {
		await s.query(
			`INSERT INTO ${auditTable} (tenant_id,resource_id,event_id,actor_type,actor_id,action,subject_type,subject_id,occurred_at,idempotency_key,incarnation_id,source,plan_digest) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			[
				...resourceKey,
				randomUUID(),
				operator.type,
				operator.id,
				action,
				subject.type,
				subject.id,
				s.timestamp(now),
				importId,
				commit.incarnation,
				operation,
				planDigest,
			],
		);
	}
	if (!rollback) await audit("resource.initialized", owner);
	for (const member of members)
		if (member.expiresAt === null || member.expiresAt > commit.appliedAt)
			await audit(rollback ? "member.revoked" : "member.granted", member.subject);
	if (rollback) await audit("resource.deleted", owner);
	const result = { commit, droppedExpired, replayed: false };
	check(
		(
			await s.query(
				`INSERT INTO ${s.receiptTable} (tenant_id,actor_type,actor_id,import_id,operation,chunk_index,chunk_digest,plan_digest,digest,receipt) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (tenant_id,actor_type,actor_id,import_id,operation,chunk_index) DO NOTHING RETURNING 1`,
				[
					...key,
					operation,
					chunkIndex,
					chunkDigest,
					planDigest,
					fingerprint,
					canonicalValueJson(result),
				],
			)
		).rows.length === 1,
	);
	await sealAuthority();
	return result;
}
