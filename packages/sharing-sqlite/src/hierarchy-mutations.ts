import { canonicalValueJson, type ResourceRef } from "@rolebook/core";
import {
	type ApplyMutationRequest,
	type ApplyMutationResult,
	ConsistencyUnavailableError,
	type SharingMutationResult,
	validOpaqueId,
} from "@rolebook/sharing";
import {
	captureLocalIdentity,
	DelegationUnavailableError,
	decodeStoreId,
	type EnrolledMutationIO,
	establishInheritedReadPoint,
	type HierarchyAdmissionRow,
	type HierarchyMutationEntry,
	HierarchyUnavailableError,
	type LocalIdentityResolution,
	localIdentityFailure,
	MAX_ENROLLED_MUTATION_PRINCIPALS,
	MAX_ENROLLED_MUTATION_SEEDS,
	MAX_GOVERNED_ENROLLED_PRINCIPALS,
	MAX_GOVERNED_ENROLLED_SEEDS,
	parseInvitationToken,
	proveBootstrapRow,
	refuseGovernedDirectMutation,
	requireTenantPolicyIdentity,
	runtimeTenantIdentity,
	sameTenantPolicyIdentity,
	validateProtocol1IssuerFacts,
	sameTypeSet,
} from "@rolebook/sharing/internal/transaction-runtime";
import { readSqliteAuthorizationClock, sealSqliteAuthorization } from "./authorization-clock.js";
/**
 * SQLite enrolled membership / ownership / invitation writer (twin of the PostgreSQL module). The
 * sentinel's ONE `BEGIN IMMEDIATE` transaction already holds the database write lock (every R/P
 * "lock" is that exclusion plus the same canonical order of reads); the order of evidence is the
 * PostgreSQL one: H → R (bootstrap row via the bound provider, target row, candidate invitation
 * row) → G/T (qualified provider; admission/receipt/runtime/configuration/bootstrap digest) →
 * bootstrap row proof → the Sharing planner with E/I seed fences + re-resolution → apply: P,
 * effects, J, A.membership_revision, commit fences, lease-clock seal.
 */
import { governedEffectGrant, type GovernedEffectGrant } from "./governance-effect-grant.js";
import {
	admitSqliteGroupGraph,
	compareSqliteGroupLineage,
	lockSqliteGraphSubjects,
	qualifySqliteGraphPrincipal,
} from "./group-graph-fence.js";
import { lockSqliteBootstrapRow } from "./hierarchy-bootstrap.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import {
	type SqliteProjectionFences,
	sqliteHierarchyReadBinding,
	sqliteHierarchyReadConfiguration,
} from "./hierarchy-reads.js";
import { sqliteExpiryMilliseconds } from "./hierarchy-store.js";
import type { HookedTransaction } from "./mutation-transaction.js";
import { applyEnrolledSqlMutation } from "./mutations.js";
import { sqliteQualifiedPolicyProvider } from "./policy-catalog.js";
import { readAccessInTransaction, readInvitationInTransaction } from "./reads.js";
import { asString, first } from "./rows.js";
import { quoteIdentifier } from "./schema.js";
import { isRetryableBusyError, type ParameterizedSqliteExecutor, type SqlRow } from "./sql.js";
import {
	lockExpectedResource,
	readIdempotency,
	recordIdempotency,
	resourceRow,
	type SqliteAdapterContext,
} from "./statements.js";

const MAX_LIFETIME_MS = 5_000;
const main = (table: string) => quoteIdentifier(["main", table]);
const refKey = (ref: { readonly type: string; readonly id: string }) =>
	JSON.stringify([ref.type, ref.id]);

/**
 * A first, still-unconsumed acceptance carries its creator. Once `consumed_at` is set the creator
 * is historical and is not a lineage subject of this attempt, matching the ordinary writer.
 */
function acceptanceCreator(kind: string, row: SqlRow | undefined): ResourceRef | undefined {
	if (kind !== "acceptInvitation" || !row || row.consumed_at != null) return undefined;
	const type = asString(row.created_by_type);
	const id = asString(row.created_by_id);
	return type && id ? { type, id } : undefined;
}

/** Exact millisecond of a canonical 3/6-digit UTC instant (seal input). */
function millis(value: string): number {
	const prefix = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)
		? `${value.slice(0, 23)}Z`
		: value;
	const at = Date.parse(prefix);
	if (!Number.isSafeInteger(at)) throw new ConsistencyUnavailableError("dependency_unavailable");
	return at;
}

export async function runEnrolledSqliteMutation(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	route: { readonly tables: HierarchyControlTableNames; readonly admission: HierarchyAdmissionRow },
	input: Parameters<HierarchyMutationEntry["mutate"]>[0],
	grant?: GovernedEffectGrant,
	hooked?: HookedTransaction,
): Promise<SharingMutationResult> {
	// A hooked caller's admission, before any effect of the enrolled writer.
	if (hooked) await hooked.hooks.enter(hooked.tx);
	const configuration = sqliteHierarchyReadConfiguration(context);
	const issuer = configuration && sqliteHierarchyReadBinding(configuration)?.commandIssuer;
	const hierarchy = input.hierarchy;
	if (!configuration || !issuer || issuer.engine !== "sqlite" || !hierarchy)
		throw new HierarchyUnavailableError("enrolled");
	const { tables, admission } = route;
	// sharing.inheritance/1: a publicly enabled adapter's writers decide only under the definition
	// and admission they were enabled for, before any replay, target or role answer.
	if (
		configuration.inheritance !== undefined &&
		(configuration.inheritance.digest !== hierarchy.inheritance.digest ||
			!sameTypeSet(hierarchy.inheritance.types, admission.inheritingTypes))
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	const tenantId = input.tenantId;
	// H (the write lock is the exclusion; read for presence in canonical order).
	// EW1: exactly one admitted H row with a canonical nonnegative revision before any later rank.
	const hierarchyRow = await tx.query<SqlRow>(
		`SELECT CAST(revision AS TEXT) AS revision, typeof(revision) AS kind FROM ${main(tables.hierarchyTenant)} WHERE tenant_id = ?`,
		[tenantId],
	);
	const hierarchyRevision = hierarchyRow.rows[0]?.revision;
	if (
		hierarchyRow.rows.length !== 1 ||
		hierarchyRow.rows[0]?.kind !== "integer" ||
		typeof hierarchyRevision !== "string" ||
		!/^(0|[1-9][0-9]{0,18})$/.test(hierarchyRevision)
	)
		throw new HierarchyUnavailableError("corrupt");
	const graphGate = await admitSqliteGroupGraph(context, tx, tenantId);
	const command = input.command;
	const resourceId = input.resourceId;
	const candidateId =
		command.kind === "acceptInvitation"
			? parseInvitationToken(command.token)?.invitationId
			: command.kind === "revokeInvitation"
				? command.invitationId
				: undefined;
	const candidate =
		candidateId !== undefined && validOpaqueId(candidateId) ? candidateId : undefined;
	const bootstrapRef = admission.bootstrap;
	const targetRef = { type: context.descriptor.resourceType, id: resourceId };
	if (refKey(bootstrapRef) === refKey(targetRef)) throw new HierarchyUnavailableError("corrupt");
	let bootstrapRow: Awaited<ReturnType<typeof lockSqliteBootstrapRow>>;
	let invitationRow: SqlRow | undefined;
	// B2: the R step's explicit target result (never inferred later from an empty chain).
	let targetExists = false;
	const lockBootstrap = async () => {
		bootstrapRow = await lockSqliteBootstrapRow(
			configuration.bootstrap,
			tx,
			tenantId,
			bootstrapRef,
		);
	};
	const lockTarget = async () => {
		targetExists = (await resourceRow(context, tx, tenantId, resourceId)) !== undefined;
		if (targetExists && candidate !== undefined)
			invitationRow = first(
				await tx.query<SqlRow>(
					`SELECT created_by_type, created_by_id, recipient_subject_type, recipient_subject_id, recipient_email, consumed_at
FROM ${context.invitationTable} WHERE tenant_id = ? AND resource_id = ? AND invitation_id = ?`,
					[tenantId, resourceId, candidate],
				),
			);
	};
	for (const lock of refKey(bootstrapRef) < refKey(targetRef)
		? [lockBootstrap, lockTarget]
		: [lockTarget, lockBootstrap])
		await lock();
	// G/T.
	const issuerId = hierarchy.runtime.policyIssuer;
	const store = issuerId === undefined ? undefined : decodeStoreId(issuerId);
	if (store === undefined || store.schema !== "main")
		throw new HierarchyUnavailableError("policy_profile_mismatch");
	const policyProvider = sqliteQualifiedPolicyProvider(
		tx,
		tables,
		{ tablePrefix: store.prefix },
		"locking",
	);
	const readIdentity = async () =>
		requireTenantPolicyIdentity(
			await policyProvider.readTenantIdentity({ tenantId, controlProfileId: tables.profileId }),
			tables.profileId,
		);
	const identity = await readIdentity();
	const clock = await readSqliteAuthorizationClock(tx);
	const evaluatedAt = clock.evaluatedAt;
	const graphHeld = graphGate.kind === "nested" && graphGate.row !== null;
	const readPoint = establishInheritedReadPoint({
		admission,
		controlProfileId: tables.profileId,
		authorityEpoch: configuration.authorityEpoch,
		readIdentity: identity,
		runtimeIdentity: runtimeTenantIdentity({
			policyStoreId: hierarchy.runtime.policyIssuer,
			generation: hierarchy.runtime.activeGeneration,
			digest: hierarchy.runtime.activeDigest,
			tenantRolesRevision: hierarchy.runtime.tenantRolesRevision,
			controlProfileId: tables.profileId,
			catalogGeneration: identity.catalogGeneration,
		}),
		evaluatedAt,
		bootstrap: configuration.bootstrap,
		...(graphHeld ? { graphHeld: true } : {}),
	});
	if (!admission.enrolledTypes.includes(context.descriptor.resourceType))
		throw new HierarchyUnavailableError("not_enrolled");
	if (
		admission.configurationGeneration !== configuration.configurationGeneration ||
		admission.policyGeneration !== identity.activeGeneration ||
		admission.tenantRolesRevision !== identity.tenantRolesRevision ||
		admission.activeDigest !== identity.activeDigest ||
		admission.catalogGeneration !== identity.catalogGeneration
	)
		throw new HierarchyUnavailableError("policy_incompatible");
	proveBootstrapRow(admission, bootstrapRow, configuration.bootstrap.descriptorDigest);
	// Target classification (see the PostgreSQL twin): only a PHYSICALLY absent target is the ordinary
	// unavailable resource after tenant health and identity; an extant target with an absent link,
	// or a malformed/broken chain, is typed HIERARCHY_UNAVAILABLE (`corrupt`) from the inherited read.
	// Orphan check: physically absent is ordinary ONLY with the target link absent too; a
	// surviving link is `corrupt` here, before planner privacy mapping, invitation lookup, P or effect.
	if (!targetExists) {
		const orphan = await tx.query<SqlRow>(
			`SELECT 1 AS present FROM ${main(tables.link)} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
			[tenantId, targetRef.type, targetRef.id],
		);
		if (orphan.rows.length !== 0) throw new HierarchyUnavailableError("corrupt");
		invitationRow = undefined;
	}
	const owner = targetExists
		? first(
				await tx.query<SqlRow>(
					`SELECT subject_type, subject_id FROM ${context.ownerTable} WHERE tenant_id = ? AND resource_id = ?`,
					[tenantId, resourceId],
				),
			)
		: undefined;
	const ref = (type: unknown, id: unknown): ResourceRef | undefined => {
		const t = asString(type);
		const i = asString(id);
		return t && i ? { type: t, id: i } : undefined;
	};
	const createdBy =
		invitationRow && ref(invitationRow.created_by_type, invitationRow.created_by_id);
	const recipientSubject =
		invitationRow && ref(invitationRow.recipient_subject_type, invitationRow.recipient_subject_id);
	const recipientEmail = invitationRow && asString(invitationRow.recipient_email);
	const fences = issuer.fences as unknown as SqliteProjectionFences;
	const resolve = async (subject: ResourceRef, role: "actor" | "target") => {
		const raw = await configuration.identity
			.resolveQueryPrincipalInTransaction({ executor: tx, tenantId, subject, evaluatedAt })
			.catch((error: unknown) =>
				localIdentityFailure(error, (value) => value instanceof ConsistencyUnavailableError),
			);
		const local = captureLocalIdentity(raw, tenantId, subject, evaluatedAt, role);
		if (local) validateProtocol1IssuerFacts(issuer, tenantId, local.principal, local.revisions);
		return local;
	};
	let fencedIdentity: ReadonlyMap<string, LocalIdentityResolution | undefined> | undefined;
	const io: EnrolledMutationIO = {
		governedDirect: (request) =>
			refuseGovernedDirectMutation(
				context.options.governanceGate,
				tx,
				request,
				isRetryableBusyError,
			),
		evaluatedAt,
		hierarchy,
		inheritingTypes: readPoint.inheritingTypes,
		locked: {
			owner: owner && ref(owner.subject_type, owner.subject_id),
			invitation:
				createdBy && (recipientSubject || recipientEmail)
					? {
							createdBy,
							recipient: recipientSubject
								? { type: "subject", subject: recipientSubject }
								: { type: "email", email: recipientEmail as string },
							...(invitationRow?.consumed_at != null ? { consumed: true as const } : {}),
						}
					: undefined,
		},
		async fenceSeeds(seeds) {
			const governed = governedEffectGrant(grant, input.command.kind);
			const seedBudget = governed ? MAX_GOVERNED_ENROLLED_SEEDS : MAX_ENROLLED_MUTATION_SEEDS;
			const principalBudget = governed
				? MAX_GOVERNED_ENROLLED_PRINCIPALS
				: MAX_ENROLLED_MUTATION_PRINCIPALS;
			if (seeds.length > seedBudget) throw new HierarchyUnavailableError("corrupt");
			const resolveAll = async () => {
				const resolved = new Map<string, LocalIdentityResolution | undefined>();
				for (const seed of seeds)
					resolved.set(refKey(seed.subject), await resolve(seed.subject, seed.role));
				return resolved;
			};
			const before = await resolveAll();
			const keys = new Set<string>();
			for (const [seed, local] of before) {
				keys.add(seed);
				for (const group of local?.principal.groups ?? []) keys.add(refKey(group));
			}
			if (keys.size > principalBudget) throw new DelegationUnavailableError("evidence_incomplete");
			const eligible = seeds.filter((seed) => before.get(refKey(seed.subject)) !== undefined);
			if (eligible.length > 0) {
				if (
					(await fences.lockEligibleSubjects({
						executor: tx,
						tenantId,
						subjects: eligible.map((seed) => seed.subject),
					})) !== true
				)
					throw new HierarchyUnavailableError("identity_unavailable");
			}
			if (graphGate.kind === "nested") {
				const creator = acceptanceCreator(command.kind, invitationRow);
				await lockSqliteGraphSubjects(context, tx, graphGate, {
					tenantId,
					actor: input.actor,
					subjects: creator ? [creator] : [],
				});
			}
			if (eligible.length > 0) {
				const facts = eligible.flatMap(
					(seed) => before.get(refKey(seed.subject))?.principal.authorizationFacts ?? [],
				);
				if (
					facts.length > 0 &&
					(await fences.revalidateAuthorizationFacts({ executor: tx, tenantId, facts })) !== true
				)
					throw new HierarchyUnavailableError("identity_unavailable");
			}
			const after = await resolveAll();
			for (const [seed, local] of before)
				if (canonicalValueJson(local ?? null) !== canonicalValueJson(after.get(seed) ?? null))
					throw new HierarchyUnavailableError("identity_unavailable");
			const qualified = new Map<string, LocalIdentityResolution | undefined>();
			for (const [seed, local] of after) {
				if (!local) {
					qualified.set(seed, undefined);
					continue;
				}
				const principal = await qualifySqliteGraphPrincipal(context, tx, tenantId, local.principal);
				qualified.set(seed, principal === local.principal ? local : { ...local, principal });
			}
			let principals = 0;
			for (const local of qualified.values()) {
				if (!local) continue;
				principals += 1 + (local.principal.groups?.length ?? 0);
			}
			if (principals > principalBudget) throw new DelegationUnavailableError("evidence_incomplete");
			fencedIdentity = qualified;
			return qualified;
		},
		readState(actor, member) {
			if (!targetExists) return Promise.resolve(undefined);
			return readAccessInTransaction(
				context,
				tx,
				{
					tenantId,
					resourceId,
					requiredEligibleSubjects: [{ type: actor.type, id: actor.id }],
					hierarchy,
				},
				clock.milliseconds,
				{ inspect: member },
			);
		},
		readReplay: (replay) =>
			readIdempotency(context, tx, {
				tenantId,
				resourceId,
				idempotencyKey: replay.idempotencyKey,
				idempotencyFingerprint: replay.idempotencyFingerprint,
			}),
		async memberExpiryShortened(subject, expiresAt) {
			// Exact integer-millisecond comparison in the database on the row under the write lock.
			const at = Date.parse(expiresAt);
			if (!Number.isSafeInteger(at)) throw new DelegationUnavailableError("evidence_incomplete");
			const result = targetExists
				? await tx.query<SqlRow>(
						`SELECT expires_at IS NULL AS open, typeof(expires_at) AS kind, expires_at > ? AS later FROM ${context.memberTable}
WHERE tenant_id = ? AND resource_id = ? AND subject_type = ? AND subject_id = ?`,
						[at, tenantId, resourceId, subject.type, subject.id],
					)
				: { rows: [] as SqlRow[] };
			const row = result.rows.length === 1 ? result.rows[0] : undefined;
			const flag = (value: unknown) =>
				value === 1 || value === 1n ? true : value === 0 || value === 0n ? false : undefined;
			const open = flag(row?.open);
			const later = flag(row?.later);
			if (open === undefined || (!open && (row?.kind !== "integer" || later === undefined)))
				throw new DelegationUnavailableError("evidence_incomplete");
			return open || later === true;
		},
		readInvitation: (invitationId) =>
			invitationId === candidate && targetExists
				? readInvitationInTransaction(context, tx, { tenantId, resourceId, invitationId })
				: Promise.resolve(undefined),
		async readActorRows(scan) {
			// DS-5.3/5.4 over every registered family of the profile (SQLite: main tables).
			const registry = await tx.query<SqlRow>(
				`SELECT sharing_table_prefix, resource_type FROM ${main(tables.descriptorProfile)} WHERE profile_id = ? ORDER BY sharing_table_prefix`,
				[tables.profileId],
			);
			const pairs = JSON.stringify(
				scan.principals.map((principal) => [principal.type, principal.id]),
			);
			const memberships: {
				type: string;
				scope: { type: string; id: string };
				subject: ResourceRef;
				role: string;
				expiresAt?: string;
			}[] = [];
			const ownedTypes: string[] = [];
			for (const family of registry.rows) {
				const prefix = asString(family.sharing_table_prefix);
				const type = asString(family.resource_type);
				if (!prefix || !type) throw new DelegationUnavailableError("evidence_incomplete");
				const remaining = scan.limit - memberships.length;
				if (remaining > 0) {
					const rows = await tx.query<SqlRow>(
						`SELECT resource_id, subject_type, subject_id, role, expires_at FROM ${main(`${prefix}_rolebook_member`)}
WHERE tenant_id = ? AND (subject_type, subject_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))
  AND (expires_at IS NULL OR expires_at > ?) ORDER BY resource_id, subject_type, subject_id LIMIT ?`,
						[tenantId, pairs, clock.milliseconds, remaining],
					);
					for (const row of rows.rows) {
						const id = asString(row.resource_id);
						const subjectType = asString(row.subject_type);
						const subjectId = asString(row.subject_id);
						const role = asString(row.role);
						// C0-4: the SAME safe integer decoder as the command scan (number or bigint).
						const expires = sqliteExpiryMilliseconds(row.expires_at);
						if (!id || !subjectType || !subjectId || role === undefined || expires === undefined)
							throw new DelegationUnavailableError("evidence_incomplete");
						memberships.push({
							type,
							scope: { type, id },
							subject: { type: subjectType, id: subjectId },
							role,
							...(expires === null ? {} : { expiresAt: expires }),
						});
					}
				}
				const owned = await tx.query<SqlRow>(
					`SELECT 1 AS owned FROM ${main(`${prefix}_rolebook_owner`)} WHERE tenant_id = ? AND subject_type = ? AND subject_id = ? LIMIT 1`,
					[tenantId, scan.actor.type, scan.actor.id],
				);
				if (owned.rows.length > 0 && !ownedTypes.includes(type)) ownedTypes.push(type);
			}
			return { memberships, ownedTypes };
		},
		async apply(request: ApplyMutationRequest, fence): Promise<ApplyMutationResult> {
			if (fencedIdentity === undefined || request.tenantId !== tenantId)
				throw new HierarchyUnavailableError("corrupt");
			if (!targetExists) return { status: "not_found" };
			// B/A/H/Gg already ran. A stored key is answered before the resource-version check and
			// before lineage comparison, as on the ordinary writer. A consumed invitation therefore
			// does not need its historical creator's current facts.
			const authorized = governedEffectGrant(grant, request.mutation.kind);
			const replay = await readIdempotency(context, tx, request);
			if (replay.status !== "missing") {
				if (authorized && replay.status === "already_applied") return { status: "conflict" };
				return replay;
			}
			if (!authorized) {
				const governed = await refuseGovernedDirectMutation(
					context.options.governanceGate,
					tx,
					request,
					isRetryableBusyError,
				);
				if (governed) return governed;
			} else {
				const identitiesCurrent = await context.options.lockEligibleSubjects({
					executor: tx,
					tenantId: request.tenantId,
					subjects: request.requiredEligibleSubjects,
					...(request.mutation.kind === "transferOwnership"
						? { ownerCandidates: Object.freeze([request.mutation.to]) }
						: {}),
				});
				if (identitiesCurrent !== true) return { status: "invalid", reason: "identity_ineligible" };
			}
			const checked = await lockExpectedResource(context, tx, {
				tenantId,
				resourceId: request.resourceId,
				expectedResourceVersion: request.expectedResourceVersion,
				expectedSharingRevision: String(request.expectedSharingRevision),
			});
			if (checked === "not_found") return { status: "not_found" };
			if (checked === "conflict") return { status: "conflict" };
			if (graphGate.kind === "nested") {
				const creator = acceptanceCreator(command.kind, invitationRow);
				const lineage = await compareSqliteGroupLineage(context, tx, graphGate, {
					tenantId: request.tenantId,
					actor: request.actor,
					subjects: creator ? [creator] : [],
					facts: request.requiredAuthorizationFacts ?? [],
					directoryLock: "none",
				});
				if (lineage === "conflict") return { status: "conflict" };
			}
			const mutation = request.mutation;
			if (mutation.kind === "transferOwnership" && context.groupSubjectTypes.has(mutation.to.type))
				return { status: "invalid", reason: "group_owner" };
			// EW4 (see the PostgreSQL twin): fresh transfer to the current owner ⇒ J only + seal.
			const currentOwner = io.locked.owner;
			if (
				mutation.kind === "transferOwnership" &&
				currentOwner !== undefined &&
				currentOwner.type === mutation.to.type &&
				currentOwner.id === mutation.to.id
			) {
				const revision = String(request.expectedSharingRevision);
				await recordIdempotency(context, tx, request, revision);
				if (!sameTenantPolicyIdentity(await readIdentity(), identity))
					throw new HierarchyUnavailableError("policy_incompatible");
				// The journal record is a fresh write: the hooked caller completes before the seal.
				if (hooked) await hooked.hooks.beforeCommit(hooked.tx, revision);
				await sealSqliteAuthorization(
					tx,
					clock.milliseconds,
					MAX_LIFETIME_MS,
					fence.expiries.map(millis),
				);
				return { status: "already_applied", sharingRevision: revision };
			}
			if (mutation.kind === "consumeInvitation") {
				const recipient = mutation.recipient;
				if (
					recipient.type !== "subject" ||
					recipient.subject.type !== mutation.subject.type ||
					recipient.subject.id !== mutation.subject.id
				)
					return { status: "invalid", reason: "invitation_recipient_mismatch" };
			}
			const generation = main(tables.principalGeneration);
			const principals = [...fence.principals].sort((a, b) =>
				refKey(a) < refKey(b) ? -1 : refKey(a) > refKey(b) ? 1 : 0,
			);
			for (const principal of principals) {
				await tx.query(
					`INSERT INTO ${generation} (tenant_id, subject_type, subject_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
					[tenantId, principal.type, principal.id],
				);
				await tx.query(
					`UPDATE ${generation} SET generation = generation + 1 WHERE tenant_id = ? AND subject_type = ? AND subject_id = ?`,
					[tenantId, principal.type, principal.id],
				);
			}
			// Effects, then (IN-7) the CURRENT membership revision on the held A row, then J; the
			// receipt's revision stays a historical witness inside its digest.
			const applied = await applyEnrolledSqlMutation(context, tx, request, async () => {
				await tx.query(
					`UPDATE ${main(tables.admission)} SET membership_revision = membership_revision + 1 WHERE tenant_id = ?`,
					[tenantId],
				);
			});
			if (applied.status !== "applied") return applied;
			if (!sameTenantPolicyIdentity(await readIdentity(), identity))
				throw new HierarchyUnavailableError("policy_incompatible");
			if (hooked) await hooked.hooks.beforeCommit(hooked.tx, String(applied.sharingRevision));
			await sealSqliteAuthorization(
				tx,
				clock.milliseconds,
				MAX_LIFETIME_MS,
				fence.expiries.map(millis),
			);
			return applied;
		},
	};
	return input.run(io);
}
