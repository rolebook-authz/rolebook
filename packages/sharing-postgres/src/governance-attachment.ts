import type { RolebookPolicy } from "@rolebook/core";
import {
	validOpaqueId,
	type GovernanceAttachment,
	type GovernanceBinding,
	type GovernanceRuleSnapshot,
	type PolicyStore,
	type TenantContext,
} from "@rolebook/sharing";
import {
	transactionHierarchyRuntime,
	transactionGovernanceAccess,
	inheritedInvitationOptIn,
	governanceRuntimeBinding,
	isInheritingScope,
	hierarchyTypeGraph,
	captureGovernanceRule,
	classifyGovernanceEligibility,
	collectGovernanceIdentity,
	computeEffectivePolicyDigest,
	createGovernanceAttemptFloor,
	GOVERNANCE_LOCK_RANKS,
	GOVERNANCE_PROJECTION_ROW_CAP,
	GovernanceLockRestart,
	createGovernanceLockLedger,
	planGovernanceTableAcquisition,
	governanceProjectionPlan,
	governanceProjectionPlanCovers,
	governanceProjectionPlanUnion,
	governanceRequestParties,
	type GovernanceProjectionPlan,
	createGovernanceSqlSession,
	type GovernanceIdentityRow,
	GOVERNANCE_FOUNDATION_LIMITS,
	governanceBoundPolicyRoles,
	governanceChainParents,
	governanceClosure,
	governanceCommandKind,
	governanceEffectRequest,
	governanceFencedAttributes,
	governanceFencedAuthority,
	governanceGroupEvidence,
	governanceIdentityEvidence,
	governanceSubjectOnlyIncomplete,
	governanceLiveMemberships,
	governanceLivePolicy,
	governanceLivePrior,
	governanceManagementPermission,
	governanceOutcomesOpen,
	governanceOutcomeWrite,
	governancePrincipalRead,
	governancePrivateOwnerRefusal,
	governanceRequestRowBinds,
	governanceRowText,
	governanceRuledAnswer,
	governanceSealPolicy,
	governanceSqlApprovalInsert,
	governanceSqlConsentInsert,
	governanceSqlLoadFrom,
	governanceSqlTransition,
	governedEffectInstant,
	governedOutboxEntry,
	readGovernanceFoundationClock,
	sameGovernanceApprovalWitness,
	sameGovernanceConsentWitness,
	sameGovernanceLiveWitness,
	withGovernanceLockRestart,
	HierarchyUnavailableError,
	isHierarchyUnavailableError,
	type LocalIdentityResolution,
	governanceFoundationOpaqueId,
	governanceFoundationOutcomeInsert,
	governanceFoundationRequestInsert,
	createGovernanceFactAuthority,
	governanceOperationTuples,
	governanceOwnerGuards,
	governanceInspectDecision,
	governanceSealEvidence,
	governanceSessionFactGate,
	type GovernanceCheckedPolicy,
	type GovernanceDirectAnswer,
	type GovernanceFactAuthority,
	type GovernanceDirectCommand,
	type GovernanceDirectGate,
	type GovernanceFencedResource,
	type GovernanceFoundationCommandKind,
	type GovernanceFoundationRef,
	type GovernanceFoundationRequest,
	type GovernanceLiveWitness,
	type GovernanceLockLedger,
	type GovernanceLockRank,
	type GovernancePrincipalRead,
	type GovernanceRuledAnswer,
	type GovernanceSealFacts,
	type GovernanceSqlInsert,
	type GovernanceSqlLoad,
	type GovernanceSqlPort,
	type GovernanceSqlWrite,
	type GovernanceSession,
	type GovernanceWork,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { HierarchyReadRuntime } from "@rolebook/sharing/internal/transaction-runtime";
import type { PostgresEligibilityFence } from "./eligibility.js";
import {
	bindPostgresGovernanceOutbox,
	registerPostgresGovernanceResource,
	postgresGovernanceEffectContext,
	postgresGovernanceOutbox,
	postgresGovernanceSourceProfiles,
} from "./governance-effect-binding.js";
import { createGovernedEffectGrant } from "./governance-effect-grant.js";
import {
	POSTGRES_GOVERNANCE_REFUSAL_CODES,
	POSTGRES_GOVERNANCE_REQUEST_STATES,
	postgresGovernanceTableNames,
} from "./governance-migrations.js";
import {
	postgresGovernanceDirectTable,
	postgresGovernanceIdentityScan,
	postgresGovernanceMemberScan,
	postgresGovernanceOwnerScan,
	postgresGovernancePrincipalClosure,
	postgresGovernanceProjection,
	type PostgresGovernanceGroupSource,
} from "./governance-proof-source.js";
import {
	admitPostgresGovernanceRequest,
	openPostgresGovernanceStoreSession,
	PostgresGovernanceClockUnavailableError,
	type PostgresGovernanceRefusalCode,
	type PostgresGovernanceRequestState,
	type PostgresGovernanceStoreSession,
} from "./governance-store.js";
import { lockPostgresGraphMembership } from "./group-graph-fence.js";
import {
	requirePostgresProtectedWriteProof,
	postgresInheritedTargetRead,
	postgresProtectedHierarchyRevision,
	postgresProtectedWritePrefix,
	capturePostgresProtectedAdmission,
	resolvePostgresProtectedIdentity,
	postgresProtectedRoute,
} from "./hierarchy-reads.js";
import { postgresInheritedReadSession } from "./hierarchy-store.js";
/**
 * PostgreSQL governance attachment. The public facade runs inside one SERIALIZABLE transaction
 * on the existing governance store. Apply stages the sharing effect, audit, revision and
 * idempotency row in that same transaction, then the outcome receipt. A bound deliverable outbox record is appended in that
 * same transaction, and the runner commits them together.
 */
import { storageInheriting } from "./inherited-flat-refusal.js";
import { createMutationJournal } from "./mutation-journal.js";
import { applyPostgresGovernedEffect } from "./mutations.js";
import {
	getPostgresPolicyAuthority,
	samePostgresPolicyFence,
	type PostgresPolicyFence,
} from "./policy-store.js";
import { quoteIdentifier } from "./schema.js";
import {
	isRetryableSerializationError,
	withSerializableRetry,
	type SerializablePostgresTransaction,
	type ParameterizedSqlExecutor,
	type SqlRow,
} from "./sql.js";
import {
	resourceRow,
	resourceVersionFrom,
	sharingRevisionFrom,
	classifyWriterTenant,
	validatedSnapshot,
	type PostgresAdapterContext,
} from "./statements.js";

class GovernanceRollback extends Error {
	constructor(readonly value: unknown) {
		super("governance rollback");
		this.name = "GovernanceRollback";
	}
}

export interface PostgresGovernanceSharingConfig {
	readonly resourceType: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	readonly management: { readonly members: string; readonly ownership: string };
	/** Not read for current authority. The locked resource row supplies parents. */
	readonly parents?: readonly GovernanceFoundationRef[];
	/** Not read for current authority. The locked resource row supplies attributes. */
	readonly attributes?: Readonly<Record<string, unknown>>;
	readonly inheritingTypes?: readonly string[];
}

/** Transaction-scoped inputs for a governing-rule lookup. Resource type is this attachment's. */
export interface PostgresGovernanceRuleScope {
	readonly executor: ParameterizedSqlExecutor;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly command: GovernanceFoundationCommandKind;
}

function postgresGovernancePolicyAuthority(options: PostgresGovernanceAttachmentOptions) {
	if (!options.policyFence) return undefined;
	if (!options.policyStore)
		throw new TypeError("A governance policy fence requires the original policy store");
	let authority: ReturnType<typeof getPostgresPolicyAuthority>;
	try {
		authority = getPostgresPolicyAuthority(options.policyStore);
	} catch {
		throw new TypeError("A governance policy fence requires the original policy store");
	}
	if (
		authority.executor !== options.executor ||
		!samePostgresPolicyFence(options.policyFence, authority.fence)
	)
		throw new TypeError("A governance policy fence requires the original policy store");
	return authority;
}

export interface PostgresGovernanceAttachmentOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly schema: string;
	readonly tablePrefix: string;
	readonly requestTtlMs: number;
	readonly restoreEpoch:
		| string
		| (() => string | "pending" | "unavailable" | Promise<string | "pending" | "unavailable">);
	readonly governingRule: (
		tenantId: string,
		resourceId: string,
		command: GovernanceFoundationCommandKind,
		scope: PostgresGovernanceRuleScope,
	) =>
		| GovernanceRuleSnapshot
		| "clear"
		| "unavailable"
		| Promise<GovernanceRuleSnapshot | "clear" | "unavailable">;
	readonly binding: GovernanceBinding;
	readonly eligibility: PostgresEligibilityFence;
	readonly policyFence?: PostgresPolicyFence;
	/** The original store whose fence is `policyFence`. Required when a fence is set. */
	readonly policyStore?: PolicyStore;
	readonly policy: RolebookPolicy;
	readonly sharing: PostgresGovernanceSharingConfig;
	readonly groupGraph?: PostgresGovernanceGroupSource;
	readonly identityAssignmentTable?: string;
	/**
	 * Explicit evidence capability when that source is not already bound here.
	 * `identity: "none"` means no identity-assignment table; the projection identity list is empty.
	 * `groups: "none"` means no group graph; closure is the subject alone (`groupSubjectTypes: []`).
	 * A set `identityAssignmentTable` or `groupGraph` is the trusted source. Do not also pass `none`.
	 * Omitting `identity` without a table passes `identitySource: "unbound"`.
	 * Omitting `groups` without a graph is unavailable.
	 * Unbound is never an empty identity list or a subject-only closure.
	 */
	readonly evidenceSources?: {
		readonly identity?: "none";
		readonly groups?: "none";
	};
	readonly outbox?: {
		readonly tablePrefix: string;
		readonly environmentId: string;
	};
}

export interface PostgresGovernanceAdapterOptions {
	readonly governanceGate: GovernanceDirectGate;
	readonly governanceBinding: GovernanceBinding;
	readonly lockEligibleSubjects: PostgresEligibilityFence;
	readonly fencePolicy?: PostgresPolicyFence;
}

export interface PostgresGovernanceAttachmentBundle {
	readonly attachment: GovernanceAttachment;
	readonly adapterOptions: PostgresGovernanceAdapterOptions;
}

function isState(value: string): value is PostgresGovernanceRequestState {
	return (POSTGRES_GOVERNANCE_REQUEST_STATES as readonly string[]).includes(value);
}

function isRefusal(value: unknown): value is PostgresGovernanceRefusalCode {
	return (
		typeof value === "string" &&
		(POSTGRES_GOVERNANCE_REFUSAL_CODES as readonly string[]).includes(value)
	);
}

async function postgresEnrollment(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
): Promise<"flat" | "enrolled" | "unprovable"> {
	try {
		const route = await postgresProtectedRoute(context, tx, tenantId);
		return route === "enrolled" ? "enrolled" : "flat";
	} catch (error) {
		if (isRetryableSerializationError(error)) throw error;
		if (isHierarchyUnavailableError(error) && error.reason === "enrolled") return "enrolled";
		return "unprovable";
	}
}

async function postgresEvaluatedAt(
	tx: ParameterizedSqlExecutor,
	context: PostgresAdapterContext,
): Promise<string | undefined> {
	if (context.writerBarrier === undefined) return undefined;
	try {
		const instant = await postgresInheritedReadSession(tx, context.writerBarrier).readInstant();
		return typeof instant === "string" && instant.length > 0 ? instant : undefined;
	} catch (error) {
		if (isRetryableSerializationError(error)) throw error;
		return undefined;
	}
}

async function postgresReadPrincipal(
	port: NonNullable<ReturnType<typeof capturePostgresProtectedAdmission>>,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
	evaluatedAt: string,
	role: "actor" | "target",
): Promise<GovernancePrincipalRead | "unavailable"> {
	let local: LocalIdentityResolution | undefined;
	try {
		local = await resolvePostgresProtectedIdentity(port, tx, tenantId, subject, evaluatedAt, role);
	} catch (error) {
		if (isRetryableSerializationError(error)) throw error;
		return "unavailable";
	}
	return governancePrincipalRead(local);
}

async function postgresFencedIdentity(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	policyStore: PolicyStore | undefined,
	subjects: readonly { readonly type: string; readonly id: string }[],
	evaluatedAt: string | undefined,
): Promise<
	| { readonly kind: "flat" }
	| { readonly kind: "unprovable" }
	| {
			readonly kind: "enrolled";
			readonly rows: readonly GovernanceIdentityRow[];
			readonly expiries: ReadonlyMap<string, readonly string[]>;
	  }
> {
	const port = capturePostgresProtectedAdmission(
		context,
		policyStore,
		governanceRuntimeBinding(policyStore),
	);
	const enrollment = await postgresEnrollment(context, tx, tenantId);
	if (enrollment === "unprovable") return { kind: "unprovable" };
	if (enrollment === "flat") return { kind: "flat" };
	const instant =
		evaluatedAt !== undefined && evaluatedAt.length > 0
			? evaluatedAt
			: await postgresEvaluatedAt(tx, context);
	if (!port || instant === undefined) return { kind: "unprovable" };
	const collected = await collectGovernanceIdentity(subjects, (subject) =>
		postgresReadPrincipal(
			port,
			tx,
			tenantId,
			subject,
			instant,
			context.groupSubjectTypes.has(subject.type) ? "target" : "actor",
		),
	);
	if (collected === "unavailable") return { kind: "unprovable" };
	return { kind: "enrolled", ...collected };
}

async function postgresProjectionClosure(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	policyStore: PolicyStore | undefined,
	subject: GovernanceFoundationRef,
	evaluatedAt?: string,
): Promise<readonly GovernanceFoundationRef[] | "flat" | "unavailable"> {
	const port = capturePostgresProtectedAdmission(
		context,
		policyStore,
		governanceRuntimeBinding(policyStore),
	);
	const enrollment = await postgresEnrollment(context, tx, tenantId);
	if (enrollment === "unprovable") return "unavailable";
	if (enrollment === "flat") return "flat";
	const instant =
		evaluatedAt !== undefined && evaluatedAt.length > 0
			? evaluatedAt
			: await postgresEvaluatedAt(tx, context);
	if (!port || instant === undefined || subject.type.length === 0 || subject.id.length === 0)
		return "unavailable";
	const read = await postgresReadPrincipal(
		port,
		tx,
		tenantId,
		subject,
		instant,
		context.groupSubjectTypes.has(subject.type) ? "target" : "actor",
	);
	if (read === "unavailable") return "unavailable";
	return governanceClosure(subject, read.groups);
}

async function postgresLockedResource(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
	policyStore: PolicyStore | undefined,
	actor: { readonly type: string; readonly id: string },
	hierarchy: HierarchyReadRuntime | undefined,
): Promise<GovernanceFencedResource | "unbound"> {
	const row = await resourceRow(context, tx, tenantId, resourceId);
	if (!row) return "unbound";
	const snapshot = validatedSnapshot(context, row, resourceId);
	if (!snapshot) return "unbound";
	const port = capturePostgresProtectedAdmission(
		context,
		policyStore,
		governanceRuntimeBinding(policyStore),
	);
	const enrollment = await postgresEnrollment(context, tx, tenantId);
	if (enrollment === "unprovable") return "unbound";
	if (enrollment === "flat")
		return governanceFencedAuthority(snapshot.resource, snapshot.sharingRevision);
	if (!port || hierarchy === undefined) return "unbound";
	try {
		const proof = await postgresProtectedWritePrefix(port, context, tx, tenantId);
		requirePostgresProtectedWriteProof(proof, tx, tenantId);
		const hierarchyRevision = await postgresProtectedHierarchyRevision(port, tx, tenantId);
		if (hierarchyRevision !== proof.hierarchyRevision || hierarchyRevision.length === 0)
			return "unbound";
		const attributes = governanceFencedAttributes(snapshot.resource);
		if (attributes === "unbound") return "unbound";
		const read = await postgresInheritedTargetRead(
			context,
			tx,
			{
				kind: "inherited",
				hierarchy,
				configuration: port.configuration,
			},
			tenantId,
			resourceId,
			actor,
			async () => (await resourceRow(context, tx, tenantId, resourceId)) !== undefined,
		);
		if (
			!("snapshot" in read) ||
			!Array.isArray(read.snapshot.chain) ||
			read.snapshot.chain.length === 0
		)
			return "unbound";
		const parents = governanceChainParents(read.snapshot.chain, {
			type: context.descriptor.resourceType,
			id: resourceId,
		});
		if (parents === "unbound") return "unbound";
		return { parents, attributes, hierarchyRevision };
	} catch (error) {
		if (isRetryableSerializationError(error)) throw error;
		return "unbound";
	}
}

export function createPostgresGovernanceAttachment(
	options: PostgresGovernanceAttachmentOptions,
): PostgresGovernanceAttachmentBundle {
	// Read once: the type the session classifies is the type it binds requests to.
	const binding = options.binding;
	inheritedInvitationOptIn(binding);
	const governedResourceType = options.sharing.resourceType;
	if (!Number.isSafeInteger(options.requestTtlMs) || options.requestTtlMs < 1)
		throw new TypeError("governance requestTtlMs must be a positive safe integer");
	if (!/^[a-z][a-z0-9_]{0,62}$/.test(options.schema))
		throw new TypeError("governance schema must be a lowercase identifier");
	postgresGovernanceTableNames(options.tablePrefix);
	if (binding.executor !== options.executor)
		throw new TypeError("governance binding executor does not match the attachment executor");
	if (binding.policyFence !== options.policyFence)
		throw new TypeError("governance binding policy fence does not match the attachment fence");

	const policyAuthority = postgresGovernancePolicyAuthority(options);
	const staticPolicyDigest = computeEffectivePolicyDigest(options.policy);

	if (options.outbox) {
		const environmentId = options.outbox.environmentId;
		if (!validOpaqueId(environmentId)) throw new TypeError("Invalid governance outbox environment");
		createMutationJournal(options.outbox.tablePrefix);
		bindPostgresGovernanceOutbox(
			binding,
			Object.freeze({
				tablePrefix: options.outbox.tablePrefix,
				environmentId,
			}),
		);
	}

	async function epochOf(): Promise<string | "pending" | "unavailable"> {
		const value =
			typeof options.restoreEpoch === "function"
				? await options.restoreEpoch()
				: options.restoreEpoch;
		if (value === "pending" || value === "unavailable") return value;
		return governanceFoundationOpaqueId(value) ? value : "unavailable";
	}

	async function instantOf(store: PostgresGovernanceStoreSession): Promise<number | "unavailable"> {
		try {
			const value = await store.sealInstant();
			return Number.isSafeInteger(value) && value >= 0 ? value : "unavailable";
		} catch (error) {
			if (error instanceof PostgresGovernanceClockUnavailableError) return "unavailable";
			throw error;
		}
	}

	async function recordGovernedOutbox(
		tx: SerializablePostgresTransaction,
		request: GovernanceFoundationRequest,
		snapshot: GovernanceRuleSnapshot,
		sharingRevision: string,
		occurredAt: number,
		executionKey: string,
	): Promise<void> {
		const outbox = postgresGovernanceOutbox(binding);
		if (!outbox) return;
		const { intent, entry } = governedOutboxEntry({
			request,
			snapshot,
			sharingRevision,
			occurredAt,
			executionKey,
			environmentId: outbox.environmentId,
		});
		await createMutationJournal(outbox.tablePrefix).record(tx, intent, entry);
	}

	const admittedAccess = new WeakMap<
		object,
		NonNullable<ReturnType<typeof transactionGovernanceAccess>>
	>();

	/**
	 * The static role map of every other resource type on this binding, so the live policy compiles
	 * the tenant's custom roles for those types too: a projection reads their memberships as well.
	 */
	function staticMemberRoles(): Map<string, Readonly<Record<string, string>>> {
		const profiles = postgresGovernanceSourceProfiles(binding, options.sharing.resourceType);
		return new Map(
			profiles === "unavailable"
				? []
				: profiles.map((profile) => [profile.resourceType, profile.memberRoles]),
		);
	}

	async function checkedGovernancePolicy(
		tx: SerializablePostgresTransaction,
		tenantId: string,
	): Promise<GovernanceCheckedPolicy | "unavailable"> {
		if (!options.policyFence) {
			if (computeEffectivePolicyDigest(options.policy) !== staticPolicyDigest) return "unavailable";
			return {
				source: "static",
				policy: options.policy,
				memberRoles: options.sharing.memberRoles,
			};
		}
		if (!policyAuthority) return "unavailable";
		try {
			const checked = governanceLivePolicy(
				await policyAuthority.readInTransaction(tx, tenantId),
				options.sharing,
				staticMemberRoles(),
			);
			const access = admittedAccess.get(tx);
			if (!access || checked === "unavailable" || checked.source !== "live") return checked;
			const resource = Object.hasOwn(access.resources, governedResourceType)
				? access.resources[governedResourceType]
				: undefined;
			if (!resource) return "unavailable";
			return {
				...checked,
				policy: access.policy,
				document: access.policy,
				memberRoles: resource.memberRoles,
			};
		} catch (error) {
			if (isRetryableSerializationError(error)) throw error;
			return "unavailable";
		}
	}

	async function directAnswer(
		transaction: unknown,
		command: GovernanceDirectCommand,
	): Promise<GovernanceDirectAnswer> {
		const kind = governanceCommandKind(command.kind);
		if (!kind) return "unavailable";
		try {
			await openPostgresGovernanceStoreSession(transaction as SerializablePostgresTransaction, {
				schema: options.schema,
				tablePrefix: options.tablePrefix,
			});
			const answer = await ruled(
				transaction as SerializablePostgresTransaction,
				command.tenantId,
				command.resourceId,
				kind,
			);
			if (answer.kind === "clear") return "clear";
			if (answer.kind === "snapshot") return "required";
			return "unavailable";
		} catch (error) {
			if (isRetryableSerializationError(error)) throw error;
			return "unavailable";
		}
	}

	const gate: GovernanceDirectGate = { beforeMutation: directAnswer };

	async function eligible(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		subjects: readonly GovernanceFoundationRef[],
		ownerCandidates?: readonly GovernanceFoundationRef[],
	): Promise<"eligible" | "ineligible" | "unavailable"> {
		try {
			const ok = await options.eligibility({
				executor: tx,
				tenantId,
				subjects,
				...(ownerCandidates !== undefined && ownerCandidates.length > 0 ? { ownerCandidates } : {}),
			});
			return classifyGovernanceEligibility(ok);
		} catch (error) {
			if (isRetryableSerializationError(error)) throw error;
			return "unavailable";
		}
	}

	async function ruled(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		command: GovernanceFoundationCommandKind,
	): Promise<GovernanceRuledAnswer> {
		const checked = await checkedGovernancePolicy(tx, tenantId);
		if (checked === "unavailable") return { kind: "unavailable" };
		if (checked.source === "live") {
			const fence = options.policyFence;
			if (!fence) return { kind: "unavailable" };
			try {
				const fenced = await fence({
					executor: tx,
					tenantId,
					expectedPolicy: {
						generation: checked.generation,
						tenantRolesRevision: checked.tenantRoleRevision,
					},
				});
				if (fenced !== true) return { kind: "unavailable" };
			} catch (error) {
				if (isRetryableSerializationError(error)) throw error;
				return { kind: "unavailable" };
			}
		}
		let raw: unknown;
		try {
			raw = await options.governingRule(tenantId, resourceId, command, {
				executor: tx,
				tenantId,
				resourceType: options.sharing.resourceType,
				resourceId,
				command,
			});
		} catch (error) {
			if (isRetryableSerializationError(error)) throw error;
			return { kind: "unavailable" };
		}
		return governanceRuledAnswer(captureGovernanceRule(raw), checked);
	}

	type LockHold = { rank: GovernanceLockRank; key: string };

	type ClosureAnswer = readonly GovernanceFoundationRef[] | "unavailable";

	type LockAttempt = {
		ledger: GovernanceLockLedger;
		planned: LockHold[];
		store: PostgresGovernanceStoreSession;
		actor: GovernanceFoundationRef;
		/** Acquisition plans by resource id. Kept across attempts: a restart locks the union first. */
		saved: Map<string, GovernanceProjectionPlan>;
		/** Plans this attempt holds G/E/I for. */
		held: Map<string, GovernanceProjectionPlan>;
		/** Parties of the requests loaded in this attempt, by resource id. */
		parties: Map<string, GovernanceFoundationRef[]>;
		/** Subject-only or group-graph closures read in this attempt. */
		closures: Map<string, ClosureAnswer>;
		/**
		 * A read-only inspection: no rank is held, no row is locked and a grown plan never restarts.
		 * The transaction's own snapshot is the consistency boundary.
		 */
		readOnly?: true;
	};

	function holdLock(attempt: LockAttempt, rank: GovernanceLockRank, key: string): void {
		if (attempt.readOnly) return;
		if (!attempt.planned.some((item) => item.rank === rank && item.key === key))
			attempt.planned.push({ rank, key });
		attempt.ledger.hold(rank, key);
	}

	async function lockedRequestWitness(
		store: PostgresGovernanceStoreSession,
		attempt: LockAttempt,
		request: GovernanceFoundationRequest,
	): Promise<"ok" | "unavailable"> {
		holdLock(attempt, "approval", request.requestId);
		const approvals = await store.readApprovals(request.tenantId, request.requestId, true);
		holdLock(attempt, "consent", request.requestId);
		const consent = await store.readOwnerConsent(request.tenantId, request.requestId, true);
		if (approvals.status !== "present" || consent.status === "unreadable") return "unavailable";
		if (!sameGovernanceApprovalWitness(request.decisions, approvals.row))
			throw new GovernanceLockRestart(`approval:${request.requestId}`);
		if (!sameGovernanceConsentWitness(request, consent.status === "present" ? consent.row : null))
			throw new GovernanceLockRestart(`consent:${request.requestId}`);
		return "ok";
	}

	async function lockRank(
		tx: SerializablePostgresTransaction,
		attempt: LockAttempt,
		tenantId: string,
		item: LockHold,
	): Promise<void> {
		const store = attempt.store;
		const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		const profiles = postgresGovernanceSourceProfiles(binding, options.sharing.resourceType);
		if (item.rank === "R") {
			if (!context) throw new Error(`governance lock R:${item.key} was not acquired`);
			await tx.query(
				`SELECT 1 AS locked FROM ${context.resourceTable}
WHERE ${context.tenantColumn} = $1 AND ${context.idColumn} = $2 FOR UPDATE`,
				[tenantId, item.key],
			);
			return;
		}
		if (item.rank === "G" || item.rank === "E") {
			const plan = attempt.saved.get(item.key);
			if (!context || profiles === "unavailable" || !plan)
				throw new Error(`governance lock ${item.rank}:${item.key} was not acquired`);
			const relations = [
				{
					ownerTable: context.ownerTable,
					memberTable: context.memberTable,
					resourceType: options.sharing.resourceType,
					resourceSqlType: context.resourceSqlType,
				},
				...profiles.map((profile) => ({
					ownerTable: profile.ownerTable,
					memberTable: profile.memberTable,
					resourceType: profile.resourceType,
					resourceSqlType: profile.resourceSqlType,
				})),
			];
			const planned = planGovernanceTableAcquisition(relations);
			// Owners before members, each table in physical order, rows FOR UPDATE in
			// (resource, subject) order: the same narrowed scan the projection reader runs.
			for (const relation of item.rank === "G" ? planned.owners : planned.members) {
				const scan =
					item.rank === "G"
						? postgresGovernanceOwnerScan(
								relation.ownerTable,
								tenantId,
								relation.resourceType,
								plan,
								undefined,
								relation.resourceSqlType,
							)
						: postgresGovernanceMemberScan(
								relation.memberTable,
								tenantId,
								relation.resourceType,
								plan,
								undefined,
								relation.resourceSqlType,
							);
				await tx.query(scan.sql, scan.values);
			}
			return;
		}
		if (item.rank === "I") {
			const name = options.identityAssignmentTable;
			const plan = attempt.saved.get(item.key);
			if (!name || !plan) throw new Error(`governance lock I:${item.key} was not acquired`);
			const scan = postgresGovernanceIdentityScan(
				quoteIdentifier([options.schema, name]),
				tenantId,
				plan,
			);
			await tx.query(scan.sql, scan.values);
			return;
		}
		if (item.rank === "request") {
			await store.lockRequest(tenantId, item.key);
			return;
		}
		if (item.rank === "approval") {
			await store.readApprovals(tenantId, item.key, true);
			return;
		}
		if (item.rank === "consent") {
			await store.readOwnerConsent(tenantId, item.key, true);
			return;
		}
		if (item.rank === "outcome") {
			await store.readOutcomes(tenantId, item.key, true);
			return;
		}
		throw new Error(`governance lock ${item.rank}:${item.key} was not acquired`);
	}

	/**
	 * The closure function this tenant's evidence supports: the enrolled projection, a bound group
	 * graph, or subject-only. The same source the seal facts use.
	 */
	async function closureSource(
		context: PostgresAdapterContext,
		tx: SerializablePostgresTransaction,
		tenantId: string,
		cache: Map<string, ClosureAnswer>,
		evaluatedAt: string | undefined,
	): Promise<((subject: GovernanceFoundationRef) => Promise<ClosureAnswer>) | "unavailable"> {
		const enrollment = await postgresEnrollment(context, tx, tenantId);
		if (enrollment === "unprovable") return "unavailable";
		if (enrollment === "enrolled")
			return async (subject) => {
				const closure = await postgresProjectionClosure(
					context,
					tx,
					tenantId,
					options.policyStore,
					subject,
					evaluatedAt,
				);
				return closure === "flat" ? "unavailable" : closure;
			};
		const groups = governanceGroupEvidence(
			options.groupGraph,
			context.groupSubjectTypes,
			options.evidenceSources?.groups,
		);
		if (groups === "unavailable") return "unavailable";
		return async (subject) => {
			const key = JSON.stringify([subject.type, subject.id]);
			const known = cache.get(key);
			if (known !== undefined) return known;
			const closure = await postgresGovernancePrincipalClosure(tx, {
				schema: options.schema,
				tenantId,
				subject,
				...groups,
			});
			cache.set(key, closure);
			return closure;
		};
	}

	/**
	 * Discover the acquisition plan before the narrowed lock: the resource's chain, and the closures
	 * of the actor, the owner, every party of a request loaded for this resource, and `parties`.
	 * Unreadable evidence narrows to what is known; the seal facts then answer unavailable or the
	 * recheck restarts.
	 */
	async function discoverProjectionPlan(
		context: PostgresAdapterContext,
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		attempt: LockAttempt,
		owner: GovernanceFoundationRef | undefined,
		parties: readonly GovernanceFoundationRef[],
	): Promise<GovernanceProjectionPlan> {
		const resource = { type: options.sharing.resourceType, id: resourceId };
		const subjects = [
			attempt.actor,
			...(owner ? [owner] : []),
			...(attempt.parties.get(resourceId) ?? []),
			...parties,
		].filter((subject) => subject.type.length > 0 && subject.id.length > 0);
		let parents: readonly GovernanceFoundationRef[] = [];
		let evaluatedAt: string | undefined;
		const checked = await checkedGovernancePolicy(tx, tenantId);
		let hierarchy: HierarchyReadRuntime | undefined;
		if (checked !== "unavailable" && checked.source === "live" && options.policyStore) {
			evaluatedAt = await postgresEvaluatedAt(tx, context);
			if (evaluatedAt !== undefined) {
				try {
					hierarchy = transactionHierarchyRuntime(
						options.policyStore,
						tenantId,
						checked.transactionPolicy,
						evaluatedAt,
					);
				} catch (error) {
					if (isRetryableSerializationError(error)) throw error;
				}
			}
		}
		const locked = await postgresLockedResource(
			context,
			tx,
			tenantId,
			resourceId,
			options.policyStore,
			attempt.actor,
			hierarchy,
		);
		if (locked !== "unbound") parents = locked.parents;
		const close = await closureSource(context, tx, tenantId, attempt.closures, evaluatedAt);
		const closures: (readonly GovernanceFoundationRef[])[] = [];
		for (const subject of subjects) {
			const closure = close === "unavailable" ? "unavailable" : await close(subject);
			closures.push(closure === "unavailable" ? [subject] : closure);
		}
		const plan = governanceProjectionPlan({ resource, parents, closures });
		if (plan !== "unavailable") return plan;
		const fallback = governanceProjectionPlan({ resource, parents: [], closures: [] });
		if (fallback === "unavailable") throw new HierarchyUnavailableError("profile_unbound");
		return fallback;
	}

	/**
	 * Take the narrowed sharing projection once per attempt, owners before members, in the order
	 * the projection reader uses. The first owner/member acquisition is the ordered narrowed scan,
	 * never a resource-local read: two governed resources then cannot cross their prefixes. A plan
	 * saved by an earlier attempt is part of what is locked.
	 */
	async function lockGovernanceProjection(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		attempt: LockAttempt,
		hints: {
			readonly owner?: GovernanceFoundationRef;
			readonly parties?: readonly GovernanceFoundationRef[];
		} = {},
	): Promise<void> {
		if (attempt.readOnly) return;
		holdLock(attempt, "R", resourceId);
		await lockRank(tx, attempt, tenantId, { rank: "R", key: resourceId });
		if (attempt.held.has(resourceId)) return;
		const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		if (!context) throw new HierarchyUnavailableError("profile_unbound");
		let owner = hints.owner;
		if (owner === undefined) {
			const live = await readLive(tx, tenantId, resourceId);
			if (live !== "unavailable") owner = live.owner;
		}
		const discovered = await discoverProjectionPlan(
			context,
			tx,
			tenantId,
			resourceId,
			attempt,
			owner,
			hints.parties ?? [],
		);
		const saved = attempt.saved.get(resourceId);
		const plan = saved ? governanceProjectionPlanUnion(saved, discovered) : discovered;
		attempt.saved.set(resourceId, plan);
		const ranks: GovernanceLockRank[] = ["G", "E"];
		if (options.identityAssignmentTable !== undefined) ranks.push("I");
		for (const rank of ranks) {
			holdLock(attempt, rank, resourceId);
			await lockRank(tx, attempt, tenantId, { rank, key: resourceId });
		}
		attempt.held.set(resourceId, plan);
	}

	/**
	 * Recheck after locking: the plan the seal needs must be the one held. A plan that grew (a new
	 * parent link, owner, party or closure member) is saved and the attempt restarts, so the next
	 * attempt locks the union before anything else. The restart bound answers unavailable.
	 */
	function heldProjectionPlan(
		attempt: LockAttempt,
		resourceId: string,
		needed: GovernanceProjectionPlan,
	): GovernanceProjectionPlan {
		if (attempt.readOnly) return needed;
		const held = attempt.held.get(resourceId);
		if (held && governanceProjectionPlanCovers(held, needed)) return held;
		const saved = attempt.saved.get(resourceId);
		attempt.saved.set(resourceId, saved ? governanceProjectionPlanUnion(saved, needed) : needed);
		throw new GovernanceLockRestart(`G:${resourceId}`);
	}

	async function readLive(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
	): Promise<GovernanceLiveWitness | "unavailable"> {
		const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		if (!context) return "unavailable";
		const row = await resourceRow(context, tx, tenantId, resourceId);
		if (!row) return "unavailable";
		const version = resourceVersionFrom(context, row);
		const revision = sharingRevisionFrom(context, row);
		if (!version || !revision) return "unavailable";
		const owners = await tx.query<SqlRow>(
			`SELECT subject_type, subject_id, incarnation_id FROM ${context.ownerTable}
WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_type, subject_id LIMIT 2`,
			[tenantId, resourceId],
		);
		const ownerRow = owners.rows.length === 1 ? owners.rows[0] : undefined;
		if (!ownerRow) return "unavailable";
		const ownerType = governanceRowText(ownerRow, "subject_type");
		const ownerId = governanceRowText(ownerRow, "subject_id");
		const incarnation = governanceRowText(ownerRow, "incarnation_id");
		if (!ownerType || !ownerId || !incarnation) return "unavailable";
		const members = await tx.query<SqlRow>(
			`SELECT subject_type, subject_id, role, expires_at, (date_part('microseconds', expires_at)::int % 1000) AS expiry_remainder_micros FROM ${context.memberTable}
WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_type, subject_id, role LIMIT $3`,
			[tenantId, resourceId, GOVERNANCE_PROJECTION_ROW_CAP + 1],
		);
		if (members.rows.length > GOVERNANCE_PROJECTION_ROW_CAP) return "unavailable";
		const memberships = governanceLiveMemberships(members.rows);
		if (!memberships) return "unavailable";
		return {
			version,
			revision,
			incarnation,
			owner: { type: ownerType, id: ownerId },
			memberships,
		};
	}

	type GovernanceIncarnationWitness =
		| {
				readonly status: "live";
				readonly incarnation: string;
				readonly owner: GovernanceFoundationRef;
		  }
		| { readonly status: "absent" }
		| { readonly status: "unavailable" };

	/**
	 * Minimal incarnation witness for terminal checks: distinguishes no live incarnation (no
	 * resource row, or sharing state never initialized / deleted) and a single live incarnation
	 * without reading the bounded membership projection. Malformed multi-owner or blank owner
	 * rows remain unavailable.
	 */
	async function readIncarnation(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		lockOwner = false,
	): Promise<GovernanceIncarnationWitness> {
		const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		if (!context) return { status: "unavailable" };
		const row = await resourceRow(context, tx, tenantId, resourceId);
		if (!row) return { status: "absent" };
		const owners = await tx.query<SqlRow>(
			`SELECT subject_type, subject_id, incarnation_id FROM ${context.ownerTable}
WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_type, subject_id LIMIT 2${lockOwner ? " FOR UPDATE" : ""}`,
			[tenantId, resourceId],
		);
		if (owners.rows.length === 0) return { status: "absent" };
		if (owners.rows.length !== 1) return { status: "unavailable" };
		const ownerRow = owners.rows[0];
		if (!ownerRow) return { status: "unavailable" };
		const ownerType = governanceRowText(ownerRow, "subject_type");
		const ownerId = governanceRowText(ownerRow, "subject_id");
		const incarnation = governanceRowText(ownerRow, "incarnation_id");
		if (!ownerType || !ownerId || !incarnation) return { status: "unavailable" };
		return { status: "live", incarnation, owner: { type: ownerType, id: ownerId } };
	}

	async function liveView(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		attempt: LockAttempt,
	): Promise<GovernanceLiveWitness | "unavailable"> {
		const discovered = await readLive(tx, tenantId, resourceId);
		if (discovered === "unavailable") return "unavailable";
		await lockGovernanceProjection(tx, tenantId, resourceId, attempt, { owner: discovered.owner });
		const locked = await readLive(tx, tenantId, resourceId);
		if (locked === "unavailable" || !sameGovernanceLiveWitness(discovered, locked))
			throw new GovernanceLockRestart(`R:${resourceId}`);
		return locked;
	}

	const factAuthorityByTransaction = new WeakMap<object, Map<string, GovernanceFactAuthority>>();
	const ruledByTransaction = new WeakMap<object, Map<string, GovernanceRuledAnswer>>();

	function typedCacheKey(...parts: readonly string[]): string {
		return [options.sharing.resourceType, ...parts].join(String.fromCharCode(0));
	}

	/**
	 * Classify flat/enrolled under the writer barrier before this adapter reads
	 * any governance evidence.  The classification owns B/A; an enrolled route
	 * then extends it through H/Gg before the sharing projection prefix.
	 */
	async function governanceRoutePrefix(
		context: PostgresAdapterContext,
		tx: SerializablePostgresTransaction,
		tenantId: string,
	): Promise<boolean> {
		// Legacy flat-only attachments have no registered protected writer profile;
		// there is no B/A barrier relation to acquire on those bindings. Storage claimed as
		// inheriting cannot be classified without one: fail closed.
		const runtimeBinding = governanceRuntimeBinding(options.policyStore);
		if (context.writerBarrier === undefined) {
			if (runtimeBinding?.types.length || storageInheriting(context.options))
				throw new HierarchyUnavailableError("not_enrolled");
			return false;
		}
		const route = await classifyWriterTenant(context, tx, tenantId);
		const port = capturePostgresProtectedAdmission(context, options.policyStore, runtimeBinding);
		if (route.kind === "flat") {
			if (runtimeBinding?.types.length || port?.configuration.inheritance)
				throw new HierarchyUnavailableError("not_enrolled");
			return false;
		}
		const proof = await postgresProtectedWritePrefix(port, context, tx, tenantId);
		requirePostgresProtectedWriteProof(proof, tx, tenantId);
		return true;
	}

	async function ruledFor(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		command: GovernanceFoundationCommandKind,
	) {
		const key = typedCacheKey(tenantId, resourceId, command);
		let byKey = ruledByTransaction.get(tx);
		if (!byKey) {
			const created = new Map<string, GovernanceRuledAnswer>();
			ruledByTransaction.set(tx, created);
			byKey = created;
		}
		const existing = byKey.get(key);
		if (existing) return existing;
		const answer = await ruled(tx, tenantId, resourceId, command);
		byKey.set(key, answer);
		return answer;
	}

	function rememberFactAuthority(
		tx: object,
		resourceId: string,
		authority: GovernanceFactAuthority,
	): GovernanceFactAuthority {
		let byResource = factAuthorityByTransaction.get(tx);
		if (!byResource) {
			const created = new Map<string, GovernanceFactAuthority>();
			factAuthorityByTransaction.set(tx, created);
			byResource = created;
		}
		const cacheKey = typedCacheKey(resourceId);
		const existing = byResource.get(cacheKey);
		if (existing) return existing;
		byResource.set(cacheKey, authority);
		return authority;
	}

	function loadRequestFactAuthority(
		tenantId: string,
		actor: GovernanceFoundationRef,
	): GovernanceFactAuthority | "unavailable" {
		const durableContext: string[] = [];
		let tenantValue: string | undefined;
		const identityProjection: "complete" | "absent" =
			actor.type.length > 0 && actor.id.length > 0 ? "complete" : "absent";
		if (tenantId.length > 0) {
			durableContext.push("tenant");
			tenantValue = tenantId;
		}
		return createGovernanceFactAuthority({
			identity: identityProjection,
			resource: "absent",
			durableContext,
			...(tenantValue !== undefined ? { tenantId: tenantValue } : {}),
		});
	}

	async function loadFactAuthority(
		attempt: LockAttempt,
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		actor: GovernanceFoundationRef,
		checked: GovernanceCheckedPolicy,
	): Promise<GovernanceFactAuthority | "unavailable"> {
		const cached = factAuthorityByTransaction.get(tx)?.get(typedCacheKey(resourceId));
		if (cached) return cached;
		const durableContext: string[] = [];
		let tenantValue: string | undefined;
		let sharingValue: string | undefined;
		let resourceProjection: "complete" | "absent" = "absent";
		let identityProjection: "complete" | "absent" = "absent";
		let resourceAttributes: Readonly<Record<string, unknown>> | undefined;
		if (actor.type.length > 0 && actor.id.length > 0) identityProjection = "complete";
		if (tenantId.length > 0) {
			durableContext.push("tenant");
			tenantValue = tenantId;
		}
		const bound = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		if (bound && resourceId.length > 0) {
			// The enrolled admission prefix owns B/A/H/Gg and must precede the
			// sharing R/G/E/I projection even on the first attempt.
			await governanceRoutePrefix(bound, tx, tenantId);
			const live = await liveView(tx, tenantId, resourceId, attempt);
			if (live !== "unavailable" && live.revision.length > 0) {
				durableContext.push("sharing");
				sharingValue = live.revision;
			}
			let factoryHierarchy: HierarchyReadRuntime | undefined;
			if (checked.source === "live" && options.policyStore) {
				const at = await postgresEvaluatedAt(tx, bound);
				if (at) {
					try {
						factoryHierarchy = transactionHierarchyRuntime(
							options.policyStore,
							tenantId,
							checked.transactionPolicy,
							at,
						);
					} catch (error) {
						if (isRetryableSerializationError(error)) throw error;
					}
				}
			}
			const lockedResource = await postgresLockedResource(
				bound,
				tx,
				tenantId,
				resourceId,
				options.policyStore,
				actor,
				factoryHierarchy,
			);
			if (lockedResource !== "unbound") {
				resourceProjection = "complete";
				resourceAttributes = lockedResource.attributes;
			}
		}
		const authority = createGovernanceFactAuthority({
			identity: identityProjection,
			resource: resourceProjection,
			durableContext,
			...(tenantValue !== undefined ? { tenantId: tenantValue } : {}),
			...(sharingValue !== undefined ? { sharingRevision: sharingValue } : {}),
			...(resourceAttributes !== undefined ? { resourceAttributes } : {}),
		});
		if (authority === "unavailable") return "unavailable";
		return rememberFactAuthority(tx, resourceId, authority);
	}

	async function facts(
		tx: SerializablePostgresTransaction,
		store: PostgresGovernanceStoreSession,
		tenantId: string,
		resourceId: string,
		command: GovernanceFoundationCommandKind,
		target: GovernanceFoundationRef,
		actor: GovernanceFoundationRef,
		attempt: LockAttempt,
		parties: readonly GovernanceFoundationRef[] = [],
		payloadType?: string,
	): Promise<GovernanceSealFacts | "unavailable"> {
		if (payloadType !== undefined && payloadType !== options.sharing.resourceType)
			return "unavailable";
		const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		if (!context || resourceId.length === 0) return "unavailable";
		try {
			await governanceRoutePrefix(context, tx, tenantId);
		} catch (error) {
			if (error instanceof GovernanceLockRestart) throw error;
			if (isRetryableSerializationError(error)) throw error;
			return "unavailable";
		}
		const now = await instantOf(store);
		if (now === "unavailable") return "unavailable";
		const discovered = await readLive(tx, tenantId, resourceId);
		if (discovered === "unavailable") return "unavailable";
		await lockGovernanceProjection(tx, tenantId, resourceId, attempt, {
			owner: discovered.owner,
			parties: [actor, target, ...parties],
		});
		const held = await readLive(tx, tenantId, resourceId);
		if (held === "unavailable" || !sameGovernanceLiveWitness(discovered, held))
			throw new GovernanceLockRestart(`R:${resourceId}`);
		let live = held;
		const answer = await ruledFor(tx, tenantId, resourceId, command);
		if (answer.kind === "unavailable") return "unavailable";
		const memberRoles = answer.checked.memberRoles;
		const otherMemberRoles =
			answer.checked.source === "live" ? answer.checked.otherMemberRoles : undefined;
		const document =
			answer.checked.source === "live" ? answer.checked.document : answer.checked.policy;
		let evaluatedAt: string | undefined;
		let hierarchy: HierarchyReadRuntime | undefined;
		if (answer.checked.source === "live" && options.policyStore) {
			evaluatedAt = await postgresEvaluatedAt(tx, context);
			if (evaluatedAt !== undefined) {
				try {
					hierarchy = transactionHierarchyRuntime(
						options.policyStore,
						tenantId,
						answer.checked.transactionPolicy,
						evaluatedAt,
					);
				} catch (error) {
					if (isRetryableSerializationError(error)) throw error;
					hierarchy = undefined;
				}
			}
		}
		const targetEligibility = await eligible(
			tx,
			tenantId,
			[target],
			command === "transferOwnership" ? [target] : undefined,
		);
		const lockedResource = await postgresLockedResource(
			context,
			tx,
			tenantId,
			resourceId,
			options.policyStore,
			actor,
			hierarchy,
		);
		const sourceProfiles = postgresGovernanceSourceProfiles(binding, options.sharing.resourceType);
		const projected = await postgresFencedIdentity(
			context,
			tx,
			tenantId,
			options.policyStore,
			[actor, target, live.owner, ...parties],
			evaluatedAt,
		);
		if (
			lockedResource === "unbound" ||
			sourceProfiles === "unavailable" ||
			projected.kind === "unprovable"
		)
			return "unavailable";
		let identity:
			| { readonly identityRows: readonly GovernanceIdentityRow[] }
			| { readonly identityAssignmentTable: string }
			| { readonly identitySource: "none" | "unbound" };
		let groupGraphBound: boolean;
		let closePrincipal: (
			subject: GovernanceFoundationRef,
		) => Promise<readonly GovernanceFoundationRef[] | "unavailable">;
		if (projected.kind === "enrolled") {
			identity = { identityRows: projected.rows };
			groupGraphBound = true;
			closePrincipal = async (subject) => {
				const closure = await postgresProjectionClosure(
					context,
					tx,
					tenantId,
					options.policyStore,
					subject,
					evaluatedAt,
				);
				return closure === "flat" ? "unavailable" : closure;
			};
		} else {
			const identitySource = governanceIdentityEvidence({
				...(options.identityAssignmentTable !== undefined
					? { identityAssignmentTable: options.identityAssignmentTable }
					: {}),
				...(options.evidenceSources?.identity !== undefined
					? { identity: options.evidenceSources.identity }
					: {}),
			});
			const groups = governanceGroupEvidence(
				options.groupGraph,
				context.groupSubjectTypes,
				options.evidenceSources?.groups,
			);
			if (identitySource === "unavailable" || groups === "unavailable") return "unavailable";
			identity = identitySource;
			groupGraphBound = options.groupGraph !== undefined;
			// A fresh cache: the closures discovered before the lock are not evidence. Anything read
			// since (an eligibility callback, a concurrent writer before the lock) shows up here.
			const flatClose = await closureSource(context, tx, tenantId, new Map(), evaluatedAt);
			if (flatClose === "unavailable") return "unavailable";
			closePrincipal = flatClose;
		}
		// The closures the seal relies on, read once after the lock: the recheck compares the plan
		// they need with the one held, and the seal evidence reuses these same answers. Closures that
		// grew past the held plan restart the attempt with the union locked first.
		const closureOf = new Map<string, ClosureAnswer>();
		const closeOnce = async (subject: GovernanceFoundationRef): Promise<ClosureAnswer> => {
			const key = JSON.stringify([subject.type, subject.id]);
			const known = closureOf.get(key);
			if (known !== undefined) return known;
			const closure = await closePrincipal(subject);
			closureOf.set(key, closure);
			return closure;
		};
		const resourceRef = { type: options.sharing.resourceType, id: resourceId };
		const neededClosures: (readonly GovernanceFoundationRef[])[] = [];
		for (const subject of [actor, target, live.owner, ...parties]) {
			const closure = await closeOnce(subject);
			neededClosures.push(closure === "unavailable" ? [subject] : closure);
		}
		const needed = governanceProjectionPlan({
			resource: resourceRef,
			parents: lockedResource.parents,
			closures: neededClosures,
		});
		if (needed === "unavailable") return "unavailable";
		const plan = heldProjectionPlan(attempt, resourceId, needed);
		// Subject-only evidence cannot see a party's teams. When any team row reaches this resource,
		// no party's standing is confirmed except one its own rows explicitly deny (see the seal
		// evidence). A bound graph or the enrolled projection resolves groups and is unaffected.
		const sourceGroupTypes = new Map(
			sourceProfiles.map((profile) => [profile.resourceType, profile.groupSubjectTypes] as const),
		);
		const subjectOnly =
			projected.kind !== "enrolled" &&
			options.groupGraph === undefined &&
			options.evidenceSources?.groups === "none";
		const anyGroupSubjectTypes = new Set([
			...context.groupSubjectTypes,
			...sourceProfiles.flatMap((profile) => [...profile.groupSubjectTypes]),
		]);
		const projection = await postgresGovernanceProjection(tx, {
			schema: options.schema,
			tenantId,
			resourceType: options.sharing.resourceType,
			now,
			memberTable: context.memberTable,
			ownerTable: context.ownerTable,
			resourceSqlType: context.resourceSqlType,
			memberRoles,
			ownershipRole: options.sharing.ownershipRole,
			...(sourceProfiles.length > 0
				? {
						sourceProfiles: sourceProfiles.map((profile) => {
							const resources = admittedAccess.get(tx)?.resources;
							const resource =
								resources && Object.hasOwn(resources, profile.resourceType)
									? resources[profile.resourceType]
									: undefined;
							return {
								...profile,
								ownershipRole: resource?.ownershipRole ?? profile.ownershipRole,
								memberRoles:
									resource?.memberRoles ??
									otherMemberRoles?.get(profile.resourceType) ??
									profile.memberRoles,
							};
						}),
					}
				: {}),
			...identity,
			lockedResource,
			plan,
			...(attempt.readOnly ? { readOnly: true } : {}),
			...(subjectOnly
				? {
						groupProbe: {
							identity: anyGroupSubjectTypes,
							members: new Map([
								[context.memberTable, context.groupSubjectTypes],
								...sourceProfiles.map(
									(profile) => [profile.memberTable, profile.groupSubjectTypes] as const,
								),
							]),
						},
					}
				: {}),
		});
		if (projection === "unavailable") return "unavailable";
		const inheritingTypes = new Set(
			admittedAccess.has(tx)
				? governanceRuntimeBinding(options.policyStore)?.types
				: options.sharing.inheritingTypes,
		);
		const subjectOnlyIncomplete =
			subjectOnly &&
			governanceSubjectOnlyIncomplete({
				groupSubjectTypes: (scopeType) =>
					sourceGroupTypes.get(scopeType) ?? context.groupSubjectTypes,
				anyGroupSubjectTypes,
				resource: { type: options.sharing.resourceType, id: resourceId },
				parents: lockedResource.parents,
				inheritingTypes,
				policy: document,
				memberships: projection.memberships,
				identityAssignments: projection.identityAssignments as never,
				...(projection.tenantGroupMembership ? { tenantGroupMembership: true } : {}),
			});
		const confirmed = await readLive(tx, tenantId, resourceId);
		if (confirmed === "unavailable" || !sameGovernanceLiveWitness(discovered, confirmed))
			throw new GovernanceLockRestart(`R:${resourceId}`);
		live = confirmed;
		const factAuthority = await loadFactAuthority(
			attempt,
			tx,
			tenantId,
			resourceId,
			actor,
			answer.checked,
		);
		if (factAuthority === "unavailable") return "unavailable";
		return {
			now,
			policy: governanceSealPolicy(answer),
			incarnation: live.incarnation,
			memberships: live.memberships,
			owner: live.owner,
			sharingRevision: live.revision,
			targetEligibility,
			targetKind: context.groupSubjectTypes.has(target.type) ? "group" : "user",
			partyEligibility: async (subject) =>
				context.groupSubjectTypes.has(subject.type)
					? "ineligible"
					: eligible(tx, tenantId, [subject]),
			groupGraphBound,
			inheritingTypes,
			projection,
			...(projected.kind === "enrolled" ? { identityExpiries: projected.expiries } : {}),
			// A closure outside the locked plan was never read: unavailable, not a narrower proof.
			principalClosure: async (subject) => {
				const closure = await closeOnce(subject);
				if (closure === "unavailable") return closure;
				const reach = governanceProjectionPlan({
					resource: resourceRef,
					parents: [],
					closures: [closure],
				});
				return reach !== "unavailable" && governanceProjectionPlanCovers(plan, reach)
					? closure
					: "unavailable";
			},
			policyDocument: document,
			memberRoles,
			ownershipRole: options.sharing.ownershipRole,
			management: options.sharing.management,
			resource: { type: options.sharing.resourceType, id: resourceId },
			parents: lockedResource.parents,
			attributes: lockedResource.attributes,
			lockedResource,
			factAuthority,
			...(subjectOnlyIncomplete ? { subjectOnlyIncomplete } : {}),
			...(subjectOnly ? { subjectOnlyGroupTypes: anyGroupSubjectTypes } : {}),
		};
	}

	async function directOwnerWitness(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		resourceId: string,
		actor: GovernanceFoundationRef,
		attempt: LockAttempt,
	): Promise<"owner" | "refused" | "failure"> {
		const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
		if (!context) return "failure";
		await governanceRoutePrefix(context, tx, tenantId);
		let row;
		try {
			await lockGovernanceProjection(tx, tenantId, resourceId, attempt);
			row = await resourceRow(context, tx, tenantId, resourceId);
		} catch (error) {
			if (error instanceof GovernanceLockRestart) throw error;
			if (isRetryableSerializationError(error)) throw error;
			return "failure";
		}
		if (!row) return "refused";
		let snapshot;
		try {
			snapshot = validatedSnapshot(context, row, resourceId);
		} catch (error) {
			if (error instanceof GovernanceLockRestart) throw error;
			if (isRetryableSerializationError(error)) throw error;
			return "failure";
		}
		if (!snapshot) return "failure";
		let owners;
		try {
			owners = await tx.query<SqlRow>(
				`SELECT subject_type, subject_id FROM ${context.ownerTable}
WHERE tenant_id = $1 AND resource_id = $2 ORDER BY subject_type, subject_id`,
				[tenantId, resourceId],
			);
		} catch (error) {
			if (error instanceof GovernanceLockRestart) throw error;
			if (isRetryableSerializationError(error)) throw error;
			return "failure";
		}
		const ownerRow = owners.rows.length === 1 ? owners.rows[0] : undefined;
		if (!ownerRow) return "refused";
		const ownerType = governanceRowText(ownerRow, "subject_type");
		const ownerId = governanceRowText(ownerRow, "subject_id");
		if (!ownerType || !ownerId) return "failure";
		if (ownerType !== actor.type || ownerId !== actor.id) return "refused";
		return "owner";
	}

	function sessionPort(
		tx: SerializablePostgresTransaction,
		store: PostgresGovernanceStoreSession,
		tenant: TenantContext,
		attempt: LockAttempt,
	): GovernanceSqlPort {
		const attemptFloor = createGovernanceAttemptFloor();
		return {
			now: async () => {
				const value = await instantOf(store);
				if (value === "unavailable") return "unavailable";
				const floor = attemptFloor.floor();
				if (floor !== undefined && value < floor) return "unavailable";
				return value;
			},
			restoreEpoch: () => epochOf(),
			governingRule: async (
				tenantId,
				resourceId,
				command,
				resourceType,
				sharingRoles,
				fieldSharingRoles,
			) => {
				if (tenantId !== tenant.tenantId || resourceType !== options.sharing.resourceType)
					return "unavailable";
				const answer = await ruledFor(tx, tenantId, resourceId, command);
				if (answer.kind === "unavailable") return "unavailable";
				const roles = governanceBoundPolicyRoles(
					answer.checked.memberRoles,
					options.sharing.ownershipRole,
					{
						command,
						sharingRoles: sharingRoles ?? [],
						...(fieldSharingRoles ? { fieldSharingRoles } : {}),
					},
				);
				if (roles === "unavailable") return "unavailable";
				const fieldRoles = governanceBoundPolicyRoles(
					answer.checked.memberRoles,
					options.sharing.ownershipRole,
					{ command, sharingRoles: fieldSharingRoles ?? sharingRoles ?? [] },
				);
				if (fieldRoles === "unavailable") return "unavailable";
				const authority = loadRequestFactAuthority(tenantId, tenant.actor);
				if (authority === "unavailable") return "unavailable";
				const tuples = governanceOperationTuples({
					policy: answer.checked.policy,
					managementPermissions: [
						governanceManagementPermission(command, options.sharing.management),
					],
					boundRoles: roles,
				});
				if (
					tuples === "unavailable" ||
					governanceSessionFactGate(
						answer.checked.policy,
						roles,
						tuples,
						authority,
						fieldRoles,
						"request",
					) !== "ok"
				)
					return "unavailable";
				if (answer.kind === "clear") return "clear";
				return answer.snapshot;
			},
			factSources: async (query) => {
				if (
					query.tenantId !== tenant.tenantId ||
					query.resourceId.length === 0 ||
					query.resourceType !== options.sharing.resourceType
				)
					return "unavailable";
				const answer = await ruledFor(tx, query.tenantId, query.resourceId, query.command);
				if (answer.kind === "unavailable") return "unavailable";
				const boundRoles = governanceBoundPolicyRoles(
					answer.checked.memberRoles,
					options.sharing.ownershipRole,
					query,
				);
				if (boundRoles === "unavailable") return "unavailable";
				const fieldRoles = governanceBoundPolicyRoles(
					answer.checked.memberRoles,
					options.sharing.ownershipRole,
					{ command: query.command, sharingRoles: query.fieldSharingRoles ?? query.sharingRoles },
				);
				if (fieldRoles === "unavailable") return "unavailable";
				const authority =
					query.phase === "request"
						? loadRequestFactAuthority(query.tenantId, tenant.actor)
						: await loadFactAuthority(
								attempt,
								tx,
								query.tenantId,
								query.resourceId,
								tenant.actor,
								answer.checked,
							);
				if (authority === "unavailable") return "unavailable";
				return {
					policy: answer.checked.policy,
					authority,
					managementPermission: governanceManagementPermission(
						query.command,
						options.sharing.management,
					),
					boundRoles,
					fieldRoles,
				};
			},
			callerEligibility: async () => {
				const context = postgresGovernanceEffectContext(binding, governedResourceType);
				if (!context) return "unavailable";
				if (context.groupSubjectTypes.has(tenant.actor.type)) return "ineligible";
				if (
					admittedAccess.has(tx) &&
					(await postgresProjectionClosure(
						context,
						tx,
						tenant.tenantId,
						options.policyStore,
						tenant.actor,
					)) === "unavailable"
				)
					return "unavailable";
				return eligible(tx, tenant.tenantId, [tenant.actor]);
			},
			callerClosure: async () => {
				const bound = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
				if (!bound) return "unavailable";
				const closure = await postgresProjectionClosure(
					bound,
					tx,
					tenant.tenantId,
					options.policyStore,
					{ type: tenant.actor.type, id: tenant.actor.id },
				);
				if (closure === "unavailable") return "unavailable";
				if (closure !== "flat") return closure;
				const groups = governanceGroupEvidence(
					options.groupGraph,
					bound.groupSubjectTypes,
					options.evidenceSources?.groups,
				);
				if (groups === "unavailable") return "unavailable";
				return postgresGovernancePrincipalClosure(tx, {
					schema: options.schema,
					tenantId: tenant.tenantId,
					subject: { type: tenant.actor.type, id: tenant.actor.id },
					...groups,
				});
			},
			ownerTransferGuards: async (resourceId, resourceType) => {
				if (resourceType !== options.sharing.resourceType) return "unavailable";
				const witnessed = await directOwnerWitness(
					tx,
					tenant.tenantId,
					resourceId,
					tenant.actor,
					attempt,
				);
				if (witnessed === "failure") return "unavailable";
				if (witnessed === "refused") return governancePrivateOwnerRefusal();
				const built = await facts(
					tx,
					store,
					tenant.tenantId,
					resourceId,
					"transferOwnership",
					tenant.actor,
					tenant.actor,
					attempt,
					[],
					resourceType,
				);
				if (built === "unavailable" || built.owner === "unavailable") return "unavailable";
				if (built.owner.type !== tenant.actor.type || built.owner.id !== tenant.actor.id)
					return governancePrivateOwnerRefusal();
				return governanceOwnerGuards(built, tenant.tenantId, tenant.actor);
			},
			async load(requestId): Promise<GovernanceSqlLoad> {
				const epoch = await epochOf();
				if (epoch === "pending" || epoch === "unavailable") return { status: "unreadable" };
				const admitted = await admitPostgresGovernanceRequest(
					{ admit: async () => ({ epoch }) },
					store,
					tenant.tenantId,
					requestId,
					async (row) => {
						const approvals = await store.readApprovals(tenant.tenantId, requestId);
						const consent = await store.readOwnerConsent(tenant.tenantId, requestId, false);
						const outcomes = await store.readOutcomes(tenant.tenantId, row.execution_key, false);
						return { row, approvals, consent, outcomes };
					},
					{ request: false },
				);
				if (admitted.status === "absent") return { status: "absent" };
				if (admitted.status !== "admitted") return { status: "unreadable" };
				const loaded = governanceSqlLoadFrom(requestId, admitted.value, attemptFloor);
				if (
					loaded.status === "present" &&
					loaded.request.payload.resource.type === options.sharing.resourceType
				) {
					// The parties this request's seal relies on join the next acquisition plan.
					const resourceId = loaded.request.payload.resource.id;
					attempt.parties.set(resourceId, [
						...(attempt.parties.get(resourceId) ?? []),
						...governanceRequestParties(loaded.request),
					]);
				}
				return loaded;
			},
			async insertRequest(request): Promise<GovernanceSqlWrite> {
				if (request.payload.resource.type !== options.sharing.resourceType) return "unavailable";
				const row = governanceFoundationRequestInsert(request);
				if (!row) return "unavailable";
				const resourceId = request.payload.resource.id;
				if (resourceId.length > 0) {
					const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
					if (!context) return "unavailable";
					holdLock(attempt, "R", resourceId);
					await tx.query(
						`SELECT 1 AS locked FROM ${context.resourceTable}
WHERE ${context.tenantColumn} = $1 AND ${context.idColumn} = $2 FOR UPDATE`,
						[tenant.tenantId, resourceId],
					);
				}
				const inserted = await store.insertRequest(row);
				return inserted.status === "inserted" ? "ok" : "conflict";
			},
			insertApproval: (request, decision) => governanceSqlApprovalInsert(store, request, decision),
			insertConsent: (request) => governanceSqlConsentInsert(store, request),
			transition: (input) => governanceSqlTransition(store, { isState, isRefusal }, input),
			async insertOutcome(outcome): Promise<GovernanceSqlInsert> {
				return governanceOutcomeWrite(
					await store.insertOutcome(governanceFoundationOutcomeInsert(outcome)),
					outcome,
				);
			},
			async terminalEvidence(request) {
				if (
					request.tenantId !== tenant.tenantId ||
					request.payload.resource.type !== options.sharing.resourceType
				)
					return "unavailable";
				const answer = await ruledFor(
					tx,
					tenant.tenantId,
					request.payload.resource.id,
					request.payload.command,
				);
				const now = await instantOf(store);
				if (now === "unavailable") return "unavailable";
				const clock = readGovernanceFoundationClock(() => now);
				if (!clock.ok) return "unavailable";
				const resourceId = request.payload.resource.id;
				const discovered = await readIncarnation(tx, tenant.tenantId, resourceId);
				// Read the minimal incarnation witness first so a missing resource or known incarnation
				// mismatch refuses uniformly without hitting the membership projection cap. A matching
				// incarnation still requires the full bounded live witness.
				let current:
					| { readonly incarnation: string; readonly prior: unknown }
					| "absent"
					| "unavailable" = "unavailable";
				if (discovered.status === "absent") {
					current = "absent";
				} else if (discovered.status === "live") {
					if (discovered.incarnation !== request.payload.resource.incarnation) {
						// Lock only the resource row (rank R) and the single owner row FOR UPDATE without
						// scanning or locking the membership table.
						holdLock(attempt, "R", resourceId);
						await lockRank(tx, attempt, tenant.tenantId, { rank: "R", key: resourceId });
						const locked = await readIncarnation(tx, tenant.tenantId, resourceId, true);
						if (locked.status === "absent") {
							current = "absent";
						} else if (
							locked.status !== "live" ||
							locked.incarnation !== discovered.incarnation ||
							locked.owner.type !== discovered.owner.type ||
							locked.owner.id !== discovered.owner.id
						) {
							throw new GovernanceLockRestart(`R:${resourceId}`);
						} else {
							current = { incarnation: locked.incarnation, prior: "unavailable" };
						}
					} else {
						const live = await liveView(tx, tenant.tenantId, resourceId, attempt);
						if (live === "unavailable") {
							const rechecked = await readIncarnation(tx, tenant.tenantId, resourceId);
							current = rechecked.status === "absent" ? "absent" : "unavailable";
						} else {
							const prior = governanceLivePrior(
								request.payload,
								live.memberships,
								live.owner,
								live.revision,
								now,
							);
							current =
								prior === "unavailable" ? "unavailable" : { incarnation: live.incarnation, prior };
						}
					}
				}
				return {
					now: clock,
					policy: governanceSealPolicy(answer),
					current,
					target: "unavailable",
					parties: [],
				};
			},
			async scanRequestIds(query) {
				if (query.resourceType !== options.sharing.resourceType) return "unavailable";
				const read = await store.scanRequestIds({
					tenantId: tenant.tenantId,
					resourceType: query.resourceType,
					...(query.after === undefined ? {} : { after: query.after }),
					limit: query.limit,
					...(query.resource === undefined ? {} : { resourceId: query.resource.id }),
				});
				return read.status === "present" ? read.row : "unavailable";
			},
			async governanceInspect(resource, permission) {
				if (resource.type !== options.sharing.resourceType || resource.id.length === 0)
					return "unavailable";
				// The facts a seal reads, for the bound actor alone, read from this transaction's snapshot
				// without locking: listing many resources holds no rank, so it never restarts. Core decides
				// the explicit `management.governanceInspect` permission on them.
				const inspection: LockAttempt = {
					...attempt,
					planned: [],
					saved: new Map(),
					held: new Map(),
					parties: new Map(),
					closures: new Map(),
					readOnly: true,
				};
				const built = await facts(
					tx,
					store,
					tenant.tenantId,
					resource.id,
					"grantRole",
					tenant.actor,
					tenant.actor,
					inspection,
					[],
					resource.type,
				);
				if (built === "unavailable") return "unavailable";
				return governanceInspectDecision(built, tenant.actor, permission, tenant.tenantId);
			},
			async sealEvidence(request) {
				if (
					request.tenantId !== tenant.tenantId ||
					request.payload.resource.type !== options.sharing.resourceType
				)
					return "unavailable";
				const built = await facts(
					tx,
					store,
					tenant.tenantId,
					request.payload.resource.id,
					request.payload.command,
					request.payload.target,
					tenant.actor,
					attempt,
					governanceRequestParties(request),
					request.payload.resource.type,
				);
				if (built === "unavailable") return "unavailable";
				return governanceSealEvidence(request, built);
			},
			async commitEffect(request, countedApprovers, reliedAuthorityExpiries = [], recoveryOwner) {
				if (
					request.tenantId !== tenant.tenantId ||
					request.payload.resource.type !== options.sharing.resourceType
				)
					return "unavailable";
				const context = postgresGovernanceEffectContext(binding, options.sharing.resourceType);
				if (!context) return "unavailable";
				const answer = await ruled(
					tx,
					tenant.tenantId,
					request.payload.resource.id,
					request.payload.command,
				);
				if (answer.kind !== "snapshot") return "unavailable";
				const live = await liveView(tx, tenant.tenantId, request.payload.resource.id, attempt);
				if (live === "unavailable") return "unavailable";

				const execution = request.execution;
				if (!execution || execution.executionKey === request.requestId) return "unavailable";
				holdLock(attempt, "request", request.requestId);
				const storedRequest = await store.lockRequest(request.tenantId, request.requestId);
				if (storedRequest.status === "unreadable") return "unavailable";
				if (storedRequest.status !== "present") return "conflict";
				if (!governanceRequestRowBinds(storedRequest.row, request, execution.executionKey))
					return "conflict";
				const witnessed = await lockedRequestWitness(store, attempt, request);
				if (witnessed !== "ok") return witnessed;
				holdLock(attempt, "outcome", execution.executionKey);
				const outcomes = await store.readOutcomes(request.tenantId, execution.executionKey);
				if (outcomes.status === "unreadable") return "unavailable";
				if (outcomes.status !== "present") return "conflict";
				if (!governanceOutcomesOpen(outcomes.row, request, execution)) return "conflict";
				if (countedApprovers.length > GOVERNANCE_FOUNDATION_LIMITS.maxDecisions)
					return "unavailable";
				const occurredAt = governedEffectInstant(
					await instantOf(store),
					request,
					attemptFloor.floor(),
					undefined,
					reliedAuthorityExpiries,
				);
				if (occurredAt === "unavailable") return "unavailable";
				const effect = governanceEffectRequest({
					request,
					actor: { type: tenant.actor.type, id: tenant.actor.id },
					// Recheck the live owner for a transfer or when the seal relies on owner recovery.
					checkedSubjects:
						request.payload.command === "transferOwnership" || recoveryOwner
							? [{ type: live.owner.type, id: live.owner.id }, ...countedApprovers]
							: countedApprovers,
					expectedResourceVersion: live.version,
					expectedSharingRevision: live.revision,
					occurredAt,
					reliedAuthorityExpiries,
					...(options.policyFence
						? {
								expectedPolicy: {
									generation: answer.snapshot.policyRevision,
									tenantRolesRevision: answer.snapshot.tenantRoleRevision,
								},
							}
						: {}),
				});
				if (!effect) return "unavailable";
				let result;
				try {
					let hierarchy: HierarchyReadRuntime | undefined;
					if (answer.checked.source === "live" && options.policyStore) {
						const evaluatedAt = await postgresEvaluatedAt(tx, context);
						if (evaluatedAt !== undefined) {
							hierarchy = transactionHierarchyRuntime(
								options.policyStore,
								request.tenantId,
								answer.checked.transactionPolicy,
								evaluatedAt,
							);
						}
					}
					result = await applyPostgresGovernedEffect(
						context,
						tx,
						effect,
						createGovernedEffectGrant(request.payload.command),
						hierarchy,
					);
				} catch (error) {
					if (error instanceof GovernanceLockRestart) throw error;
					if (isRetryableSerializationError(error)) throw error;
					if (error instanceof HierarchyUnavailableError) return "unavailable";
					throw error;
				}
				if (result.status === "applied" || result.status === "already_applied") {
					const sealedAt = governedEffectInstant(
						await instantOf(store),
						request,
						attemptFloor.floor(),
						occurredAt,
						reliedAuthorityExpiries,
					);
					if (sealedAt === "unavailable") return "unavailable";
					try {
						await recordGovernedOutbox(
							tx,
							request,
							answer.snapshot,
							result.sharingRevision,
							sealedAt,
							execution.executionKey,
						);
					} catch (error) {
						if (error instanceof GovernanceLockRestart) throw error;
						if (isRetryableSerializationError(error)) throw error;
						return "unavailable";
					}
					return "applied";
				}
				if (result.status === "conflict") return "conflict";
				return "unavailable";
			},
		};
	}

	async function admitGovernanceRuntime(
		tx: SerializablePostgresTransaction,
		tenantId: string,
		context: PostgresAdapterContext,
	): Promise<boolean> {
		const inheritance = governanceRuntimeBinding(options.policyStore);
		if (!inheritance?.types.length) return false;
		const checked = await checkedGovernancePolicy(tx, tenantId);
		const at = await postgresEvaluatedAt(tx, context);
		if (checked === "unavailable" || checked.source !== "live" || !options.policyStore || !at)
			throw new HierarchyUnavailableError("policy_incompatible");
		const access = transactionGovernanceAccess(
			options.policyStore,
			tenantId,
			checked.transactionPolicy,
			at,
		);
		if (!access) throw new HierarchyUnavailableError("policy_incompatible");
		const primary = Object.hasOwn(access.resources, governedResourceType)
			? access.resources[governedResourceType]
			: undefined;
		if (
			!primary ||
			primary.management.members !== options.sharing.management.members ||
			primary.management.ownership !== options.sharing.management.ownership ||
			primary.ownershipRole !== options.sharing.ownershipRole
		)
			throw new HierarchyUnavailableError("policy_incompatible");
		for (const [type, source] of Object.entries(access.resources)) {
			const bound = postgresGovernanceEffectContext(binding, type);
			if (
				!bound ||
				source.adapter.governanceBinding !== binding ||
				source.adapter.governanceGate !== bound.options.governanceGate
			)
				throw new HierarchyUnavailableError("policy_incompatible");
		}
		admittedAccess.set(tx, access);
		return (
			inheritance.types.includes(governedResourceType) ||
			isInheritingScope(
				hierarchyTypeGraph(access.policy.resources),
				new Set(inheritance.types),
				governedResourceType,
			)
		);
	}

	const attachment: GovernanceAttachment = {
		binding,
		gate,
		requestTtlMs: options.requestTtlMs,
		async run<T>(
			tenant: TenantContext,
			work: (session: GovernanceSession) => Promise<GovernanceWork<T>>,
			{ readOnly = false }: { readonly readOnly?: boolean } = {},
		): Promise<T> {
			const planned: LockHold[] = [];
			const plans = new Map<string, GovernanceProjectionPlan>();
			try {
				return await withGovernanceLockRestart(() =>
					withSerializableRetry(options.executor, async (tx) => {
						const ledger = createGovernanceLockLedger();

						const rankOf = new Map(GOVERNANCE_LOCK_RANKS.map((rank, index) => [rank, index]));
						planned.sort(
							(left, right) =>
								(rankOf.get(left.rank) ?? 0) - (rankOf.get(right.rank) ?? 0) ||
								(left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
						);
						const context = postgresGovernanceEffectContext(binding, governedResourceType);
						// The session classifies on the adapter bound to this attachment for its type; without
						// one the tenant cannot be classified, so nothing governance-side runs.
						if (!context) throw new HierarchyUnavailableError("profile_unbound");
						// First: every statement below reads, and the first read takes the snapshot. A run that
						// cannot commit decides nothing, so it does not wait for team changes.
						if (!readOnly)
							await lockPostgresGraphMembership(
								context,
								tx,
								options.groupGraph &&
									postgresGovernanceDirectTable(options.schema, options.groupGraph),
							);
						const enrolled = await governanceRoutePrefix(context, tx, tenant.tenantId);
						const ownershipTransferRefused =
							enrolled && (await admitGovernanceRuntime(tx, tenant.tenantId, context));
						const store = await openPostgresGovernanceStoreSession(tx, {
							schema: options.schema,
							tablePrefix: options.tablePrefix,
						});
						const attempt: LockAttempt = {
							ledger,
							planned,
							store,
							actor: { type: tenant.actor.type, id: tenant.actor.id },
							saved: plans,
							held: new Map(),
							parties: new Map(),
							closures: new Map(),
						};
						for (const item of planned) {
							ledger.hold(item.rank, item.key);
							await lockRank(tx, attempt, tenant.tenantId, item);
						}
						// A saved plan locked up front is this attempt's held plan.
						for (const item of planned) {
							const plan = plans.get(item.key);
							if (item.rank === "G" && plan) attempt.held.set(item.key, plan);
						}
						const session = createGovernanceSqlSession(
							sessionPort(tx, store, tenant, attempt),
							governedResourceType,
						);
						const finished = await work({ ...session, ownershipTransferRefused });
						if (!finished.commit) throw new GovernanceRollback(finished.result);
						if (readOnly) throw new TypeError("A read-only governance run cannot commit");
						return finished.result;
					}),
				);
			} catch (error) {
				if (error instanceof GovernanceRollback) return error.value as T;
				throw error;
			}
		},
	};

	registerPostgresGovernanceResource(binding, {
		resourceType: options.sharing.resourceType,
		gate,
		memberRoles: options.sharing.memberRoles,
		ownershipRole: options.sharing.ownershipRole,
	});

	const adapterOptions: PostgresGovernanceAdapterOptions = {
		governanceGate: gate,
		governanceBinding: binding,
		lockEligibleSubjects: options.eligibility,
		...(options.policyFence ? { fencePolicy: options.policyFence } : {}),
	};
	return { attachment, adapterOptions };
}
