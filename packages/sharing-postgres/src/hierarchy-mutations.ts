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
/**
 * PostgreSQL enrolled membership / ownership / invitation writer (map v3 §3; R6 row
 * "Membership/ownership/invitation/renewal"). Entered from the first-party mutation sentinel's ONE
 * SERIALIZABLE transaction after it classified the tenant as enrolled under B S and A X:
 *
 *   H S → R (bootstrap row via the bound provider + target row FOR UPDATE + candidate invitation row
 *   FOR UPDATE; canonical `JSON([type,id])` order, invitation after its resource) → G S/T S (locking
 *   qualified provider; admission/epoch/floor/state/receipt/runtime/configuration/bootstrap digest)
 *   → bootstrap row proof → the Sharing planner (`runEnrolledMutation`) with this module's ports:
 *   E/I seed fences + re-resolution, inherited reads, replay, DS scan → apply: P X, effects,
 *   A.membership_revision (held A row), J, commit fences on held keys, real-clock seal.
 *
 * Every non-applied answer is rolled back by the sentinel. No generic identity or eligibility
 * callback, no caller-attested fact and no flat fallback is consulted.
 */
import { governedEffectGrant, type GovernedEffectGrant } from "./governance-effect-grant.js";
import {
	admitPostgresGroupGraph,
	comparePostgresGroupLineage,
	lockPostgresGraphSubjects,
	qualifyPostgresGraphPrincipal,
} from "./group-graph-fence.js";
import { lockPostgresBootstrapRow } from "./hierarchy-bootstrap.js";
import type { HierarchyControlTableNames } from "./hierarchy-profile.js";
import {
	type PostgresProjectionFences,
	postgresHierarchyReadBinding,
	postgresHierarchyReadConfiguration,
} from "./hierarchy-reads.js";
import { postgresInheritedReadSession } from "./hierarchy-store.js";
import { postgresActorRows, postgresSeal } from "./hierarchy-writer-support.js";
import type { HookedTransaction } from "./mutation-transaction.js";
import { applyEnrolledSqlMutation } from "./mutations.js";
import { postgresQualifiedPolicyProvider } from "./policy-catalog.js";
import { readEnrolledAccessInTransaction, readInvitationInTransaction } from "./reads.js";
import { asString, first } from "./rows.js";
import { quoteIdentifier } from "./schema.js";
import {
	isRetryableSerializationError,
	type ParameterizedSqlExecutor,
	type SqlRow,
} from "./sql.js";
import {
	canonicalPostgresId,
	lockExpectedResource,
	lockResourceRow,
	type PostgresAdapterContext,
	readIdempotency,
	recordIdempotency,
	validPostgresId,
} from "./statements.js";

/** The enrolled writer's seal lifetime (the command facade default). */
const MAX_LIFETIME_MS = 5_000;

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

export async function runEnrolledPostgresMutation(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	route: {
		readonly tables: HierarchyControlTableNames;
		readonly tenantId: string;
		readonly admission: HierarchyAdmissionRow;
	},
	input: Parameters<HierarchyMutationEntry["mutate"]>[0],
	grant?: GovernedEffectGrant,
	hooked?: HookedTransaction,
): Promise<SharingMutationResult> {
	// A hooked caller's admission, before any effect of the enrolled writer.
	if (hooked) await hooked.hooks.enter(hooked.tx);
	const configuration = postgresHierarchyReadConfiguration(context);
	const issuer = configuration && postgresHierarchyReadBinding(configuration)?.commandIssuer;
	const hierarchy = input.hierarchy;
	// No enrolled writer configuration on this adapter (or no evaluating runtime): typed, never flat.
	if (!configuration || !issuer || issuer.engine !== "postgres" || !hierarchy)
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
	const tenantId = route.tenantId;
	// H S (no revision UPDATE: membership writers never change structure).
	// EW1: exactly one admitted H row with a canonical nonnegative revision, before ANY R, policy,
	// identity, planner, DS, P or effect work; otherwise tenant-level `corrupt` (never a denial).
	const hierarchyRow = await tx.query<SqlRow>(
		`SELECT revision::text AS revision FROM ${quoteIdentifier(tables.hierarchyTenant)} WHERE tenant_id = $1 FOR SHARE`,
		[tenantId],
	);
	const hierarchyRevision = hierarchyRow.rows[0]?.revision;
	if (
		hierarchyRow.rows.length !== 1 ||
		typeof hierarchyRevision !== "string" ||
		!/^(0|[1-9][0-9]{0,18})$/.test(hierarchyRevision)
	)
		throw new HierarchyUnavailableError("corrupt");
	// Gg S after H and before any R lock. State only; membership and registry wait until apply.
	const graphGate = await admitPostgresGroupGraph(context, tx, tenantId);
	// R: discovered ONCE from the command (resource) and the opaque candidate (shape-only parse;
	// no MAC, no digest, no I/O). Nothing later locks another R row.
	const command = input.command;
	const resourceValid = validPostgresId(input.resourceId, context.resourceSqlType);
	const resourceId = resourceValid
		? canonicalPostgresId(input.resourceId, context.resourceSqlType)
		: input.resourceId;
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
	let bootstrapRow: Awaited<ReturnType<typeof lockPostgresBootstrapRow>>;
	let invitationRow: SqlRow | undefined;
	// B2: the R step's explicit target result (never inferred later from an empty chain).
	let targetExists = false;
	const lockBootstrap = async () => {
		bootstrapRow = await lockPostgresBootstrapRow(
			configuration.bootstrap,
			tx,
			tenantId,
			bootstrapRef,
		);
	};
	const lockTarget = async () => {
		if (!resourceValid) return;
		targetExists = (await lockResourceRow(context, tx, input.tenantId, resourceId)) !== undefined;
		if (targetExists && candidate !== undefined)
			invitationRow = first(
				await tx.query<SqlRow>(
					`SELECT created_by_type, created_by_id, recipient_subject_type, recipient_subject_id, recipient_email, consumed_at
FROM ${context.invitationTable} WHERE tenant_id = $1 AND resource_id = $2 AND invitation_id = $3 FOR UPDATE`,
					[input.tenantId, resourceId, candidate],
				),
			);
	};
	for (const lock of refKey(bootstrapRef) < refKey(targetRef)
		? [lockBootstrap, lockTarget]
		: [lockTarget, lockBootstrap])
		await lock();
	// G S, T S: the locking qualified provider, the admission read point against the evaluating
	// runtime, the configuration fence and the receipt's policy snapshot.
	const issuerId = hierarchy.runtime.policyIssuer;
	const store = issuerId === undefined ? undefined : decodeStoreId(issuerId);
	if (store === undefined) throw new HierarchyUnavailableError("policy_profile_mismatch");
	const policyProvider = postgresQualifiedPolicyProvider(
		tx,
		tables,
		{ schema: store.schema, tablePrefix: store.prefix },
		"locking",
	);
	const readIdentity = async () =>
		requireTenantPolicyIdentity(
			await policyProvider.readTenantIdentity({ tenantId, controlProfileId: tables.profileId }),
			tables.profileId,
		);
	const identity = await readIdentity();
	const evaluatedAt = await postgresInheritedReadSession(tx, tables).readInstant();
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
	// Tenant health (H, admission, policy, bootstrap) is established. ONLY a
	// PHYSICALLY absent target (the R lock found no row) is the ordinary unavailable resource: no
	// invitation/owner discovery, the planner's state read answers `undefined` after the actor's
	// identity, so the ordinary NOT_FOUND_OR_DENIED / INVITATION_UNAVAILABLE follows. An EXTANT
	// target with an absent link, or a malformed/broken chain, is structural corruption: the
	// inherited read raises typed HIERARCHY_UNAVAILABLE (`corrupt`), never privacy-mapped.
	// Orphan check: a physically absent target is the ordinary answer ONLY when its link is
	// absent too; a surviving target link (plain read under the held H S) is `corrupt`, decided here
	// before any planner privacy mapping, invitation lookup, P or effect.
	// B3: an id the resource column rejects names no physical row and no (canonical) link: it never
	// reaches SQL.
	if (!targetExists) {
		if (resourceValid) {
			const orphan = await tx.query<SqlRow>(
				`SELECT 1 AS present FROM ${quoteIdentifier(tables.link)} WHERE tenant_id = $1 AND resource_type = $2 AND resource_id = $3`,
				[tenantId, targetRef.type, targetRef.id],
			);
			if (orphan.rows.length !== 0) throw new HierarchyUnavailableError("corrupt");
		}
		invitationRow = undefined;
	}
	// Non-authorizing facts of the locked rows (seed discovery only).
	const owner = targetExists
		? first(
				await tx.query<SqlRow>(
					`SELECT subject_type, subject_id FROM ${context.ownerTable} WHERE tenant_id = $1 AND resource_id = $2`,
					[input.tenantId, resourceId],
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
	const fences = issuer.fences as unknown as PostgresProjectionFences;
	const resolve = async (
		subject: ResourceRef,
		role: "actor" | "target",
	): Promise<LocalIdentityResolution | undefined> => {
		const raw = await configuration.identity
			.resolveQueryPrincipalInTransaction({
				executor: tx,
				tenantId: input.tenantId,
				subject,
				evaluatedAt,
			})
			.catch((error: unknown) =>
				localIdentityFailure(error, (value) => value instanceof ConsistencyUnavailableError),
			);
		const local = captureLocalIdentity(raw, input.tenantId, subject, evaluatedAt, role);
		if (local)
			validateProtocol1IssuerFacts(issuer, input.tenantId, local.principal, local.revisions);
		return local;
	};
	let fencedIdentity: ReadonlyMap<string, LocalIdentityResolution | undefined> | undefined;
	const io: EnrolledMutationIO = {
		governedDirect: (request) =>
			refuseGovernedDirectMutation(
				context.options.governanceGate,
				tx,
				request,
				isRetryableSerializationError,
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
			// W2: the complete projection union (each seed + its groups) within 4 × (1 + 64).
			const keys = new Set<string>();
			for (const [seed, local] of before) {
				keys.add(seed);
				for (const group of local?.principal.groups ?? []) keys.add(refKey(group));
			}
			if (keys.size > principalBudget) throw new DelegationUnavailableError("evidence_incomplete");
			// E/I: the issuer's OWN eligibility lock and fact fence over the eligible seeds.
			const eligible = seeds.filter((seed) => before.get(refKey(seed.subject)) !== undefined);
			if (eligible.length > 0) {
				const locked = await fences.lockEligibleSubjects({
					executor: tx,
					tenantId: input.tenantId,
					subjects: eligible.map((seed) => seed.subject),
				});
				if (locked !== true) throw new HierarchyUnavailableError("identity_unavailable");
			}
			if (graphGate.kind === "nested") {
				const creator = acceptanceCreator(command.kind, invitationRow);
				await lockPostgresGraphSubjects(context, tx, graphGate, {
					tenantId: input.tenantId,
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
					(await fences.revalidateAuthorizationFacts({
						executor: tx,
						tenantId: input.tenantId,
						facts,
					})) !== true
				)
					throw new HierarchyUnavailableError("identity_unavailable");
			}
			// Re-resolve under the fences: decisions use only the fenced projections.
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
				const principal = await qualifyPostgresGraphPrincipal(
					context,
					tx,
					input.tenantId,
					local.principal,
				);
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
			return readEnrolledAccessInTransaction(
				context,
				tx,
				{
					tenantId: input.tenantId,
					resourceId,
					requiredEligibleSubjects: [{ type: actor.type, id: actor.id }],
					hierarchy,
				},
				member,
			);
		},
		// B3: an invalid resource id never reaches replay SQL (no uuid cast): the ordinary `missing`,
		// after which the planner gives its uniform resource outcome.
		readReplay: (replay) =>
			resourceValid
				? readIdempotency(context, tx, {
						tenantId: input.tenantId,
						resourceId,
						idempotencyKey: replay.idempotencyKey,
						idempotencyFingerprint: replay.idempotencyFingerprint,
					})
				: Promise.resolve({ status: "missing" }),
		async memberExpiryShortened(subject, expiresAt) {
			// Exact timestamptz comparison in the database (microseconds), on the row under the held
			// target R lock: never a millisecond-truncated client comparison.
			const result = targetExists
				? await tx.query<SqlRow>(
						`SELECT expires_at IS NULL AS open, expires_at > $5::timestamptz AS later FROM ${context.memberTable}
WHERE tenant_id = $1 AND resource_id = $2 AND subject_type = $3 AND subject_id = $4`,
						[input.tenantId, resourceId, subject.type, subject.id, expiresAt],
					)
				: { rows: [] as SqlRow[] };
			const row = result.rows.length === 1 ? result.rows[0] : undefined;
			if (!row || typeof row.open !== "boolean" || (!row.open && typeof row.later !== "boolean"))
				throw new DelegationUnavailableError("evidence_incomplete");
			return row.open === true || row.later === true;
		},
		readInvitation: (invitationId) =>
			invitationId === candidate && targetExists
				? readInvitationInTransaction(context, tx, {
						tenantId: input.tenantId,
						resourceId,
						invitationId,
					})
				: Promise.resolve(undefined),
		readActorRows: (scan) =>
			postgresActorRows(tx, tables, {
				tenantId: input.tenantId,
				actor: scan.actor,
				principals: scan.principals,
				evaluatedAt,
				limit: scan.limit,
			}),
		async apply(request: ApplyMutationRequest, fence): Promise<ApplyMutationResult> {
			if (fencedIdentity === undefined || request.tenantId !== input.tenantId)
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
					isRetryableSerializationError,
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
				tenantId: request.tenantId,
				resourceId: request.resourceId,
				expectedResourceVersion: request.expectedResourceVersion,
				expectedSharingRevision: String(request.expectedSharingRevision),
			});
			if (checked === "not_found") return { status: "not_found" };
			if (checked === "conflict") return { status: "conflict" };
			if (graphGate.kind === "nested") {
				const creator = acceptanceCreator(command.kind, invitationRow);
				const lineage = await comparePostgresGroupLineage(context, tx, graphGate, {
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
			// EW4: a FRESH transfer to the current owner (owner read under the held target R row) keeps
			// the legacy J-only no-op: idempotency record only — no P, A, owner, member or audit change
			// — then the same commit fence and real-clock seal on the held dependencies.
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
				await postgresSeal(tx, fence.expiries, MAX_LIFETIME_MS);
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
			// P X: the complete affected-principal closure, sorted, ensured, generation advanced.
			const generation = quoteIdentifier(tables.principalGeneration);
			const principals = [...fence.principals].sort((a, b) =>
				refKey(a) < refKey(b) ? -1 : refKey(a) > refKey(b) ? 1 : 0,
			);
			for (const principal of principals) {
				await tx.query(
					`INSERT INTO ${generation} (tenant_id, subject_type, subject_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
					[tenantId, principal.type, principal.id],
				);
				await tx.query(
					`UPDATE ${generation} SET generation = generation + 1 WHERE tenant_id = $1 AND subject_type = $2 AND subject_id = $3`,
					[tenantId, principal.type, principal.id],
				);
			}
			// Effects + J through the ordinary SQL handlers.
			// Effects, then (IN-7) the CURRENT membership revision on the held A row, then J; the
			// receipt's revision stays a historical witness inside its digest.
			const applied = await applyEnrolledSqlMutation(context, tx, request, async () => {
				await tx.query(
					`UPDATE ${quoteIdentifier(tables.admission)} SET membership_revision = membership_revision + 1 WHERE tenant_id = $1`,
					[tenantId],
				);
			});
			if (applied.status !== "applied") return applied;
			// Commit fences on already-held keys only, then the hooked completion and the real-clock seal.
			if (!sameTenantPolicyIdentity(await readIdentity(), identity))
				throw new HierarchyUnavailableError("policy_incompatible");
			if (hooked) await hooked.hooks.beforeCommit(hooked.tx, String(applied.sharingRevision));
			await postgresSeal(tx, fence.expiries, MAX_LIFETIME_MS);
			return applied;
		},
	};
	return input.run(io);
}
