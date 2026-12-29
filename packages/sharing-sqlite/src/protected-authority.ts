import {
	type AdmittedRestoreEpochGate,
	type RestoreEpochAuthority,
	type DelegatedAttemptHandle,
	type DelegatedWriteOptions,
	type DelegatedWriteAuthority,
	DelegatedWriteError,
	type ResolvedOutcome,
} from "@rolebook/sharing";
import * as delegationRuntime from "@rolebook/sharing/internal/delegation";
import { captureOutcomeProposal, DelegatedExpiry } from "@rolebook/sharing/internal/delegation";
import {
	createAttemptAuthorityBinder,
	prepareWriteAttempt,
	targetWriteChecks,
	structuralWriteDelegation,
	applyWriteBatch,
	type StagedWrite,
	beginWriteTransaction,
	authorizeWriteParties,
	delegatedTargetPermission,
	type WriteCheck,
	resolveInSession,
} from "@rolebook/sharing/internal/delegation";
import { lockPrincipalGenerations } from "./hierarchy-store.js";
import {
	protectedWriterBarrier,
	sqliteHierarchySession,
	sqliteInheritedReadSession,
} from "./hierarchy-store.js";
import { storageInheriting } from "./inherited-flat-refusal.js";
import {
	captureManagedDelete,
	applyManagedDelete,
	deleteManagedRow,
	validateManagedDelete,
	verifyManagedDelete,
	type ManagedDeleteIntent,
	type CapturedManagedDelete,
} from "./managed-delete.js";
import {
	assertEnrolledParentColumn,
	bindSqliteManagedMove,
	captureManagedMoveIntent,
	type SqliteManagedMoveDescriptor,
	type ManagedMoveIntent,
	type CapturedManagedMove,
} from "./managed-move.js";
import {
	isRetryableBusyError,
	retryBusy,
	runImmediateAttempt,
	withDeferredRetry,
	withImmediateRetry,
} from "./sql.js";
export type { ManagedDeleteIntent } from "./managed-delete.js";
import { randomUUID } from "node:crypto";
import { canonicalValueJson, type ResourceRef, type TrustedResource } from "@rolebook/core";
import {
	DELEGATION_LIMITS,
	captureAuthorizationDecisionMetadata,
	ConsistencyUnavailableError,
	validOpaqueId,
	type AuthorityRevision,
	type AuthorizationDecisionMetadata,
	type DelegatedDispatchOptions,
	type TenantContext,
	type TenantPrincipal,
	type SharingResourceConfigurations,
	type SharingAccessSnapshot,
	type VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	authorizationFactsForMutation,
	authorizeManagedFields,
	assertHierarchyBatchReceiptResult,
	assertSameProtectedAdmissionBundle,
	captureHierarchyBatchDecisionMetadata,
	captureHierarchyDecisionMetadata,
	bindPrincipal,
	captureResolvedPrincipal,
	compareAuthorityRevisionIdentity,
	compareBatchResource,
	establishInheritedReadPoint,
	evaluateLoadedAccess,
	getVersionedTransactionRuntime,
	type HierarchyAuthorizationDecisionMetadata,
	type LocalIdentityResolution,
	type QualifiedTenantPolicyIdentity,
	hierarchyReadRuntime,
	HierarchyUnavailableError,
	inheritedEvidence,
	proveBootstrapRow,
	requestingPrincipals,
	requireTenantPolicyIdentity,
	runtimeTenantIdentity,
	sameTenantPolicyIdentity,
	inheritanceBindingOf,
	type HierarchyCommandBackend,
	HierarchyCommandOutcome,
	runHierarchyCommand,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority, type SqliteSharingAdapter } from "./adapter.js";
import {
	readSqliteAuthorizationClock,
	exactMilliseconds,
	sealSqliteAuthorization,
} from "./authorization-clock.js";
import {
	isBunSqliteQueryExecutor,
	runSqliteProtectedReadTransaction,
	runSqliteProtectedTransaction,
} from "./bun-query-executor.js";
/** SQLite protected callbacks and adapter-managed field updates use distinct authorization modes. */
import { assertWritableConnection } from "./connection.js";
import { ProtectedWritePostconditionError } from "./errors.js";
import {
	isCheckedLocalSqliteExecutor,
	assertProtectedExecutorDatabase,
} from "./executor-capability.js";
import {
	admitSqliteGroupGraph,
	compareSqliteGroupLineage,
	lockSqliteGraphSubjects,
	observeSqliteGroupGraph,
	qualifySqliteGraphPrincipal,
	type SqliteGraphAdmission,
} from "./group-graph-fence.js";
import { lockSqliteBootstrapRow } from "./hierarchy-bootstrap.js";
import {
	applySqliteHierarchyDelete,
	confirmSqliteHierarchyCorruption,
	type SqliteHierarchyAuthority,
} from "./hierarchy-commands.js";
import {
	captureSqliteProtectedAdmission,
	fenceSqliteProtectedIdentity,
	requireSqliteProtectedWriteProof,
	resolveSqliteProtectedIdentity,
	type SqliteProtectedAdmission,
	type SqliteProtectedWriteProof,
	sqliteProtectedHierarchyRevision,
	sqliteProtectedReadGate,
	sqliteProtectedRoute,
	sqliteProtectedWritePrefix,
} from "./hierarchy-reads.js";
import {
	sqliteControlHierarchyAuthority,
	type SqliteInheritanceControl,
} from "./inherited-sharing.js";
import {
	bindManagedDescriptor,
	type ManagedWriteDescriptor,
	type ManagedUpdateIntent,
	type ManagedUpdateBatchIntent,
	type CapturedManagedUpdate,
} from "./managed-write.js";
import {
	createMutationJournal,
	protectedIntentDigest,
	type MutationReceipt,
	type ReceiptIntent,
} from "./mutation-journal.js";
import { sqliteQualifiedPolicyProvider } from "./policy-catalog.js";
import { getSqlitePolicyAuthority, sameSqlitePolicyFence } from "./policy-store.js";
import { exactResourceRow, exactTableFingerprint } from "./protected-snapshot.js";
import { bindProtectedReceiptRoute } from "./protected-write-receipts.js";
import {
	readAuthorizationAccessInTransaction,
	readLockedProtectedEvidence,
	sameAuthorizationMemberships,
} from "./reads.js";
import { quoteIdentifier } from "./schema.js";
import type {
	ImmediateSqliteTransaction,
	ParameterizedSqliteExecutor,
	SqlRow,
	SqlValue,
} from "./sql.js";
import { resourceRow, resourceVersionFrom } from "./statements.js";

/** Trusted local implementation: read every fact through executor; fence the complete identity/group set. */
export interface TransactionalTenantIdentityResolver {
	resolvePrincipalInTransaction(input: {
		readonly executor: ParameterizedSqliteExecutor;
		readonly tenantId: string;
		readonly subject: ResourceRef;
	}): Promise<{
		readonly principal: TenantPrincipal;
		/** Attests complete eligibility, assignments, groups and policy-visible attributes, including absence. */
		readonly authority: "complete-local-projection";
		/** Exact SQLite INTEGER epoch milliseconds for every identity/group/projection expiry; empty only when none exist. */
		readonly expiryDependencies: readonly number[];
		/** Counters actually read locally, including a subject projection covering absent assignments/groups. */
		readonly revisions: readonly AuthorityRevision[];
	}>;
}
export interface ProtectedUpdateIntent {
	readonly resource: ResourceRef;
	readonly action: string;
	readonly incarnationId: string;
	readonly idempotencyKey: string;
	/** Complete application intent; captured and hashed before SQL. */
	readonly payload: unknown;
	/** The callback must advance to this version without changing incarnation, ancestry, owner or sharing. */
	readonly postVersion: string;
}
export interface ProtectedUpdateGuard {
	/** Cooperative cancellation; SQL containment is also enforced independently. */
	readonly signal: AbortSignal;
	readonly executor: ParameterizedSqliteExecutor;
	readonly resource: TrustedResource;
	readonly resourceVersion: string;
	readonly incarnationId: string;
	/**
	 * Metadata version 1 for a flat tenant. Metadata version 2, the base fields plus pre-effect
	 * hierarchy evidence, for an enrolled target, inheriting or not. A multi-target batch receipt
	 * may store version 3; this value stays the target's own evidence.
	 */
	readonly metadata: AuthorizationDecisionMetadata | HierarchyAuthorizationDecisionMetadata;
	readonly payload: unknown;
}
export class ProtectedWriteDeniedError extends Error {
	readonly code = "PROTECTED_WRITE_DENIED";
	constructor() {
		super("Protected write was not authorized");
		this.name = "ProtectedWriteDeniedError";
	}
}
/**
 * An enrolled managed delete or move that every authorization check allowed but the stored
 * hierarchy refuses: `hierarchy_not_leaf`, `hierarchy_cycle`, `ancestry_cap`,
 * `hierarchy_edge_refused` or `hierarchy_exists`. Nothing was changed.
 */
export class ProtectedWriteRefusedError extends Error {
	readonly code = "PROTECTED_WRITE_REFUSED";
	readonly refusal:
		| "hierarchy_not_leaf"
		| "hierarchy_cycle"
		| "ancestry_cap"
		| "hierarchy_edge_refused"
		| "hierarchy_exists";
	constructor(refusal: ProtectedWriteRefusedError["refusal"]) {
		super(`Protected write was refused by the hierarchy (${refusal})`);
		this.name = "ProtectedWriteRefusedError";
		this.refusal = refusal;
	}
}
/** The in-write journal hit of an enrolled delete/move: carried out of the rolled-back attempt. */
class EnrolledStructureReplay extends Error {
	constructor(readonly receipt: MutationReceipt) {
		super("Stored protected receipt");
		this.name = "EnrolledStructureReplay";
	}
}
export class ProtectedWriteTimeoutError extends Error {
	readonly code = "PROTECTED_WRITE_TIMEOUT";
	constructor() {
		super("Protected-write transaction exceeded its lifetime");
		this.name = "ProtectedWriteTimeoutError";
	}
}
function assertLive(signal: AbortSignal): void {
	if (signal.aborted) throw new ProtectedWriteTimeoutError();
}
async function withDeadline<T>(
	milliseconds: number,
	work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new ProtectedWriteTimeoutError());
		}, milliseconds);
	});
	try {
		return await Promise.race([work(controller.signal), deadline]);
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}
export { ProtectedWritePostconditionError } from "./errors.js";

function present<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("Missing validated batch component");
	return value;
}

function captureJson<T>(value: T): T {
	const copy = JSON.parse(canonicalValueJson(value)) as T;
	const freeze = (v: unknown): void => {
		if (v && typeof v === "object") {
			for (const child of Object.values(v)) freeze(child);
			Object.freeze(v);
		}
	};
	freeze(copy);
	return copy;
}
function unavailable(): never {
	throw new ConsistencyUnavailableError("dependency_unavailable");
}

/** Floor 3 multi-target metadata. A capture or size failure is dependency unavailability. */
function captureEnrolledBatchMetadata(
	receipts: readonly MutationReceipt[],
	updates: readonly {
		readonly intent: { readonly resource: { readonly type: string; readonly id: string } };
	}[],
	revisions: ReadonlyMap<string, AuthorityRevision>,
	result: unknown,
): ReturnType<typeof captureHierarchyBatchDecisionMetadata> {
	const first = present(receipts[0]).metadata;
	if (!("hierarchy" in first)) unavailable();
	const {
		hierarchy: _hierarchy,
		schemaVersion: _schemaVersion,
		revisions: _revisions,
		...base
	} = first;
	try {
		const metadata = captureHierarchyBatchDecisionMetadata({
			...base,
			schemaVersion: 3,
			revisions: [...revisions.values()].sort(compareAuthorityRevisionIdentity),
			targets: updates.map((update, index) => {
				const item = present(receipts[index]).metadata;
				if (!("hierarchy" in item)) unavailable();
				return { resource: update.intent.resource, hierarchy: item.hierarchy };
			}),
		});
		assertHierarchyBatchReceiptResult(result, metadata);
		return metadata;
	} catch (error) {
		if (error instanceof TypeError) unavailable();
		throw error;
	}
}

/** The callback's handle expires at callback completion, BEFORE authority sealing starts. */
async function invokeCallback(
	operation: (guard: ProtectedUpdateGuard) => Promise<unknown>,
	guard: Omit<ProtectedUpdateGuard, "executor" | "signal">,
	tx: ParameterizedSqliteExecutor,
	signal: AbortSignal,
): Promise<unknown> {
	let active = true;
	let failure: { error: unknown } | undefined;
	const pending = new Set<Promise<unknown>>();
	const reject = (error: Error): Promise<never> => {
		failure ??= { error };
		const result = Promise.reject(error);
		void result.catch(() => {});
		return result;
	};
	const executor: ParameterizedSqliteExecutor = Object.freeze({
		query<T extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
			if (!active || signal.aborted)
				return reject(new Error("Protected-write callback executor is detached"));
			const promise = tx.query<T>(sql, values);
			pending.add(promise);
			void promise.then(
				() => pending.delete(promise),
				(error: unknown) => {
					pending.delete(promise);
					failure ??= { error };
				},
			);
			return promise;
		},
		transaction() {
			return reject(new Error("Nested protected-write transactions are unsupported"));
		},
	});
	try {
		const result = await operation(Object.freeze({ ...guard, executor, signal }));
		active = false;
		if (pending.size > 0) {
			await Promise.allSettled(pending);
			throw new Error("Protected-write callback returned with outstanding queries");
		}
		if (failure) throw failure.error;
		if (result === undefined) throw new TypeError("Protected-write callback must return JSON");
		return captureJson(result);
	} finally {
		active = false;
		await Promise.allSettled(pending);
	}
}

/** Shared state of one `withManagedUpdates()` transaction while each update runs in it. */
type RoutedProtectedKind = "flat" | "enrolledNonInheriting" | "enrolledInheriting";

export type ProtectedWriteResult = {
	readonly status: "committed" | "replayed";
	readonly attemptHandle?: DelegatedAttemptHandle;
	readonly receipt: MutationReceipt;
};
type WriteAttempt = Awaited<ReturnType<typeof prepareWriteAttempt>>;
/** Named by type only: the helper is looked up at run time because older Sharing peers lack it. */
type AgentRunRuntime = ReturnType<typeof delegationRuntime.createAgentRunAttemptRuntime>;
type AgentRunInvocation = ReturnType<AgentRunRuntime["forInvocation"]>;
type WriteTransaction = Extract<
	Awaited<ReturnType<typeof beginWriteTransaction<ParameterizedSqliteExecutor, MutationReceipt>>>,
	{ status: "new" }
>;
type StagedUpdate = StagedWrite<MutationReceipt>;
type BatchContext = {
	delegatedFences?: {
		managedRows: ReadonlyMap<
			string,
			Awaited<ReturnType<ReturnType<typeof bindManagedDescriptor>["load"]>>
		>;
		principals: Map<string, ResourceRef>;
		enrolled: Map<string, { local: LocalIdentityResolution; principal: TenantPrincipal }>;
		flat: Map<
			string,
			{
				identity: Awaited<
					ReturnType<TransactionalTenantIdentityResolver["resolvePrincipalInTransaction"]>
				>;
				principal: TenantPrincipal;
				facts: NonNullable<ReturnType<typeof authorizationFactsForMutation>>;
			}
		>;
	};
	policyFenced?: boolean;
	qualifiedPolicy?: QualifiedTenantPolicyIdentity;
	delegation?: WriteTransaction;
	tx: ParameterizedSqliteExecutor;
	signal: AbortSignal;
	clock: Awaited<ReturnType<typeof readSqliteAuthorizationClock>>;
	seals: (() => Promise<string>)[];
	expiries: number[];
	/** Captured on the first enrolled item and rechecked once after the last postcondition. */
	bundle?: {
		readonly local: LocalIdentityResolution;
		readonly principal: TenantPrincipal;
		readonly policyIdentity: QualifiedTenantPolicyIdentity;
		readonly readPolicyIdentity: () => Promise<QualifiedTenantPolicyIdentity>;
	};
	/**
	 * An enrolled batch already took the write prefix, the clock, the one journal read,
	 * and the canonical bootstrap-plus-target reads. Each item reuses that proof.
	 */
	enrolled?: {
		readonly proof: SqliteProtectedWriteProof;
		readonly bootstrapRow: NonNullable<Awaited<ReturnType<typeof lockSqliteBootstrapRow>>>;
		readonly lockedTargets: ReadonlyMap<string, SqlRow>;
	};
	/** Graph-only batch: admission already ran before the journal and target reads. */
	graph?: SqliteGraphAdmission;
};

/**
 * What one protected run does. Mirrored in `@rolebook/sharing-postgres`'s protected-authority.ts:
 * keep the two in step.
 */
type ProtectedRunMode =
	| {
			readonly kind: "callback";
			readonly operation: ((guard: ProtectedUpdateGuard) => Promise<unknown>) | undefined;
	  }
	| {
			readonly kind: "managedUpdate";
			readonly captured: CapturedManagedUpdate;
			/** Present when the update is one item of a `withManagedUpdates()` batch. */
			readonly batch?: BatchContext;
	  }
	| { readonly kind: "managedDelete"; readonly captured: CapturedManagedDelete }
	| {
			readonly kind: "managedMove";
			readonly captured: CapturedManagedMove;
			/**
			 * With both a flat descriptor and `hierarchy`: the same intent captured under the enrolled
			 * mapping, used when the tenant's route is enrolled. Each route keeps its own digest.
			 */
			readonly enrolled?: CapturedManagedMove;
	  };

type ProtectedRunKind = ProtectedRunMode["kind"];

/** The receipt operation each run kind journals under. Changing one breaks receipt replay. */
const RECEIPT_OPERATIONS: Readonly<Record<ProtectedRunKind, string>> = Object.freeze({
	callback: "protected.update.v1",
	managedUpdate: "managed.update.v1",
	managedDelete: "managed.delete.v1",
	managedMove: "managed.move.v1",
});

/** The outbox event kind a committed single-resource run records. */
function committedEventKind(kind: ProtectedRunKind): string {
	return kind === "managedMove"
		? "protected.move.committed"
		: kind === "managedDelete"
			? "protected.delete.committed"
			: "protected.update.committed";
}

export interface CreateSqliteProtectedWriteAdapterOptions {
	readonly adapter: SqliteSharingAdapter;
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly identity: TransactionalTenantIdentityResolver;
	readonly environmentId: string;
	readonly authorityEpoch: string;
	readonly journalPrefix: string;
	readonly delegatedWriteAuthority?: DelegatedWriteAuthority<ImmediateSqliteTransaction>;
	readonly delegatedAttempts?: {
		readonly application: string;
		readonly authoritySet: string;
		readonly source: RestoreEpochAuthority;
		readonly key: string | Uint8Array | readonly (string | Uint8Array)[];
		readonly now: () => number;
	};
	readonly maxLifetimeMs?: number;
	readonly managed?: ManagedWriteDescriptor;
	readonly managedMove?: SqliteManagedMoveDescriptor;
	/**
	 * Managed delete and managed move on hierarchy-enrolled tenants. Without it they stay refused
	 * there (`HIERARCHY_UNAVAILABLE`, reason `enrolled`). Requires `managed`.
	 */
	readonly hierarchy?: {
		/**
		 * The deployment's hierarchy control facade (`createSqliteHierarchyControl`), built from the
		 * same Sharing instance, epoch and configuration generation as this adapter's inherited
		 * reads. Its command engine maintains links and heights and decides the parent checks.
		 */
		readonly control: SqliteInheritanceControl;
		/**
		 * The application's own parent-id column, if it keeps one: an enrolled managed move rewrites
		 * it to the destination together with the version. It must be projected by `managed`.
		 */
		readonly parentIdColumn?: string;
	};
}

export function createSqliteProtectedWriteAdapter(
	options: CreateSqliteProtectedWriteAdapterOptions,
) {
	const adapter = options.adapter;
	const originalContext = getSqliteAdapterAuthority(adapter);
	if (!originalContext) unavailable();
	const context = originalContext;
	const runtimeBridge = getVersionedTransactionRuntime(options.sharing);
	// sharing.inheritance/1: when the definition opts any type in, or this storage is claimed as
	// inheriting, the writer serves only the evaluating definition's own adapter for its type (as
	// named queries require), so a second adapter object never reaches a target or a receipt. A
	// definition that does not opt in keeps the earlier construction rules.
	const definitionResources = runtimeBridge.definitionResources as Readonly<
		Record<string, { readonly adapter?: unknown } | undefined>
	>;
	if (
		(inheritanceBindingOf(runtimeBridge.definitionResources).types.length > 0 ||
			storageInheriting(context.options)) &&
		(!Object.hasOwn(definitionResources, context.descriptor.resourceType) ||
			definitionResources[context.descriptor.resourceType]?.adapter !== adapter)
	)
		unavailable();
	const policy = getSqlitePolicyAuthority(runtimeBridge.policyStore) ?? unavailable();
	if (!context.options.fencePolicy) unavailable();
	const resolve = options.identity.resolvePrincipalInTransaction.bind(options.identity);
	const eligibilityFence = context.options.lockEligibleSubjects;
	const factFence = context.options.revalidateAuthorizationFacts ?? unavailable();
	const environmentId = options.environmentId;
	const authorityEpoch = options.authorityEpoch;
	const attemptsConfig = options.delegatedAttempts
		? Object.freeze({ ...options.delegatedAttempts })
		: undefined;
	const bindAttempts = attemptsConfig && createAttemptAuthorityBinder(attemptsConfig.key);
	const delegationStore = adapter.delegation;
	const writeAuthority =
		options.delegatedWriteAuthority && Object.freeze({ ...options.delegatedWriteAuthority });
	if (attemptsConfig && !delegationStore)
		throw new TypeError("Delegated attempts require a configured delegation store");
	const maxLifetimeMs = options.maxLifetimeMs ?? 5_000;
	// Provenance, never shape: a checked local executor, or a worker executor this package made.
	const worker = isBunSqliteQueryExecutor(context.sql);
	if (
		!(isCheckedLocalSqliteExecutor(context.sql) || worker) ||
		policy.executor !== context.sql ||
		adapter.policyFence !== "enforced" ||
		!sameSqlitePolicyFence(context.options.fencePolicy, policy.active) ||
		typeof eligibilityFence !== "function"
	)
		unavailable();
	if (
		!validOpaqueId(environmentId) ||
		!validOpaqueId(authorityEpoch) ||
		!Number.isSafeInteger(maxLifetimeMs) ||
		maxLifetimeMs < 1 ||
		maxLifetimeMs > 60_000
	)
		throw new TypeError("Invalid protected authority options");
	/**
	 * One protected `BEGIN IMMEDIATE` transaction with the run's lifetime. A synchronous executor
	 * keeps the deadline race around the callback: no statement can run while its timer fires. On
	 * the worker executor a statement or COMMIT can be in flight when the timer fires, so the
	 * executor enforces the lifetime itself up to the moment COMMIT is sent (see
	 * `runSqliteProtectedTransaction`).
	 */
	const openProtectedTransaction = <T>(
		work: (tx: ParameterizedSqliteExecutor, signal: AbortSignal) => Promise<T>,
	): Promise<T> =>
		worker
			? runSqliteProtectedTransaction(
					context.sql,
					{
						milliseconds: maxLifetimeMs,
						timeout: () => new ProtectedWriteTimeoutError(),
						refused: () => new ConsistencyUnavailableError("dependency_unavailable"),
					},
					work,
				)
			: context.sql.transaction({ behavior: "immediate" }, (tx) =>
					withDeadline(maxLifetimeMs, (signal) => work(tx, signal)),
				);
	const journalPrefix = options.journalPrefix;
	const journal = createMutationJournal(journalPrefix);
	/** C2: the protected-admission port, captured ONCE (see the PostgreSQL twin). */
	let admissionPort: SqliteProtectedAdmission | undefined;
	const protectedAdmission = (): SqliteProtectedAdmission | undefined => {
		admissionPort ??= captureSqliteProtectedAdmission(
			context,
			runtimeBridge.policyStore,
			inheritanceBindingOf(runtimeBridge.definitionResources),
		);
		return admissionPort;
	};
	/** The R step's canonical `JSON([type,id])` key. */
	const refKey = (ref: { readonly type: string; readonly id: string }) =>
		JSON.stringify([ref.type, ref.id]);
	const managed = options.managed ? bindManagedDescriptor(context, options.managed) : undefined;
	if (options.managedMove && !managed)
		throw new TypeError("Managed move requires a managed descriptor");
	const moving =
		options.managedMove && managed
			? bindSqliteManagedMove(
					context,
					options.managedMove,
					managed.descriptor,
					managed.mappingDigest,
				)
			: undefined;
	const hierarchyOption =
		options.hierarchy === undefined
			? undefined
			: Object.freeze({
					control: options.hierarchy?.control,
					parentIdColumn: options.hierarchy?.parentIdColumn,
				});
	if (
		hierarchyOption?.parentIdColumn !== undefined &&
		typeof hierarchyOption.parentIdColumn !== "string"
	)
		throw new TypeError("Invalid protected hierarchy parent column");
	const hierarchyAuthority: SqliteHierarchyAuthority | undefined =
		hierarchyOption === undefined
			? undefined
			: sqliteControlHierarchyAuthority(hierarchyOption.control);
	if (
		hierarchyOption !== undefined &&
		(!hierarchyAuthority ||
			!managed ||
			hierarchyAuthority.runtime !== runtimeBridge ||
			hierarchyAuthority.executor !== context.sql ||
			hierarchyAuthority.authorityEpoch !== authorityEpoch ||
			!hierarchyAuthority.configuration.types.includes(context.descriptor.resourceType) ||
			hierarchyAuthority.contextOf(context.descriptor.resourceType).options !== context.options)
	)
		throw new TypeError("Protected hierarchy option must be this deployment's hierarchy control");
	const enrolledParentColumn = hierarchyOption?.parentIdColumn;
	if (enrolledParentColumn !== undefined && managed)
		assertEnrolledParentColumn(context, managed.descriptor, enrolledParentColumn);
	/** The enrolled-only move capture binds the managed mapping, never a flat parent descriptor. */
	const enrolledMoveDigest =
		managed && hierarchyAuthority
			? protectedIntentDigest({
					mode: "managed.move.enrolled.v1",
					childDigest: managed.mappingDigest,
					parentIdColumn: enrolledParentColumn ?? null,
				})
			: undefined;
	/** `runKey` is the one key an agent-run invocation may carry; no `forScope()` path supplies it. */
	const captureIntent = (
		scope: TenantContext,
		value: ProtectedUpdateIntent,
		kind: ProtectedRunKind = "callback",
		runKey?: string,
	): { intent: ProtectedUpdateIntent; receiptIntent: ReceiptIntent } => {
		const intent = captureJson(value);
		if (
			!validOpaqueId(scope.tenantId) ||
			!validOpaqueId(intent.resource?.id) ||
			intent.resource.type !== context.descriptor.resourceType ||
			!validOpaqueId(intent.action) ||
			!validOpaqueId(intent.incarnationId) ||
			!validOpaqueId(intent.postVersion) ||
			(runKey === undefined
				? !validOpaqueId(intent.idempotencyKey)
				: intent.idempotencyKey !== runKey)
		)
			throw new TypeError("Invalid protected update intent");
		const receiptIntent = Object.freeze({
			environmentId,
			scopeId: scope.tenantId,
			actorType: scope.actor.type,
			actorId: scope.actor.id,
			idempotencyKey: intent.idempotencyKey,
			operation: RECEIPT_OPERATIONS[kind],
			payloadDigest: protectedIntentDigest(intent),
		});
		return { intent, receiptIntent };
	};
	const checkedRead = <T>(work: (tx: ParameterizedSqliteExecutor) => Promise<T>) =>
		worker
			? runSqliteProtectedReadTransaction(
					context.sql,
					() => new ConsistencyUnavailableError("dependency_unavailable"),
					work,
				)
			: withDeferredRetry(
					context.sql,
					async (tx) => {
						await assertProtectedConnection(tx, context.sql);
						return work(tx);
					},
					{ attempts: 1 },
				);
	const classifyEnrolledAdmission = async (
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
	): Promise<Exclude<RoutedProtectedKind, "flat">> => {
		const port = protectedAdmission();
		if (!port) throw new HierarchyUnavailableError("enrolled");
		if (port.configuration.authorityEpoch !== authorityEpoch)
			throw new HierarchyUnavailableError("epoch_mismatch");
		await sqliteProtectedReadGate(port, context, tx, tenantId);
		const admission = await sqliteInheritedReadSession(tx, port.tables).readAdmission(tenantId);
		if (admission === undefined || admission === "malformed")
			throw new HierarchyUnavailableError("corrupt");
		const resourceType = context.descriptor.resourceType;
		if (!admission.enrolledTypes.includes(resourceType))
			throw new HierarchyUnavailableError("not_enrolled");
		return admission.inheritingTypes.includes(resourceType)
			? "enrolledInheriting"
			: "enrolledNonInheriting";
	};
	const routedOutcomeLookup = async (
		lookupScope: {
			readonly tenantId: string;
			readonly actor: { readonly type: string; readonly id: string };
		},
		idempotencyKey: string,
	): Promise<MutationReceipt | undefined> => {
		for (let attempt = 0; ; attempt += 1) {
			let route: "flat" | "enrolled" | undefined;
			try {
				return await checkedRead(async (tx) => {
					await observeSqliteGroupGraph(context, tx, lookupScope.tenantId);
					route = await sqliteProtectedRoute(context, tx, lookupScope.tenantId);
					if (route === "enrolled") await classifyEnrolledAdmission(tx, lookupScope.tenantId);
					return journal.lookupOutcome(tx, {
						environmentId,
						scopeId: lookupScope.tenantId,
						actorType: lookupScope.actor.type,
						actorId: lookupScope.actor.id,
						idempotencyKey,
					});
				});
			} catch (error) {
				if (attempt === 0 && route === "flat" && commitOutcomeUnknown(error)) continue;
				throw route === "enrolled" && isRetryableBusyError(error)
					? new HierarchyUnavailableError("serialization_conflict", { cause: error })
					: error;
			}
		}
	};
	const receiptRouteToken = bindProtectedReceiptRoute({
		resourceType: context.descriptor.resourceType,
		tablePrefix: journalPrefix,
		environmentId,
		routedOutcomeLookup,
	});
	const loadDispatchPolicy = async (tx: ImmediateSqliteTransaction, tenantId: string) => {
		const clock = await readSqliteAuthorizationClock(tx);
		const stored = await policy.readInTransaction(tx, tenantId);
		const built = runtimeBridge.buildFromStoredState({
			...stored,
			tenantId,
			evaluatedAt: clock.evaluatedAt,
		});
		const access = built.runtime.access;
		const configuration = access.resources[context.descriptor.resourceType];
		if (
			!configuration ||
			configuration.adapter !== adapter ||
			(await context.options.fencePolicy?.({
				executor: tx,
				tenantId,
				expectedPolicy: built.expectedPolicy,
			})) !== true
		)
			unavailable();
		return { clock, access, configuration };
	};
	const scopes = {
		scoped(value: TenantContext) {
			const scope = captureJson(value);
			if (
				!validOpaqueId(scope.tenantId) ||
				!validOpaqueId(scope.actor?.type) ||
				!validOpaqueId(scope.actor.id)
			)
				throw new TypeError("Invalid protected scope");
			/** Current enrolled admission for this scope. An inheriting type is classified, not refused. */
			const currentEnrolledGate = (tx: ParameterizedSqliteExecutor) =>
				classifyEnrolledAdmission(tx, scope.tenantId);
			const bindGraphPrincipal = async (
				tx: ParameterizedSqliteExecutor,
				gate: Extract<SqliteGraphAdmission, { kind: "nested" }>,
				principal: TenantPrincipal,
			): Promise<TenantPrincipal> => {
				await lockSqliteGraphSubjects(context, tx, gate, {
					tenantId: scope.tenantId,
					actor: principal.subject,
					subjects: [],
				});
				const qualified = await qualifySqliteGraphPrincipal(context, tx, scope.tenantId, principal);
				const compared = await compareSqliteGroupLineage(context, tx, gate, {
					tenantId: scope.tenantId,
					actor: principal.subject,
					subjects: [],
					facts: qualified.authorizationFacts ?? [],
					directoryLock: "none",
				});
				if (compared === "conflict") throw new HierarchyUnavailableError("identity_unavailable");
				const captured = captureResolvedPrincipal(
					{ ...scope, actor: principal.subject },
					principal.subject,
					qualified,
				);
				if (!captured) throw new ProtectedWriteDeniedError();
				return captured;
			};
			const enrolledPrincipal = async (
				tx: ParameterizedSqliteExecutor,
				port: SqliteProtectedAdmission,
				graph: SqliteGraphAdmission,
				party: ResourceRef,
				instant: string,
			) => {
				const tenantId = scope.tenantId;
				const resolveActor = () =>
					resolveSqliteProtectedIdentity(port, tx, tenantId, party, instant);
				const unfenced = await resolveActor();
				if (!unfenced) return undefined;
				await fenceSqliteProtectedIdentity(port, tx, tenantId, unfenced);
				const local = await resolveActor();
				if (canonicalValueJson(local ?? null) !== canonicalValueJson(unfenced))
					throw new HierarchyUnavailableError("identity_unavailable");
				if (!local) return undefined;
				const protocolPrincipal = captureResolvedPrincipal(
					{ ...scope, actor: party },
					party,
					local.principal,
				);
				if (!protocolPrincipal) return undefined;
				const principal =
					graph.kind === "nested"
						? await bindGraphPrincipal(tx, graph, protocolPrincipal)
						: protocolPrincipal;
				return { local, principal };
			};
			const proveGraphFacts = async (
				tx: ParameterizedSqliteExecutor,
				gate: SqliteGraphAdmission | undefined,
				principal: TenantPrincipal,
			) => {
				if (gate?.kind !== "nested") return;
				const compared = await compareSqliteGroupLineage(context, tx, gate, {
					tenantId: scope.tenantId,
					actor: principal.subject,
					subjects: [],
					facts: principal.authorizationFacts ?? [],
					directoryLock: "none",
				});
				if (compared === "conflict") throw new HierarchyUnavailableError("identity_unavailable");
			};
			/**
			 * One checked read: probe, then for an enrolled tenant the current gate, then the journal
			 * lookup. `flatLookup: false` keeps the established flat callback and single-update path
			 * (no pre-transaction lookup). `held` is the undecided enrolled delete/move effect.
			 */
			const routedLookup = async (
				receiptIntent: ReceiptIntent,
				options: {
					readonly held: boolean;
					/** A delete/move on a graph-only flat tenant: refused before the journal. */
					readonly graphHeld?: boolean;
					readonly flatLookup: boolean;
					/** A batch write admits an active graph itself; this read must not replay it. */
					readonly deferActiveGraph?: boolean;
					/** The receipt key an enrolled route looks up when it differs from the flat one. */
					readonly enrolledReceiptIntent?: ReceiptIntent;
				},
			): Promise<{
				readonly route: RoutedProtectedKind;
				readonly receipt: MutationReceipt | undefined;
			}> => {
				for (let attempt = 0; ; attempt += 1) {
					let probed: "flat" | "enrolled" | undefined;
					let route: RoutedProtectedKind | undefined;
					try {
						const receipt = await checkedRead(async (tx) => {
							const graph = await observeSqliteGroupGraph(context, tx, scope.tenantId);
							probed = await sqliteProtectedRoute(context, tx, scope.tenantId);
							if (probed === "flat") {
								route = "flat";
								if ((options.graphHeld ?? options.held) && graph.kind === "nested" && graph.row)
									throw new HierarchyUnavailableError("lineage_invalid");
								// An active graph row is not a flat batch replay. The write admits Gg
								// before its journal. Receipt reads and a graph-absent flat route
								// keep the lookup in this snapshot, after the observation above.
								if (options.deferActiveGraph && graph.kind === "nested" && graph.row)
									return undefined;
								return options.flatLookup ? journal.lookup(tx, receiptIntent) : undefined;
							}
							route = await currentEnrolledGate(tx);
							if (options.held) throw new HierarchyUnavailableError("enrolled");
							return journal.lookup(tx, options.enrolledReceiptIntent ?? receiptIntent);
						});
						return Object.freeze({ route: route ?? "flat", receipt });
					} catch (error) {
						if (attempt === 0 && probed === "flat" && commitOutcomeUnknown(error)) continue;
						throw probed === "enrolled" && isRetryableBusyError(error)
							? new HierarchyUnavailableError("serialization_conflict", { cause: error })
							: error;
					}
				}
			};
			/** The adapter receipt facades: the routed current gate, then the stored receipt verbatim. */
			const lookupOnly = async (
				receiptIntent: ReceiptIntent,
				enrolledReceiptIntent?: ReceiptIntent,
			) =>
				(
					await routedLookup(receiptIntent, {
						held: false,
						flatLookup: true,
						...(enrolledReceiptIntent ? { enrolledReceiptIntent } : {}),
					})
				).receipt;
			const sharingFingerprint = async (
				executor: ParameterizedSqliteExecutor,
				resourceId: string,
			): Promise<string> =>
				canonicalValueJson(
					await Promise.all(
						[context.memberTable, context.ownerTable].map((table) =>
							exactTableFingerprint(executor, table, scope.tenantId, resourceId),
						),
					),
				);
			/**
			 * A single-resource run outside a batch owns its transaction: deletions and moves open it
			 * through `withImmediateRetry` (one attempt, rollback-only state), updates directly.
			 */
			const inProtectedTransaction = async <T>(
				kind: ProtectedRunKind,
				work: (tx: ParameterizedSqliteExecutor, signal: AbortSignal) => Promise<T>,
				enrolledStructure = false,
				registered = false,
			): Promise<T> => {
				if (registered || kind === "managedDelete" || kind === "managedMove") {
					// An enrolled delete/move retries whole busy attempts (fresh capture each) under the
					// hierarchy control's policy; a flat one keeps its single attempt.
					const retry =
						enrolledStructure && hierarchyAuthority
							? (hierarchyAuthority.immediateRetry ?? {})
							: { attempts: 1 };
					if (worker)
						return retryBusy(
							() =>
								openProtectedTransaction((tx, signal) =>
									runImmediateAttempt(tx, (scoped) => work(scoped, signal)),
								),
							retry,
						);
					return withImmediateRetry(
						context.sql,
						(tx) => withDeadline(maxLifetimeMs, (signal) => work(tx, signal)),
						retry,
					);
				}
				return openProtectedTransaction(work);
			};
			const beginWrite = async (
				tx: ParameterizedSqliteExecutor,
				attempt: Awaited<ReturnType<typeof prepareWriteAttempt>>,
				receiptIntent: ReceiptIntent,
			) => {
				if (!delegationStore || !writeAuthority)
					throw new DelegatedWriteError("UNAVAILABLE", attempt.token);
				const registered = tx as ImmediateSqliteTransaction;
				const session = await delegationStore.outcomeSession(registered);
				return beginWriteTransaction<typeof registered, MutationReceipt>(
					registered,
					writeAuthority,
					scope,
					attempt,
					{ ...session, readProtectedSlot: () => journal.readProtectedSlot(tx, receiptIntent) },
					() => delegationStore.grantSession(registered),
				);
			};

			function run(
				value: ProtectedUpdateIntent,
				mode: Extract<ProtectedRunMode, { kind: "managedUpdate" }> & { batch: BatchContext },
			): Promise<ProtectedWriteResult | StagedUpdate>;
			function run(
				value: ProtectedUpdateIntent,
				mode: ProtectedRunMode,
				delegated?: DelegatedWriteOptions,
				invocation?: AgentRunInvocation,
				report?: (error: unknown) => void,
			): Promise<ProtectedWriteResult>;
			async function run(
				value: ProtectedUpdateIntent,
				mode: ProtectedRunMode,
				delegated?: DelegatedWriteOptions,
				invocation?: AgentRunInvocation,
				report?: (error: unknown) => void,
			): Promise<ProtectedWriteResult | StagedUpdate> {
				const operation = mode.kind === "callback" ? mode.operation : undefined;
				const managedInput = mode.kind === "managedUpdate" ? mode.captured : undefined;
				const batch = mode.kind === "managedUpdate" ? mode.batch : undefined;
				const deletion = mode.kind === "managedDelete" ? mode.captured : undefined;
				let movement = mode.kind === "managedMove" ? mode.captured : undefined;
				let { intent, receiptIntent } = captureIntent(
					scope,
					value,
					mode.kind,
					invocation?.idempotencyKey,
				);
				/** The enrolled capture of a move when it differs from the flat one; used on that route. */
				const enrolledCapture =
					mode.kind === "managedMove" && mode.enrolled
						? {
								movement: mode.enrolled,
								...captureIntent(scope, mode.enrolled.intent, mode.kind),
							}
						: undefined;
				// The invocation is a separate argument: caller-supplied options never select this path.
				const attempt = invocation
					? await invocation.prepare(authorityEpoch, intent)
					: delegated === undefined
						? undefined
						: await prepareWriteAttempt(
								attempts,
								scope,
								authorityEpoch,
								mode.kind === "callback"
									? "protected.update"
									: mode.kind === "managedUpdate"
										? "managed.update"
										: mode.kind === "managedMove"
											? "managed.move"
											: "managed.delete",
								intent.idempotencyKey,
								enrolledCapture ? { flat: intent, enrolled: enrolledCapture.intent } : intent,
								delegated,
							);
				const subject =
					attempt?.dispatch.representedSubject ?? batch?.delegation?.selection.representedSubject;
				const subjectScope = subject ? { ...scope, actor: subject } : scope;
				let delegation: WriteTransaction | undefined = batch?.delegation;
				const lookup = async (tx: ParameterizedSqliteExecutor) => {
					if (!attempt) return journal.lookup(tx, receiptIntent);
					const admitted = await beginWrite(tx, attempt, receiptIntent);
					if (admitted.status === "replayed") return admitted.receipt;
					delegation = admitted;
					receiptIntent = { ...receiptIntent, payloadDigest: attempt.handle.intentDigest.slice(7) };
					return undefined;
				};
				let enrolledCaptureUsed = false;
				const useEnrolledCapture = () => {
					if (!enrolledCapture || enrolledCaptureUsed) return;
					enrolledCaptureUsed = true;
					movement = enrolledCapture.movement;
					intent = enrolledCapture.intent;
					receiptIntent = enrolledCapture.receiptIntent;
				};
				/**
				 * Callback, one managed update, and each enrolled-batch item run the enrolled effect.
				 * Enrolled delete and move run through the hierarchy command engine when this adapter
				 * was given the deployment's hierarchy control; otherwise they stay refused after the
				 * gate.
				 */
				const flatEffectReady = mode.kind === "callback" || mode.kind === "managedUpdate";
				const effectReady = flatEffectReady || hierarchyAuthority !== undefined;
				// Preliminary checked read: callback and single update keep flatLookup false (no
				// pre-transaction lookup on a flat tenant). Enrolled delete/move refuse after the gate
				// and before any lookup. A batch runs its own read before its write transaction.
				let enrolledRoute = false;
				/** The preliminary read proved an enrolled route (the write took the enrolled capture). */
				let preliminaryEnrolled = false;
				if (attempt && (deletion || movement)) {
					try {
						enrolledRoute =
							(await checkedRead((tx) => sqliteProtectedRoute(context, tx, scope.tenantId))) ===
							"enrolled";
						preliminaryEnrolled = enrolledRoute;
					} catch {
						throw new DelegatedWriteError("UNAVAILABLE", attempt.token);
					}
				} else if (!batch && !attempt) {
					const preliminary = await routedLookup(receiptIntent, {
						held: !effectReady,
						graphHeld: !flatEffectReady,
						flatLookup: !flatEffectReady,
						...(enrolledCapture ? { enrolledReceiptIntent: enrolledCapture.receiptIntent } : {}),
					});
					if (preliminary.receipt)
						return Object.freeze({ status: "replayed" as const, receipt: preliminary.receipt });
					enrolledRoute = preliminary.route !== "flat";
					preliminaryEnrolled = enrolledRoute;
					if (enrolledRoute) useEnrolledCapture();
				}
				/**
				 * An enrolled managed delete or move (see the PostgreSQL twin): the hierarchy command
				 * engine on THIS `BEGIN IMMEDIATE` transaction, the journal lookup after its gate and
				 * before R, the protected target decision and managed effect after every hierarchy
				 * decision, and ONE final seal over every expiry both relied on. The command's one instant
				 * is this write's authority clock.
				 */
				const executeEnrolledStructure = async (
					tx: ParameterizedSqliteExecutor,
					signal: AbortSignal,
					port: SqliteProtectedAdmission,
				) => {
					const command = present(hierarchyAuthority);
					const managing = managed;
					if (!managing) throw new TypeError("Managed writes are not configured");
					if (
						port.configuration.configurationGeneration !== command.configurationGeneration ||
						port.configuration.bootstrap !== command.bootstrap
					)
						throw new HierarchyUnavailableError("policy_incompatible");
					const immediate = tx as ImmediateSqliteTransaction;
					await currentEnrolledGate(tx);
					await command.assertBindings(immediate);
					const tenantId = scope.tenantId;
					const actor = scope.actor;
					const target = Object.freeze({ type: intent.resource.type, id: intent.resource.id });
					const parentRef = (expected: { readonly type?: string; readonly id: string }) => {
						const type = expected.type ?? command.configuration.graph.parentOf(target.type);
						if (type === undefined || !command.configuration.types.includes(type))
							throw new ProtectedWriteRefusedError("hierarchy_edge_refused");
						if (!validOpaqueId(expected.id)) throw new ProtectedWriteDeniedError();
						return Object.freeze({ type, id: expected.id });
					};
					const destination = movement ? parentRef(movement.destinationParent) : undefined;
					const source = movement ? parentRef(movement.sourceParent) : undefined;
					/**
					 * Whether a placed parent is at the expected resource version and Sharing incarnation,
					 * compared in SQL on the stored bytes: a driver that decodes text (an embedded NUL on
					 * libSQL) never makes a different stored value look equal.
					 */
					const parentMatches = async (
						ref: { readonly type: string; readonly id: string },
						expected: { readonly version: string; readonly incarnationId: string },
					) => {
						const parentContext = command.contextOf(ref.type);
						// The row as every read selects it, refused when its decoded text is not the
						// stored bytes; its version decoded as every read decodes it (INTEGER included).
						const row = await exactResourceRow(parentContext, tx, tenantId, ref.id);
						if (row === undefined) throw new ProtectedWriteDeniedError();
						if (row === "inexact" || resourceVersionFrom(parentContext, row) !== expected.version)
							return false;
						const owner = (
							await tx.query(
								`SELECT 1 AS present FROM ${parentContext.ownerTable} WHERE tenant_id=? AND resource_id=? AND typeof(incarnation_id)='text' AND incarnation_id COLLATE BINARY=?`,
								[tenantId, ref.id, expected.incarnationId],
							)
						).rows;
						return owner.length === 1;
					};
					/** An exact ISO instant as the seal's milliseconds (its millisecond prefix: earlier). */
					const millis = (at: string) => {
						const ms = Date.parse(at.length === 27 ? `${at.slice(0, 23)}Z` : at);
						if (!Number.isSafeInteger(ms)) unavailable();
						return ms;
					};
					let commandExpiries: readonly string[] | undefined;
					const backend: HierarchyCommandBackend = {
						...command.backendFor(immediate),
						async seal(expiries) {
							commandExpiries = Object.freeze([...expiries]);
						},
					};
					/** Set by `decide` once every protected check passed; `effects` runs it. */
					let applyEffect: (() => Promise<void>) | undefined;
					let decided:
						| {
								readonly clock: Awaited<ReturnType<typeof readSqliteAuthorizationClock>>;
								readonly stored: Awaited<ReturnType<typeof policy.readInTransaction>>;
								readonly built: ReturnType<typeof runtimeBridge.buildFromStoredState>;
								readonly principal: TenantPrincipal;
								readonly readInput: Parameters<typeof readLockedProtectedEvidence>[2];
								readonly before: SharingAccessSnapshot;
								readonly beforeEvidence: NonNullable<ReturnType<typeof inheritedEvidence>>;
								readonly metadata: HierarchyAuthorizationDecisionMetadata;
								readonly result: unknown;
								readonly initialSharing: string;
								readonly moved?: true;
						  }
						| undefined;
					const readTarget = async (
						row: SqlRow,
						input: Parameters<typeof readLockedProtectedEvidence>[2],
						clock: Awaited<ReturnType<typeof readSqliteAuthorizationClock>>,
						principal: TenantPrincipal,
					) => {
						const loaded = await readLockedProtectedEvidence(
							context,
							tx,
							input,
							clock.milliseconds,
							row,
							row,
						);
						if (!loaded) throw new ProtectedWriteDeniedError();
						const evidence = inheritedEvidence(loaded.storage);
						if (!evidence || evidence.readPoint.evaluatedAt !== clock.evaluatedAt)
							throw new HierarchyUnavailableError("corrupt");
						if (canonicalValueJson(evidence.principal) !== canonicalValueJson(principal))
							throw new HierarchyUnavailableError("identity_unavailable");
						return { loaded, evidence };
					};
					await runHierarchyCommand(backend, {
						tenantId,
						actor: subjectScope.actor,
						command: deletion
							? { kind: "delete", target }
							: { kind: "move", target, parent: present(destination) },
						configuration: command.configuration,
						authorityEpoch: command.authorityEpoch,
						configurationGeneration: command.configurationGeneration,
						families: command.families,
						...(attempt && {
							beginDelegation: async () => {
								const active = present(delegation);
								return structuralWriteDelegation({
									delegates: active.selection.delegates,
									target,
									targetAction: intent.action,
									move: movement !== undefined,
									lock: active.lock,
								});
							},
						}),
						async afterGate() {
							const replay = await lookup(tx);
							if (replay) throw new EnrolledStructureReplay(replay);
						},
						// The protected target decision, incarnation, versions and parents, after every
						// hierarchy authorization check and BEFORE any structural refusal is reported.
						async decide({ principal, evaluatedAt, identity }) {
							const milliseconds = Date.parse(evaluatedAt);
							if (!Number.isSafeInteger(milliseconds))
								throw new HierarchyUnavailableError("corrupt");
							const clock = Object.freeze({
								milliseconds,
								evaluatedAt,
								snapshotObservedAt: evaluatedAt,
								snapshotId: `sqlite-local:${randomUUID()}`,
							});
							await managing.validate(tx);
							await validateManagedDelete(context, tx, "validate", journalPrefix);
							const stored = await policy.readInTransaction(tx, tenantId);
							assertLive(signal);
							const built = runtimeBridge.buildFromStoredState({
								...stored,
								tenantId,
								evaluatedAt: clock.evaluatedAt,
							});
							if (built.runtime.access.resources[intent.resource.type]?.adapter !== adapter)
								unavailable();
							if (
								(await context.options.fencePolicy?.({
									executor: tx,
									tenantId,
									expectedPolicy: built.expectedPolicy,
								})) !== true
							)
								unavailable();
							const hierarchy = hierarchyReadRuntime(built.runtime.access);
							if (!hierarchy) throw new HierarchyUnavailableError("policy_profile_mismatch");
							const readInput = {
								tenantId,
								resourceId: intent.resource.id,
								requiredEligibleSubjects: [principal.subject],
								requestingPrincipals: requestingPrincipals(principal),
								hierarchy,
							};
							const managedBefore = await managing.load(tx, tenantId, intent.resource.id);
							const { loaded, evidence } = await readTarget(
								managedBefore.row,
								readInput,
								clock,
								principal,
							);
							assertLive(signal);
							const before = loaded.storage;
							if (before.incarnationId !== intent.incarnationId)
								throw new ProtectedWriteDeniedError();
							if (
								!attempt &&
								!evaluateLoadedAccess(
									built.runtime.access,
									scope,
									intent,
									principal,
									loaded.evaluation,
								).allowed
							)
								throw new ProtectedWriteDeniedError();
							const expectedVersion =
								deletion?.expectedVersion ?? present(movement).expectedVersion;
							if (before.resourceVersion !== expectedVersion)
								throw new ProtectedWritePostconditionError();
							if (movement) {
								// The intent's source must be the STORED parent (and a kept application column
								// must agree), compared before any parent row is read: a source that is not
								// the stored parent is refused alike whether or not that id exists.
								const storedParent = before.resource.ancestors[0];
								if (
									!storedParent ||
									refKey(storedParent) !== refKey(present(source)) ||
									(enrolledParentColumn !== undefined &&
										managedBefore.row[enrolledParentColumn] !== present(source).id)
								)
									throw new ProtectedWritePostconditionError();
								// Each parent at the version and incarnation the intent was issued against.
								if (
									!(await parentMatches(present(source), movement.sourceParent)) ||
									!(await parentMatches(present(destination), movement.destinationParent))
								)
									throw new ProtectedWritePostconditionError();
							}
							const metadata = captureHierarchyDecisionMetadata({
								...captureAuthorizationDecisionMetadata({
									schemaVersion: 1,
									scopeId: tenantId,
									authorityEpoch,
									policyVersion: built.policyVersion,
									revisions: [
										{
											domain: "policy",
											scope: environmentId,
											revision: built.expectedPolicy.generation,
										},
										{
											domain: "tenantRoles",
											scope: tenantId,
											revision: built.expectedPolicy.tenantRolesRevision,
										},
										{
											domain: "sharing",
											scope: JSON.stringify([intent.resource.type, intent.resource.id]),
											revision: before.sharingRevision,
										},
										...identity.revisions,
									],
									evaluatedAt: clock.evaluatedAt,
									consistency: {
										mode: "consistentLocalSnapshot",
										snapshotId: clock.snapshotId,
										snapshotObservedAt: clock.snapshotObservedAt,
									},
								}),
								schemaVersion: 2,
								hierarchy: evidence.metadata.hierarchy,
							});
							applyEffect = async () => {
								const initialSharing = await sharingFingerprint(tx, intent.resource.id);
								assertLive(signal);
								let result: unknown;
								if (deletion) {
									await applySqliteHierarchyDelete(context, immediate, {
										tenantId,
										target,
										actor,
										lifecycle: {
											tenantId,
											resourceId: target.id,
											operation: "delete",
											idempotencyKey: `managed-delete:${protectedIntentDigest(receiptIntent)}`,
											idempotencyFingerprint: receiptIntent.payloadDigest,
											expectedSharingRevision: before.sharingRevision,
										},
										occurredAt: new Date(clock.evaluatedAt),
										deleteResource: (transaction) =>
											deleteManagedRow(context, transaction, tenantId, deletion),
									});
									await verifyManagedDelete(context, tx, tenantId, intent.resource.id);
									result = {
										deleted: true,
										resource: intent.resource,
										incarnationId: intent.incarnationId,
										version: deletion.expectedVersion,
									};
								} else {
									const move = present(movement);
									const versionColumn = quoteIdentifier(context.descriptor.resourceVersionColumn);
									const parentColumn =
										enrolledParentColumn === undefined
											? undefined
											: quoteIdentifier(enrolledParentColumn);
									const changed = await tx.query(
										`UPDATE ${context.resourceTable}
SET ${versionColumn}=?${parentColumn ? `, ${parentColumn}=?` : ""}
WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?
	AND typeof(${versionColumn})='text' AND ${versionColumn} COLLATE BINARY=?
	${parentColumn ? `AND ${parentColumn} COLLATE BINARY=?` : ""}
	AND EXISTS (
		SELECT 1 FROM ${context.ownerTable}
		WHERE tenant_id=? AND resource_id=? AND incarnation_id=?
	)
RETURNING 1`,
										[
											intent.postVersion,
											...(parentColumn ? [present(destination).id] : []),
											tenantId,
											intent.resource.id,
											move.expectedVersion,
											...(parentColumn ? [present(source).id] : []),
											tenantId,
											intent.resource.id,
											intent.incarnationId,
										],
									);
									if (changed.rows.length !== 1) throw new ProtectedWritePostconditionError();
									if ((await sharingFingerprint(tx, intent.resource.id)) !== initialSharing)
										throw new ProtectedWritePostconditionError();
									result = {
										resource: intent.resource,
										incarnationId: intent.incarnationId,
										version: intent.postVersion,
										sharingRevision: before.sharingRevision,
										sourceParent: move.sourceParent,
										destinationParent: move.destinationParent,
									};
								}
								decided = {
									clock,
									stored,
									built,
									principal,
									readInput,
									before,
									beforeEvidence: evidence,
									metadata,
									result,
									initialSharing,
									...(movement ? { moved: true as const } : {}),
								};
							};
						},
						async effects() {
							if (!applyEffect) throw new HierarchyUnavailableError("corrupt");
							await applyEffect();
						},
					});
					if (!decided || commandExpiries === undefined)
						throw new HierarchyUnavailableError("corrupt");
					const state = decided;
					assertLive(signal);
					const evidenceExpiries = (item: NonNullable<ReturnType<typeof inheritedEvidence>>) => [
						...item.expiryDependencies,
						...(item.metadata.hierarchy.validUntil ? [item.metadata.hierarchy.validUntil] : []),
					];
					const expiries: number[] = [
						...commandExpiries.map(millis),
						...evidenceExpiries(state.beforeEvidence).map(millis),
						...state.before.memberships.flatMap((m) =>
							m.expiresAt ? [m.expiresAt.getTime()] : [],
						),
					];
					if (
						JSON.stringify(await policy.readInTransaction(tx, tenantId)) !==
						JSON.stringify(state.stored)
					)
						throw new ProtectedWritePostconditionError();
					if (deletion) {
						await verifyManagedDelete(context, tx, tenantId, intent.resource.id);
						const link = await tx.query(
							`SELECT 1 AS present FROM ${quoteIdentifier(["main", port.tables.link])} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
							[tenantId, target.type, target.id],
						);
						if (link.rows.length !== 0) throw new ProtectedWritePostconditionError();
					} else {
						if (!state.moved) throw new HierarchyUnavailableError("corrupt");
						const managedAfter = await managing.load(tx, tenantId, intent.resource.id);
						const { loaded: after, evidence: afterEvidence } = await readTarget(
							managedAfter.row,
							state.readInput,
							state.clock,
							state.principal,
						);
						if (
							(enrolledParentColumn !== undefined &&
								managedAfter.row[enrolledParentColumn] !== present(destination).id) ||
							refKey(after.storage.resource.ancestors[0] ?? { type: "", id: "" }) !==
								refKey(present(destination)) ||
							after.storage.resourceVersion !== intent.postVersion ||
							after.storage.sharingRevision !== state.before.sharingRevision ||
							after.storage.incarnationId !== state.before.incarnationId ||
							canonicalValueJson(after.storage.ownership.subject) !==
								canonicalValueJson(state.before.ownership.subject) ||
							!sameAuthorizationMemberships(state.before, after.storage) ||
							(await sharingFingerprint(tx, intent.resource.id)) !== state.initialSharing ||
							!(await parentMatches(present(source), present(movement).sourceParent)) ||
							!(await parentMatches(present(destination), present(movement).destinationParent))
						)
							throw new ProtectedWritePostconditionError();
						if (
							!attempt &&
							!evaluateLoadedAccess(
								state.built.runtime.access,
								scope,
								intent,
								state.principal,
								after.evaluation,
							).allowed
						)
							throw new ProtectedWriteDeniedError();
						expiries.push(...evidenceExpiries(afterEvidence).map(millis));
					}
					assertLive(signal);
					if (
						(await context.options.fencePolicy?.({
							executor: tx,
							tenantId,
							expectedPolicy: state.built.expectedPolicy,
						})) !== true
					)
						unavailable();
					// The ONE final seal, anchored at the command's instant.
					const seal = () =>
						sealSqliteAuthorization(tx, state.clock.milliseconds, maxLifetimeMs, expiries);
					const base = Object.freeze({
						receiptId: randomUUID(),
						result: state.result,
						metadata: state.metadata,
					});

					assertLive(signal);
					const events = [
						{
							eventId: base.receiptId,
							kind: committedEventKind(mode.kind),
							payload: {
								resource: intent.resource,
								incarnationId: intent.incarnationId,
								action: intent.action,
								actor: scope.actor,
								resourceVersion: deletion ? deletion.expectedVersion : intent.postVersion,
								...(movement
									? {
											sourceParent: movement.sourceParent,
											destinationParent: movement.destinationParent,
											sharingRevision: state.before.sharingRevision,
										}
									: {}),
								metadata: state.metadata,
							},
						},
					];
					const record = (
						receipt: MutationReceipt,
						binding?: import("@rolebook/sharing/internal/delegation").DelegatedReceiptBinding,
					) =>
						journal.record(tx, receiptIntent, { ...receipt, events, ...(binding && { binding }) });
					const receipt = delegation
						? await delegation.commit({
								receipt: base,
								resources: [intent.resource],
								maxLifetimeMs,
								seal,
								record,
							})
						: Object.freeze({ ...base, sealedAt: await seal() });
					if (!delegation) await record(receipt);
					return Object.freeze({ status: "committed" as const, receipt });
				};
				const execute = async (tx: ParameterizedSqliteExecutor, signal: AbortSignal) => {
					const prepared = batch?.enrolled;
					if (!prepared && !batch?.delegation) await assertProtectedConnection(tx, context.sql);
					const port = protectedAdmission();
					let enrolled: SqliteProtectedWriteProof | undefined;
					let graphGate: SqliteGraphAdmission | undefined;
					let lockedTarget: SqlRow | undefined;
					let bootstrapRow: Awaited<ReturnType<typeof lockSqliteBootstrapRow>> | undefined;
					if (prepared) {
						enrolled = prepared.proof;
						bootstrapRow = prepared.bootstrapRow;
						lockedTarget = prepared.lockedTargets.get(intent.resource.id);
						if (!lockedTarget) throw new ProtectedWriteDeniedError();
						enrolledRoute = true;
					} else if (batch?.graph || batch?.delegation) {
						graphGate = batch.graph;
					} else {
						const writeRoute = batch
							? "flat"
							: await sqliteProtectedRoute(context, tx, scope.tenantId);
						if (!batch) enrolledRoute = writeRoute === "enrolled";
						if (writeRoute === "enrolled") {
							if (!port) throw new HierarchyUnavailableError("enrolled");
							if (!effectReady) {
								await currentEnrolledGate(tx);
								throw new HierarchyUnavailableError("enrolled");
							}
							if (port.configuration.authorityEpoch !== authorityEpoch)
								throw new HierarchyUnavailableError("epoch_mismatch");
							if (deletion || movement) {
								useEnrolledCapture();
								return executeEnrolledStructure(tx, signal, port);
							}
							enrolled = await sqliteProtectedWritePrefix(port, context, tx, scope.tenantId);
						} else {
							// A move whose preliminary route was enrolled took the enrolled capture: a route
							// that turned flat since is refused.
							if (movement && preliminaryEnrolled && hierarchyAuthority) unavailable();
							// An enrolled-only move capture has no flat parent descriptor; a capture taken for
							// both routes meets the flat descriptor's parent rules only here.
							if (movement && !moving) throw new TypeError("Managed move is not configured");
							if (movement && moving && enrolledMoveDigest) moving.assertFlatParents(movement);
							await protectedWriterBarrier(
								{ ...context, resourceType: context.descriptor.resourceType },
								tx,
								scope.tenantId,
							);
							if (!batch) {
								graphGate = await admitSqliteGroupGraph(context, tx, scope.tenantId);
								if (!flatEffectReady && graphGate.kind === "nested" && graphGate.row)
									throw new HierarchyUnavailableError("lineage_invalid");
							}
						}
					}
					const clock = batch?.clock ?? (await readSqliteAuthorizationClock(tx));
					// v4: the in-write lookup follows the (enrolled) gate and precedes managed validation
					// and the target R step; a hit returns the stored receipt verbatim.
					const replay = batch ? undefined : await lookup(tx);
					if (replay) return Object.freeze({ status: "replayed" as const, receipt: replay });
					if ((managedInput || deletion || movement) && managed && !prepared && !batch?.delegation)
						await managed.validate(tx);
					if (deletion || movement)
						await validateManagedDelete(context, tx, "validate", journalPrefix);
					if (movement && moving) await moving.validate(tx);
					const targetPresent = async () =>
						(
							await tx.query(
								`SELECT 1 FROM ${context.resourceTable} WHERE ${context.tenantColumn}=? AND ${context.idColumn}=?`,
								[scope.tenantId, intent.resource.id],
							)
						).rows.length === 1;
					if (prepared || batch?.delegation) {
						// Canonical R already ran for the whole batch.
					} else if (enrolled && port) {
						// R (BEGIN IMMEDIATE holds the write lock): canonical JSON([type,id]) order of the
						// bound bootstrap row and the target. Alias ⇒ corrupt; an extant link without a
						// physical target ⇒ corrupt; a physically absent target ⇒ the ordinary denial.
						requireSqliteProtectedWriteProof(enrolled, tx, scope.tenantId);
						const bootstrapRef = enrolled.admission.bootstrap;
						const targetRef = { type: intent.resource.type, id: intent.resource.id };
						if (refKey(bootstrapRef) === refKey(targetRef))
							throw new HierarchyUnavailableError("corrupt");
						let targetExists = false;
						const lockBootstrap = async () => {
							bootstrapRow = await lockSqliteBootstrapRow(
								port.configuration.bootstrap,
								tx,
								scope.tenantId,
								bootstrapRef,
							);
						};
						const lockTarget = async () => {
							targetExists = await targetPresent();
							if (targetExists && !managedInput && !deletion && !movement)
								lockedTarget = await resourceRow(context, tx, scope.tenantId, intent.resource.id);
						};
						for (const lock of refKey(bootstrapRef) < refKey(targetRef)
							? [lockBootstrap, lockTarget]
							: [lockTarget, lockBootstrap])
							await lock();
						if (!targetExists) {
							const orphan = await tx.query(
								`SELECT 1 AS present FROM ${quoteIdentifier(["main", port.tables.link])} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
								[scope.tenantId, targetRef.type, targetRef.id],
							);
							if (orphan.rows.length !== 0) throw new HierarchyUnavailableError("corrupt");
							throw new ProtectedWriteDeniedError();
						}
					} else if (!(await targetPresent())) throw new ProtectedWriteDeniedError();
					const moveParents =
						movement && moving ? await moving.loadParents(tx, scope, movement) : undefined;
					const stored = await policy.readInTransaction(tx, scope.tenantId);
					assertLive(signal);
					const built = runtimeBridge.buildFromStoredState({
						...stored,
						tenantId: scope.tenantId,
						evaluatedAt: clock.evaluatedAt,
					});
					if (built.runtime.access.resources[intent.resource.type]?.adapter !== adapter)
						unavailable();
					if (
						!batch?.policyFenced &&
						(await context.options.fencePolicy?.({
							executor: tx,
							tenantId: scope.tenantId,
							expectedPolicy: built.expectedPolicy,
						})) !== true
					)
						unavailable();
					if (batch?.delegation) batch.policyFenced = true;
					assertLive(signal);
					/**
					 * C2 enrolled G/T and identity (see the PostgreSQL twin): the LOCKING qualified provider,
					 * the inherited read point at the captured runtime and instant, the configuration and
					 * receipt-policy equalities, the LOCKED bootstrap row proof, then the bound first-party
					 * issuer's resolve → own E/I fences → re-resolve/compare. The generic identity resolver,
					 * `lockEligibleSubjects` and fact-fence options are never consulted on this route.
					 */
					let qualifiedPolicy = batch?.qualifiedPolicy;
					const buildInheritedProtectedAuthority = async (party = subjectScope.actor) => {
						if (!enrolled || !port) return undefined;
						const hierarchy = hierarchyReadRuntime(built.runtime.access);
						if (!hierarchy) throw new HierarchyUnavailableError("policy_profile_mismatch");
						const tenantId = scope.tenantId;
						const provider = sqliteQualifiedPolicyProvider(
							tx,
							port.tables,
							{ tablePrefix: port.store.prefix },
							"locking",
						);
						const readPolicyIdentity = async () =>
							requireTenantPolicyIdentity(
								await provider.readTenantIdentity({
									tenantId,
									controlProfileId: port.tables.profileId,
								}),
								port.tables.profileId,
							);
						qualifiedPolicy ??= await readPolicyIdentity();
						const policyIdentity = qualifiedPolicy;
						if (batch?.delegation) batch.qualifiedPolicy = policyIdentity;
						// SQLite's injected millisecond instant is this transaction's ONE authority clock.
						const instant = clock.evaluatedAt;
						const admission = enrolled.admission;
						establishInheritedReadPoint({
							admission,
							controlProfileId: port.tables.profileId,
							authorityEpoch: port.configuration.authorityEpoch,
							readIdentity: policyIdentity,
							runtimeIdentity: runtimeTenantIdentity({
								policyStoreId: hierarchy.runtime.policyIssuer,
								generation: hierarchy.runtime.activeGeneration,
								digest: hierarchy.runtime.activeDigest,
								tenantRolesRevision: hierarchy.runtime.tenantRolesRevision,
								controlProfileId: port.tables.profileId,
								catalogGeneration: policyIdentity.catalogGeneration,
							}),
							evaluatedAt: instant,
							bootstrap: port.configuration.bootstrap,
							...(enrolled.graph.kind === "nested" && enrolled.graph.row
								? { graphHeld: true }
								: {}),
						});
						if (
							admission.configurationGeneration !== port.configuration.configurationGeneration ||
							admission.policyGeneration !== policyIdentity.activeGeneration ||
							admission.tenantRolesRevision !== policyIdentity.tenantRolesRevision ||
							admission.activeDigest !== policyIdentity.activeDigest ||
							admission.catalogGeneration !== policyIdentity.catalogGeneration
						)
							throw new HierarchyUnavailableError("policy_incompatible");
						proveBootstrapRow(
							admission,
							bootstrapRow,
							port.configuration.bootstrap.descriptorDigest,
						);
						assertLive(signal);
						const key = canonicalValueJson(party);
						const cache = batch?.delegatedFences?.enrolled;
						const fenced =
							cache?.get(key) ??
							(await enrolledPrincipal(tx, port, enrolled.graph, party, instant));
						if (!fenced) throw new ProtectedWriteDeniedError();
						cache?.set(key, fenced);
						const { local, principal } = fenced;
						// ISO identity expiries as exact (conservatively truncated) milliseconds.
						const expiries = local.expiryDependencies.map((at) => {
							const ms = Date.parse(at);
							if (!Number.isSafeInteger(ms))
								throw new HierarchyUnavailableError("identity_unavailable");
							return ms;
						});
						return { hierarchy, local, principal, expiries, policyIdentity, readPolicyIdentity };
					};
					const enrolledState = await buildInheritedProtectedAuthority();
					if (batch?.enrolled && enrolledState && !batch.bundle)
						batch.bundle = {
							local: enrolledState.local,
							principal: enrolledState.principal,
							policyIdentity: enrolledState.policyIdentity,
							readPolicyIdentity: enrolledState.readPolicyIdentity,
						};
					assertLive(signal);
					/** The flat path, unchanged: generic resolver, its eligibility and fact fences. */
					const flatAuthority = async (party = subjectScope.actor) => {
						const key = canonicalValueJson(party);
						const cache = batch?.delegatedFences?.flat;
						const existing = cache?.get(key);
						if (existing) return existing;
						const identity = captureJson(
							await resolve({ executor: tx, tenantId: scope.tenantId, subject: party }),
						);
						assertLive(signal);
						const principal = captureResolvedPrincipal(
							{ ...scope, actor: party },
							party,
							identity.principal,
						);
						if (!principal) throw new ProtectedWriteDeniedError();
						if (
							identity.authority !== "complete-local-projection" ||
							!Array.isArray(identity.expiryDependencies) ||
							identity.expiryDependencies.length > 1024 ||
							identity.expiryDependencies.some(
								(at) => typeof at !== "number" || !Number.isSafeInteger(at),
							)
						)
							unavailable();
						if (
							(await eligibilityFence({
								executor: tx,
								tenantId: scope.tenantId,
								subjects: [principal.subject],
							})) !== true
						)
							unavailable();
						// Fence all groups, including those currently without a resource membership. The subject
						// projection fact must cover additions/removals and absence in the entire assignment/group set.
						const facts = authorizationFactsForMutation(
							principal,
							scope.tenantId,
							principal.groups ?? [],
						);
						if (
							!facts ||
							!facts.some((fact) => fact.group === undefined) ||
							!identity.revisions.some((revision) => revision.domain === "identityProjection") ||
							identity.revisions.some(
								(revision) =>
									revision.domain !== "identityProjection" && revision.domain !== "groupMembership",
							)
						)
							unavailable();
						if ((await factFence({ executor: tx, tenantId: scope.tenantId, facts })) !== true)
							unavailable();
						const decided =
							graphGate?.kind === "nested"
								? await bindGraphPrincipal(tx, graphGate, principal)
								: principal;
						const resolved = { identity, principal: decided, facts };
						cache?.set(key, resolved);
						return resolved;
					};
					const flatState = enrolledState ? undefined : await flatAuthority();
					const principal = enrolledState?.principal ?? present(flatState).principal;
					const identity = enrolledState
						? {
								revisions: enrolledState.local.revisions,
								expiryDependencies: enrolledState.expiries,
							}
						: present(flatState).identity;
					for (const expiry of identity.expiryDependencies)
						if (exactMilliseconds(expiry) <= clock.milliseconds) unavailable();
					const readInput = {
						tenantId: scope.tenantId,
						resourceId: intent.resource.id,
						requiredEligibleSubjects: [principal.subject],
						requestingPrincipals: requestingPrincipals(principal),
						// C2: the evaluating runtime routes the enrolled read to the inherited evidence snapshot.
						...(enrolledState ? { hierarchy: enrolledState.hierarchy } : {}),
					};
					const managedBefore =
						(managedInput || deletion || movement) && managed
							? batch?.delegatedFences
								? present(batch.delegatedFences.managedRows.get(intent.resource.id))
								: await managed.load(tx, scope.tenantId, intent.resource.id)
							: undefined;
					const evidenceTarget = managedBefore?.row ?? lockedTarget;
					const loaded = await (async () => {
						if (enrolledState) {
							if (!evidenceTarget) throw new HierarchyUnavailableError("corrupt");
							return readLockedProtectedEvidence(
								context,
								tx,
								readInput,
								clock.milliseconds,
								evidenceTarget,
								managedBefore?.row,
							);
						}
						return readAuthorizationAccessInTransaction(
							context,
							tx,
							readInput,
							clock.milliseconds,
							managedBefore?.row,
						);
					})();
					assertLive(signal);
					if (!loaded || loaded.storage.incarnationId !== intent.incarnationId)
						throw new ProtectedWriteDeniedError();
					/**
					 * C2: the enrolled decision state is the inherited evidence-bearing snapshot of THIS
					 * transaction; its read point must be the captured instant and its principal the fenced
					 * local projection.
					 */
					const beforeEvidence = enrolledState ? inheritedEvidence(loaded.storage) : undefined;
					if (enrolledState) {
						if (!beforeEvidence || beforeEvidence.readPoint.evaluatedAt !== clock.evaluatedAt)
							throw new HierarchyUnavailableError("corrupt");
						if (
							canonicalValueJson(beforeEvidence.principal) !==
							canonicalValueJson(enrolledState.principal)
						)
							throw new HierarchyUnavailableError("identity_unavailable");
					}
					const before = loaded.storage;
					const beforeEvaluation = loaded.evaluation;

					const delegates: TenantPrincipal[] = [];
					const refenceDelegates: (() => Promise<void>)[] = [];
					const delegateExpiries: number[] = [];
					let durable: Readonly<Record<string, unknown>> | undefined;
					const fields = managedInput?.fields.map(({ field }) => field) ?? [undefined];
					const permission = delegation
						? delegatedTargetPermission(built.runtime.access, intent.resource.type, intent.action)
						: "";
					const loadParties = async (state: SharingAccessSnapshot) => {
						const parties = [{ principal, state }];
						for (const party of delegates) {
							const input = {
								...readInput,
								requiredEligibleSubjects: [party.subject],
								requestingPrincipals: requestingPrincipals(party),
							};
							const loadedParty = await readAuthorizationAccessInTransaction(
								context,
								tx,
								input,
								clock.milliseconds,
							);
							if (
								!loadedParty ||
								loadedParty.storage.incarnationId !== intent.incarnationId ||
								canonicalValueJson(loadedParty.evaluation.resource) !==
									canonicalValueJson(state.resource)
							)
								unavailable();
							const evidence = inheritedEvidence(loadedParty.storage);
							if (
								enrolledState &&
								(!evidence || canonicalValueJson(evidence.principal) !== canonicalValueJson(party))
							)
								unavailable();
							if (evidence)
								for (const expiry of [
									...evidence.expiryDependencies,
									...(evidence.metadata.hierarchy.validUntil
										? [evidence.metadata.hierarchy.validUntil]
										: []),
								])
									delegateExpiries.push(Date.parse(expiry));
							for (const membership of loadedParty.storage.memberships)
								if (membership.expiresAt) delegateExpiries.push(membership.expiresAt.getTime());
							parties.push({ principal: party, state: loadedParty.evaluation });
						}
						return parties;
					};
					type Parties = Awaited<ReturnType<typeof loadParties>>;
					let beforeParties: Parties | undefined;
					const decideParties = (parties: Parties) =>
						authorizeWriteParties({
							access: built.runtime.access,
							permission,
							fields,
							parties,
							context: durable,
						});
					let checks: WriteCheck[] = [];
					if (delegation) {
						for (const ref of delegation.selection.delegates) {
							if (enrolledState) {
								const party = present(await buildInheritedProtectedAuthority(ref));
								refenceDelegates.push(async () => {
									await fenceSqliteProtectedIdentity(
										present(port),
										tx,
										scope.tenantId,
										party.local,
									);
									await proveGraphFacts(tx, enrolled?.graph, party.principal);
								});
								delegates.push(party.principal);
								delegateExpiries.push(...party.expiries);
							} else {
								const party = await flatAuthority(ref);
								refenceDelegates.push(async () => {
									if (
										(await eligibilityFence({
											executor: tx,
											tenantId: scope.tenantId,
											subjects: [ref],
										})) !== true ||
										(await factFence({
											executor: tx,
											tenantId: scope.tenantId,
											facts: party.facts,
										})) !== true
									)
										unavailable();
									await proveGraphFacts(tx, graphGate, party.principal);
								});
								delegates.push(party.principal);
								delegateExpiries.push(...party.identity.expiryDependencies);
							}
						}
						const generationPrincipals =
							batch?.delegatedFences?.principals ?? new Map<string, ResourceRef>();
						for (const identity of [principal, ...delegates]) {
							for (const ref of requestingPrincipals(identity))
								generationPrincipals.set(canonicalValueJson(ref), ref);
							for (const expiry of [
								...(identity.assignmentExpiries ?? []),
								...(identity.authorizationFacts ?? []).map((fact) => fact.expiresAt),
							])
								if (typeof expiry === "number") delegateExpiries.push(expiry);
						}
						if (!batch)
							await lockPrincipalGenerations(tx, present(context.writerBarrier), scope.tenantId, [
								...generationPrincipals.values(),
							]);
						beforeParties = await loadParties(beforeEvaluation);
						checks = targetWriteChecks(
							beforeEvaluation.resource,
							intent.incarnationId,
							permission,
							fields,
							moveParents,
							moving?.descriptor,
						);
					}
					const apply = async (contextFacts?: Readonly<Record<string, unknown>>) => {
						if (delegation) {
							durable = contextFacts;
							delegation.assertEmpty();
							decideParties(present(beforeParties));
						}
						const decision = delegation
							? { allowed: true }
							: managedInput
								? authorizeManagedFields({
										access: built.runtime.access,
										context: scope,
										request: intent,
										principal,
										before: beforeEvaluation,
										after: beforeEvaluation,
										fields: managedInput.fields,
									})
								: evaluateLoadedAccess(
										built.runtime.access,
										scope,
										intent,
										principal,
										loaded.evaluation,
									);
						if (!decision.allowed) throw new ProtectedWriteDeniedError();
						if (managedInput && before.resourceVersion !== managedInput.expectedVersion)
							throw new ProtectedWritePostconditionError();
						if (deletion && before.resourceVersion !== deletion.expectedVersion)
							throw new ProtectedWritePostconditionError();
						if (!deletion && intent.postVersion === before.resourceVersion)
							throw new ProtectedWritePostconditionError();
						if (movement && before.resourceVersion !== movement.expectedVersion)
							throw new ProtectedWritePostconditionError();
						const preparedMovement =
							movement && moving && moveParents && managedBefore
								? await moving.prepare(
										tx,
										scope,
										movement,
										built.runtime.access,
										principal,
										before,
										moveParents,
										managedBefore.row,
										delegation ? { delegates, ...(durable && { context: durable }) } : undefined,
									)
								: undefined;
						const baseMetadata = captureAuthorizationDecisionMetadata({
							schemaVersion: 1,
							scopeId: scope.tenantId,
							authorityEpoch,
							policyVersion: built.policyVersion,
							revisions: [
								{
									domain: "policy",
									scope: environmentId,
									revision: built.expectedPolicy.generation,
								},
								{
									domain: "tenantRoles",
									scope: scope.tenantId,
									revision: built.expectedPolicy.tenantRolesRevision,
								},
								{
									domain: "sharing",
									scope: JSON.stringify([intent.resource.type, intent.resource.id]),
									revision: before.sharingRevision,
								},
								...identity.revisions,
							],
							evaluatedAt: clock.evaluatedAt,
							consistency: {
								mode: "consistentLocalSnapshot",
								snapshotId: clock.snapshotId,
								snapshotObservedAt: clock.snapshotObservedAt,
							},
						});
						// C2: an enrolled receipt is schema 2 — protected base metadata (scope ID = tenant, local
						// identity revisions) plus the PRE-EFFECT inherited read's hierarchy block; H is not
						// stored as provenance.
						const metadata: AuthorizationDecisionMetadata | HierarchyAuthorizationDecisionMetadata =
							beforeEvidence
								? captureHierarchyDecisionMetadata({
										...baseMetadata,
										schemaVersion: 2,
										hierarchy: beforeEvidence.metadata.hierarchy,
									})
								: baseMetadata;
						const initialSharing = await sharingFingerprint(tx, intent.resource.id);
						assertLive(signal);
						const expectedAncestors = canonicalValueJson(beforeEvaluation.resource.ancestors);
						const expectedOwner = canonicalValueJson(before.ownership.subject);
						let result: unknown;
						let managedAfter: Awaited<ReturnType<NonNullable<typeof managed>["load"]>> | undefined;
						let managedApplied:
							| Awaited<ReturnType<NonNullable<typeof managed>["apply"]>>
							| undefined;
						if (movement && preparedMovement && managed) {
							result = await preparedMovement.apply(
								tx as ImmediateSqliteTransaction,
								receiptIntent,
								clock.evaluatedAt,
							);
							managedAfter = await managed.load(tx, scope.tenantId, intent.resource.id);
						} else if (deletion) {
							result = await applyManagedDelete(context, tx as ImmediateSqliteTransaction, {
								scope,
								intent: present(deletion),
								sharingRevision: before.sharingRevision,
								occurredAt: clock.evaluatedAt,
								receiptIntent,
							});
						} else if (managedInput && managed && managedBefore) {
							managedApplied = await managed.apply(
								tx,
								scope.tenantId,
								intent.resource.id,
								managedInput,
								managedBefore,
							);
							managedAfter = managedApplied.after;
							result = { version: intent.postVersion };
						} else {
							if (!operation) unavailable();
							result = await invokeCallback(
								operation,
								{
									resource: before.resource,
									resourceVersion: before.resourceVersion,
									incarnationId: intent.incarnationId,
									metadata,
									payload: intent.payload,
								},
								tx,
								signal,
							);
						}
						assertLive(signal);
						await assertProtectedConnection(tx, context.sql);
						let movementAfter: SharingAccessSnapshot | undefined;
						const verifyPostState = async () => {
							if (
								!deletion &&
								(await sharingFingerprint(tx, intent.resource.id)) !== initialSharing
							)
								throw new ProtectedWritePostconditionError();
							const afterPolicy = await policy.readInTransaction(tx, scope.tenantId);
							assertLive(signal);
							if (JSON.stringify(afterPolicy) !== JSON.stringify(stored))
								throw new ProtectedWritePostconditionError();
							if (deletion) {
								await verifyManagedDelete(context, tx, scope.tenantId, intent.resource.id);
								return;
							}
							if (enrolledState && port)
								await fenceSqliteProtectedIdentity(port, tx, scope.tenantId, enrolledState.local);
							else if (
								(await eligibilityFence({
									executor: tx,
									tenantId: scope.tenantId,
									subjects: [principal.subject],
								})) !== true
							)
								unavailable();
							const after = await readAuthorizationAccessInTransaction(
								context,
								tx,
								readInput,
								clock.milliseconds,
								managedAfter?.row,
							);
							if (enrolledState && enrolled && port) {
								// C2: chain links and H unchanged (H is a transaction-local equality fence only).
								const afterEvidence = after ? inheritedEvidence(after.storage) : undefined;
								if (
									!afterEvidence ||
									canonicalValueJson(afterEvidence.metadata.hierarchy.links) !==
										canonicalValueJson(beforeEvidence?.metadata.hierarchy.links) ||
									(await sqliteProtectedHierarchyRevision(port, tx, scope.tenantId)) !==
										enrolled.hierarchyRevision
								)
									throw new ProtectedWritePostconditionError();
							}
							if (delegation && after && (movement || managedInput))
								decideParties(await loadParties(after.evaluation));
							if (movement && preparedMovement && after) {
								movementAfter = after.storage;
								await preparedMovement.verify(after.storage);
								if (
									!delegation &&
									!evaluateLoadedAccess(
										built.runtime.access,
										scope,
										intent,
										principal,
										after.evaluation,
									).allowed
								)
									throw new ProtectedWriteDeniedError();
							}
							const resultingResource = after?.evaluation.resource;
							if (!delegation && managedInput && after) {
								const afterEvaluation = after.evaluation;
								if (
									!authorizeManagedFields({
										access: built.runtime.access,
										context: scope,
										request: intent,
										principal,
										before: beforeEvaluation,
										after: afterEvaluation,
										fields: managedInput.fields,
									}).allowed
								)
									throw new ProtectedWriteDeniedError();
							}

							assertLive(signal);
							if (
								!after ||
								!sameAuthorizationMemberships(before, after.storage) ||
								after.storage.resourceVersion !== intent.postVersion ||
								after.storage.sharingRevision !==
									(preparedMovement?.expectedRevision ?? before.sharingRevision) ||
								after.storage.incarnationId !== before.incarnationId ||
								(!movement &&
									canonicalValueJson(resultingResource?.ancestors) !== expectedAncestors) ||
								canonicalValueJson(after.storage.ownership.subject) !== expectedOwner
							)
								throw new ProtectedWritePostconditionError();
						};
						await verifyPostState();
						/**
						 * Parsed milliseconds of this item's inherited evidence expiries and non-null
						 * `validUntil` — the hierarchy dependencies its own seal checks. Each item contributes
						 * that same list to the final batch timestamp.
						 */
						const hierarchySealExpiries = (): readonly number[] => {
							if (!beforeEvidence) return [];
							const validUntil = beforeEvidence.metadata.hierarchy.validUntil;
							return [
								...beforeEvidence.expiryDependencies,
								...(validUntil ? [validUntil] : []),
							].map((at) => {
								const ms = Date.parse(at);
								if (!Number.isSafeInteger(ms)) unavailable();
								return ms;
							});
						};
						const seal = async () => {
							for (const fence of refenceDelegates) await fence();
							if (enrolledState && port) {
								// C2 seal: policy fence, unchanged qualified policy identity, the issuer's own E/I
								// fences, then every local and hierarchy validUntil dependency (exact milliseconds).
								if (
									(await context.options.fencePolicy?.({
										executor: tx,
										tenantId: scope.tenantId,
										expectedPolicy: built.expectedPolicy,
									})) !== true
								)
									unavailable();
								if (
									!sameTenantPolicyIdentity(
										await enrolledState.readPolicyIdentity(),
										enrolledState.policyIdentity,
									)
								)
									throw new HierarchyUnavailableError("policy_incompatible");
								await fenceSqliteProtectedIdentity(port, tx, scope.tenantId, enrolledState.local);
								await proveGraphFacts(tx, enrolled?.graph, enrolledState.principal);
								if (batch?.delegation) return clock.evaluatedAt;
								return await sealSqliteAuthorization(tx, clock.milliseconds, maxLifetimeMs, [
									...enrolledState.expiries,
									...delegateExpiries,
									...hierarchySealExpiries(),
									...before.memberships.flatMap((m) =>
										m.expiresAt ? [m.expiresAt.getTime()] : [],
									),
								]);
							}
							const facts = present(flatState).facts;
							if (
								(await context.options.fencePolicy?.({
									executor: tx,
									tenantId: scope.tenantId,
									expectedPolicy: built.expectedPolicy,
								})) !== true ||
								(await eligibilityFence({
									executor: tx,
									tenantId: scope.tenantId,
									subjects: [principal.subject],
								})) !== true ||
								(await factFence({ executor: tx, tenantId: scope.tenantId, facts })) !== true
							)
								unavailable();
							await proveGraphFacts(tx, graphGate, principal);
							if (preparedMovement && movementAfter) await preparedMovement.verify(movementAfter);
							if (batch?.delegation) return clock.evaluatedAt;
							return await sealSqliteAuthorization(tx, clock.milliseconds, maxLifetimeMs, [
								...identity.expiryDependencies,
								...delegateExpiries,
								...(preparedMovement?.expiryDependencies ?? []),
								...before.memberships.flatMap((m) => (m.expiresAt ? [m.expiresAt.getTime()] : [])),
							]);
						};

						if (batch) {
							batch.seals.push(async () => {
								managedAfter = await present(managedApplied).verify();
								await verifyPostState();
								return seal();
							});
							batch.expiries.push(
								...delegateExpiries,
								...identity.expiryDependencies,
								...hierarchySealExpiries(),
								...before.memberships.flatMap((m) => (m.expiresAt ? [m.expiresAt.getTime()] : [])),
							);
						}

						const base = Object.freeze({
							receiptId: randomUUID(),
							result,
							metadata,
						});

						assertLive(signal);
						const events = [
							{
								eventId: base.receiptId,
								kind: committedEventKind(mode.kind),
								payload: {
									resource: intent.resource,
									incarnationId: intent.incarnationId,
									action: intent.action,
									actor: scope.actor,
									resourceVersion: deletion ? deletion.expectedVersion : intent.postVersion,
									...(movement
										? {
												sourceParent: movement.sourceParent,
												destinationParent: movement.destinationParent,
												sharingRevision: preparedMovement?.expectedRevision,
											}
										: {}),
									metadata,
								},
							},
						];
						const record = (
							receipt: MutationReceipt,
							binding?: import("@rolebook/sharing/internal/delegation").DelegatedReceiptBinding,
						) =>
							journal.record(tx, receiptIntent, {
								...receipt,
								events,
								...(binding && { binding }),
							});
						const receipt =
							delegation && !batch
								? await delegation.commit({
										receipt: base,
										resources: [intent.resource],
										maxLifetimeMs,
										seal,
										record,
									})
								: Object.freeze({ ...base, sealedAt: await seal() });
						if (!delegation && !batch) await record(receipt);
						return Object.freeze({ status: "committed" as const, receipt });
					};
					if (batch?.delegation)
						return {
							policy: built.runtime.access.policy,
							checks,
							apply: async (facts: Readonly<Record<string, unknown>> | undefined) =>
								(await apply(facts)).receipt,
						};
					return apply(
						delegation
							? (await delegation.lock(checks, built.runtime.access.policy)).context
							: undefined,
					);
				};
				if (batch) return execute(batch.tx, batch.signal);
				try {
					const result = await inProtectedTransaction(
						mode.kind,
						execute,
						enrolledRoute && (deletion !== undefined || movement !== undefined),
						attempt !== undefined,
					);
					return attempt ? { ...result, attemptHandle: attempt.token } : result;
				} catch (error) {
					if (error instanceof EnrolledStructureReplay)
						return Object.freeze({
							status: "replayed" as const,
							receipt: error.receipt,
							...(attempt && { attemptHandle: attempt.token }),
						});
					if (error instanceof HierarchyCommandOutcome && error.result.status === "corrupt") {
						await confirmSqliteHierarchyCorruption(
							present(hierarchyAuthority),
							scope.tenantId,
							error.result.start,
						);
						if (attempt) {
							report?.(error);
							throw new DelegatedWriteError("UNAVAILABLE", attempt.token);
						}
						throw new HierarchyUnavailableError("corrupt");
					}
					if (attempt) {
						const refused =
							error instanceof ProtectedWriteDeniedError ||
							error instanceof ProtectedWriteRefusedError ||
							(error instanceof HierarchyCommandOutcome &&
								(error.result.status === "denied" ||
									(error.result.status === "refused" &&
										error.result.refusal !== "hierarchy_corrupt")));
						if (error instanceof DelegatedWriteError)
							throw new DelegatedWriteError(error.code, attempt.token);
						if (refused) throw new DelegatedWriteError("REFUSED", attempt.token);
						// Reported, never attached as a `cause`: callers must not act on the original error.
						report?.(error);
						throw new DelegatedWriteError("UNAVAILABLE", attempt.token);
					}
					if (error instanceof HierarchyCommandOutcome) {
						const outcome = error.result;

						if (outcome.status === "refused")
							throw outcome.refusal === "hierarchy_corrupt"
								? new HierarchyUnavailableError("corrupt")
								: new ProtectedWriteRefusedError(outcome.refusal);
						if (outcome.status === "denied") throw new ProtectedWriteDeniedError();
						// No expectation or lifecycle replay is passed: conflict and already-applied
						// cannot be answered for a protected write.
						throw new ProtectedWritePostconditionError();
					}
					// Enrolled route: busy exhaustion is typed hierarchy unavailability.
					throw enrolledRoute && isRetryableBusyError(error)
						? new HierarchyUnavailableError("serialization_conflict", { cause: error })
						: error;
				}
			}
			const captureBatch = (value: ManagedUpdateBatchIntent) => {
				if (!managed) throw new TypeError("Managed writes are not configured");
				const input = captureJson(value);
				if (
					!validOpaqueId(input.idempotencyKey) ||
					!Array.isArray(input.updates) ||
					input.updates.length < 1 ||
					input.updates.length > DELEGATION_LIMITS.maxManagedUpdates
				)
					throw new TypeError("Managed batch requires 1 to 32 updates");
				const updates = input.updates.map((update) =>
					managed.capture({ ...update, idempotencyKey: input.idempotencyKey }),
				);
				updates.sort((a, b) => compareBatchResource(a.intent.resource, b.intent.resource));
				for (let i = 0; i < updates.length; i++) {
					captureIntent(scope, present(updates[i]).intent, "managedUpdate");
					if (
						i &&
						present(updates[i - 1]).intent.resource.id === present(updates[i]).intent.resource.id
					)
						throw new TypeError("Duplicate batch resource");
				}
				const receiptIntent: ReceiptIntent = Object.freeze({
					...captureIntent(scope, present(updates[0]).intent, "managedUpdate").receiptIntent,
					operation: "managed.update.batch.v1",
					payloadDigest: protectedIntentDigest({
						authorityEpoch,
						updates: updates.map((update) => update.intent),
					}),
				});
				return { updates, receiptIntent };
			};
			const batchReceipts = async (
				batch: BatchContext,
				updates: ReturnType<typeof captureBatch>["updates"],
			) => {
				if (batch.delegation) {
					const descriptor = present(managed);
					if (!batch.enrolled) await descriptor.validate(batch.tx);
					const managedRows = new Map<string, Awaited<ReturnType<typeof descriptor.load>>>();
					for (const update of updates) {
						const id = update.intent.resource.id;
						if (!batch.enrolled && !(await resourceRow(context, batch.tx, scope.tenantId, id)))
							throw new ProtectedWriteDeniedError();
						managedRows.set(id, await descriptor.load(batch.tx, scope.tenantId, id));
					}
					batch.delegatedFences = {
						managedRows,
						principals: new Map(),
						enrolled: new Map(),
						flat: new Map(),
					};
				}
				const staged: StagedUpdate[] = [];
				const receipts: MutationReceipt[] = [];
				for (const update of updates) {
					const item = await run(update.intent, { kind: "managedUpdate", captured: update, batch });
					if ("apply" in item) staged.push(item);
					else receipts.push(item.receipt);
				}
				if (batch.delegation) {
					await lockPrincipalGenerations(batch.tx, present(context.writerBarrier), scope.tenantId, [
						...present(batch.delegatedFences).principals.values(),
					]);
					return applyWriteBatch(staged, batch.delegation.lock);
				}
				return receipts;
			};
			const finishBatch = async (
				tx: ParameterizedSqliteExecutor,
				batch: BatchContext,
				receiptIntent: ReceiptIntent,
				result: { updates: { resource: ResourceRef; version: string }[] },
				metadata: MutationReceipt["metadata"],
				seal: () => Promise<string>,
			) => {
				const base = { receiptId: randomUUID(), result, metadata };
				const record = (
					receipt: MutationReceipt,
					binding?: import("@rolebook/sharing/internal/delegation").DelegatedReceiptBinding,
				) =>
					journal.record(tx, receiptIntent, {
						...receipt,
						...(binding && { binding }),
						events: [
							{
								eventId: base.receiptId,
								kind: "protected.update.batch.committed",
								payload: { actor: scope.actor, ...result, metadata },
							},
						],
					});
				if (batch.delegation)
					return batch.delegation.commit({
						receipt: base,
						resources: result.updates.map(({ resource }) => resource),
						maxLifetimeMs,
						seal,
						record,
					});
				const receipt = { ...base, sealedAt: await seal() };
				await record(receipt);
				return Object.freeze(receipt);
			};
			const runBatch = async (
				captured: ReturnType<typeof captureBatch>,
				delegated?: DelegatedWriteOptions,
			): Promise<ProtectedWriteResult> => {
				const { updates, receiptIntent } = captured;
				// A graph-absent flat route may replay its legacy receipt in this read. An active
				// graph row does not: routedLookup leaves that journal to the write, after B and Gg.
				// An enrolled route still ends at its current gate in this read.
				const attempt =
					delegated === undefined
						? undefined
						: await prepareWriteAttempt(
								attempts,
								scope,
								authorityEpoch,
								"managed.updates",
								receiptIntent.idempotencyKey,
								updates.map((update) => update.intent),
								delegated,
							);
				const preliminary = attempt
					? { route: "flat", receipt: undefined }
					: await routedLookup(receiptIntent, {
							held: false,
							flatLookup: true,
							deferActiveGraph: true,
						});
				if (preliminary.receipt)
					return Object.freeze({ status: "replayed" as const, receipt: preliminary.receipt });
				// A proved enrolled preliminary route types opening busy the same way a single enrolled
				// write does. The in-write probe still covers a route that becomes enrolled after that read.
				let enrolledRoute = preliminary.route !== "flat";
				try {
					const result = await runBatchWrite(
						updates,
						receiptIntent,
						() => {
							enrolledRoute = true;
						},
						attempt,
					);
					return { ...result, ...(attempt && { attemptHandle: attempt.token }) };
				} catch (error) {
					if (attempt)
						throw new DelegatedWriteError(
							error instanceof DelegatedWriteError
								? error.code
								: error instanceof ProtectedWriteDeniedError ||
									  error instanceof ProtectedWriteRefusedError
									? "REFUSED"
									: "UNAVAILABLE",
							attempt.token,
						);

					throw enrolledRoute && isRetryableBusyError(error)
						? new HierarchyUnavailableError("serialization_conflict", { cause: error })
						: error;
				}
			};
			const runEnrolledBatch = async (
				tx: ParameterizedSqliteExecutor,
				signal: AbortSignal,
				updates: ReturnType<typeof captureBatch>["updates"],
				receiptIntent: ReceiptIntent,
				attempt?: WriteAttempt,
			) => {
				const port = protectedAdmission();
				if (!port) throw new HierarchyUnavailableError("enrolled");
				if (port.configuration.authorityEpoch !== authorityEpoch)
					throw new HierarchyUnavailableError("epoch_mismatch");
				const proof = await sqliteProtectedWritePrefix(port, context, tx, scope.tenantId);
				const clock = await readSqliteAuthorizationClock(tx);
				const admitted = attempt && (await beginWrite(tx, attempt, receiptIntent));
				const replay = admitted
					? admitted.status === "replayed"
						? admitted.receipt
						: undefined
					: await journal.lookup(tx, receiptIntent);
				if (attempt)
					receiptIntent = { ...receiptIntent, payloadDigest: attempt.handle.intentDigest.slice(7) };
				if (replay) return Object.freeze({ status: "replayed" as const, receipt: replay });
				if (!managed) throw new TypeError("Managed writes are not configured");
				await managed.validate(tx);
				requireSqliteProtectedWriteProof(proof, tx, scope.tenantId);
				const bootstrapRef = proof.admission.bootstrap;
				let bootstrapRow: Awaited<ReturnType<typeof lockSqliteBootstrapRow>> | undefined;
				const lockedTargets = new Map<string, SqlRow>();
				const steps: {
					readonly key: string;
					readonly resourceId?: string;
					readonly run: () => Promise<void>;
				}[] = [
					{
						key: refKey(bootstrapRef),
						run: async () => {
							bootstrapRow = await lockSqliteBootstrapRow(
								port.configuration.bootstrap,
								tx,
								scope.tenantId,
								bootstrapRef,
							);
						},
					},
				];
				for (const update of updates) {
					const targetRef = { type: update.intent.resource.type, id: update.intent.resource.id };
					if (refKey(bootstrapRef) === refKey(targetRef))
						throw new HierarchyUnavailableError("corrupt");
					steps.push({
						key: refKey(targetRef),
						resourceId: update.intent.resource.id,
						run: async () => {
							const row = await resourceRow(context, tx, scope.tenantId, update.intent.resource.id);
							if (!row) {
								const orphan = await tx.query(
									`SELECT 1 AS present FROM ${quoteIdentifier(["main", port.tables.link])} WHERE tenant_id = ? AND resource_type = ? AND resource_id = ?`,
									[scope.tenantId, targetRef.type, targetRef.id],
								);
								if (orphan.rows.length !== 0) throw new HierarchyUnavailableError("corrupt");
								throw new ProtectedWriteDeniedError();
							}
							lockedTargets.set(update.intent.resource.id, row);
						},
					});
				}
				steps.sort((left, right) =>
					left.resourceId !== undefined && right.resourceId !== undefined
						? compareBatchResource({ id: left.resourceId }, { id: right.resourceId })
						: left.key < right.key
							? -1
							: left.key > right.key
								? 1
								: 0,
				);
				for (const step of steps) await step.run();
				if (!bootstrapRow) throw new HierarchyUnavailableError("corrupt");
				const enrolledBatch: BatchContext = {
					...(admitted?.status === "new" && { delegation: admitted }),
					tx,
					signal,
					clock,
					seals: [],
					expiries: [],
					enrolled: { proof, bootstrapRow, lockedTargets },
				};
				const receipts = await batchReceipts(enrolledBatch, updates);
				for (const seal of enrolledBatch.seals) {
					assertLive(signal);
					await seal();
				}
				const bundle = enrolledBatch.bundle;
				if (!bundle) throw new HierarchyUnavailableError("corrupt");
				if (!sameTenantPolicyIdentity(await bundle.readPolicyIdentity(), bundle.policyIdentity))
					throw new HierarchyUnavailableError("policy_incompatible");
				await fenceSqliteProtectedIdentity(port, tx, scope.tenantId, bundle.local);
				await proveGraphFacts(tx, proof.graph, bundle.principal);
				const currentAdmission = await sqliteHierarchySession(tx, port.tables).readAdmission(
					scope.tenantId,
					"share",
				);
				if (currentAdmission === undefined || currentAdmission === "malformed")
					throw new HierarchyUnavailableError("corrupt");
				assertSameProtectedAdmissionBundle(proof.admission, currentAdmission);
				const seal = () =>
					sealSqliteAuthorization(
						tx,
						enrolledBatch.clock.milliseconds,
						maxLifetimeMs,
						enrolledBatch.expiries,
					);
				const revisions = new Map<string, AuthorityRevision>();
				for (const receipt of receipts)
					for (const revision of receipt.metadata.revisions) {
						const key = JSON.stringify([revision.domain, revision.scope]);
						const previous = revisions.get(key);
						if (previous && previous.revision !== revision.revision) unavailable();
						revisions.set(key, revision);
					}
				const result = {
					updates: updates.map((update) => ({
						resource: update.intent.resource,
						version: update.intent.postVersion,
					})),
				};
				const legacy = updates.length < 2 || proof.admission.protectedBatchReceiptFloor === 2;
				const metadata = legacy
					? captureHierarchyDecisionMetadata({
							...present(receipts[0]).metadata,
							revisions: [...revisions.values()],
						})
					: captureEnrolledBatchMetadata(receipts, updates, revisions, result);
				assertLive(signal);
				const receipt = await finishBatch(tx, enrolledBatch, receiptIntent, result, metadata, seal);
				return Object.freeze({ status: "committed" as const, receipt });
			};
			const runBatchWrite = (
				updates: ReturnType<typeof captureBatch>["updates"],
				receiptIntent: ReceiptIntent,
				observedEnrolled: () => void,
				attempt?: WriteAttempt,
			) =>
				inProtectedTransaction(
					"managedUpdate",
					async (tx, signal) => {
						await assertProtectedConnection(tx, context.sql);
						if ((await sqliteProtectedRoute(context, tx, scope.tenantId)) === "enrolled") {
							observedEnrolled();
							return runEnrolledBatch(tx, signal, updates, receiptIntent, attempt);
						}
						// B, then admission or proved absence, before the journal. Flat and graph-only
						// batches share this prefix.
						await protectedWriterBarrier(
							{ ...context, resourceType: context.descriptor.resourceType },
							tx,
							scope.tenantId,
						);
						const observed = await admitSqliteGroupGraph(context, tx, scope.tenantId);

						const admitted = attempt && (await beginWrite(tx, attempt, receiptIntent));
						const replay = admitted
							? admitted.status === "replayed"
								? admitted.receipt
								: undefined
							: await journal.lookup(tx, receiptIntent);
						if (attempt)
							receiptIntent = {
								...receiptIntent,
								payloadDigest: attempt.handle.intentDigest.slice(7),
							};
						if (replay) return Object.freeze({ status: "replayed" as const, receipt: replay });
						const batch: BatchContext = {
							...(observed.kind === "nested" && { graph: observed }),
							...(admitted?.status === "new" && { delegation: admitted }),
							tx,
							signal,
							clock: await readSqliteAuthorizationClock(tx),
							seals: [],
							expiries: [],
						};
						const receipts = await batchReceipts(batch, updates);
						for (const seal of batch.seals) {
							assertLive(signal);
							await seal();
						}
						const seal = () =>
							sealSqliteAuthorization(tx, batch.clock.milliseconds, maxLifetimeMs, batch.expiries);
						const revisions = new Map<string, AuthorityRevision>();
						for (const receipt of receipts)
							for (const revision of receipt.metadata.revisions) {
								const key = JSON.stringify([revision.domain, revision.scope]);
								const previous = revisions.get(key);
								if (previous && previous.revision !== revision.revision) unavailable();
								revisions.set(key, revision);
							}
						const metadata = captureAuthorizationDecisionMetadata({
							...present(receipts[0]).metadata,
							revisions: [...revisions.values()],
						});
						const result = {
							updates: updates.map((update) => ({
								resource: update.intent.resource,
								version: update.intent.postVersion,
							})),
						};
						assertLive(signal);
						const receipt = await finishBatch(tx, batch, receiptIntent, result, metadata, seal);
						return Object.freeze({ status: "committed" as const, receipt });
					},
					false,
					attempt !== undefined,
				);
			const captureDelete = (value: ManagedDeleteIntent) => {
				if (!managed) throw new TypeError("Managed writes are not configured");
				const captured = captureManagedDelete(value, managed.mappingDigest, authorityEpoch);
				captureIntent(scope, captured.intent, "managedDelete");
				return captured;
			};
			/**
			 * Each route keeps the digest it would have alone: the flat descriptor's mapping for a flat
			 * tenant, the enrolled mapping for an enrolled one. With both configured the intent is
			 * captured under each, and the flat parent rules wait for a flat route.
			 */
			const captureMove = (value: ManagedMoveIntent) => {
				if (!moving && !enrolledMoveDigest) throw new TypeError("Managed move is not configured");
				const enrolled = enrolledMoveDigest
					? captureManagedMoveIntent(value, enrolledMoveDigest, authorityEpoch)
					: undefined;
				const flat = moving
					? enrolled
						? captureManagedMoveIntent(value, moving.mappingDigest, authorityEpoch)
						: moving.capture(value, authorityEpoch)
					: undefined;
				const captured = present(flat ?? enrolled);
				captureIntent(scope, captured.intent, "managedMove");
				if (flat && enrolled) captureIntent(scope, enrolled.intent, "managedMove");
				return { captured, ...(flat && enrolled ? { enrolled } : {}) };
			};
			const attempts =
				attemptsConfig &&
				bindAttempts?.({
					...attemptsConfig,
					authority: {
						application: attemptsConfig.application,
						environment: environmentId,
						tenant: scope.tenantId,
						authoritySet: attemptsConfig.authoritySet,
					},
				});
			const resolveOutcome = (token: DelegatedAttemptHandle, proposed?: { intent: unknown }) =>
				resolveOpened(async () => attempts?.open(token, scope), proposed);
			const resolveOpened = async (
				open: () => Promise<Awaited<ReturnType<AgentRunInvocation["open"]>> | undefined>,
				proposed?: { intent: unknown },
				report?: (error: unknown) => void,
			): Promise<ResolvedOutcome> => {
				// Snapshot the entire proposal before opening the handle or yielding to caller code.
				const value: unknown = captureOutcomeProposal(proposed);
				const opened = await open();
				if (!opened || !delegationStore || opened.gate.epoch !== authorityEpoch)
					return { status: "unavailable" };
				const { handle, gate } = opened;
				const { profile, idempotencyKey } = handle.identity;
				let normalized: unknown;
				if (value !== null && typeof value === "object") {
					try {
						switch (profile) {
							case "protected.update":
								normalized = captureIntent(scope, value as ProtectedUpdateIntent).intent;
								break;
							case "managed.update":
								normalized = managed?.capture(value as ManagedUpdateIntent).intent;
								break;
							case "managed.updates":
								normalized = captureBatch(value as ManagedUpdateBatchIntent).updates.map(
									(update) => update.intent,
								);
								break;
							case "managed.delete":
								normalized = captureDelete(value as ManagedDeleteIntent).intent;
								break;
							case "managed.move": {
								const { captured, enrolled } = captureMove(value as ManagedMoveIntent);
								normalized = enrolled
									? { flat: captured.intent, enrolled: enrolled.intent }
									: captured.intent;
								break;
							}
						}
					} catch {
						// Invalid proposals conflict only after the journal and eligibility gates.
					}
				}
				const structural = profile === "managed.delete" || profile === "managed.move";
				try {
					return await withImmediateRetry(context.sql, (tx) =>
						withDeadline(maxLifetimeMs, async (signal) => {
							await assertProtectedConnection(tx, context.sql);
							if (!(await gate.admitted())) throw new Error("Restore epoch unavailable");

							let identityDeadline = Infinity;
							const route = await sqliteProtectedRoute(context, tx, scope.tenantId);
							if (route === "enrolled") {
								const port = protectedAdmission();
								if (
									!port ||
									port.configuration.authorityEpoch !== gate.epoch ||
									(structural && !hierarchyAuthority)
								)
									throw new HierarchyUnavailableError("epoch_mismatch");
								const prefix = await sqliteProtectedWritePrefix(
									port,
									context,
									tx,
									scope.tenantId,
									structural,
								);
								const clock = await readSqliteAuthorizationClock(tx);
								const fenced = await enrolledPrincipal(
									tx,
									port,
									prefix.graph,
									scope.actor,
									clock.evaluatedAt,
								);
								if (!fenced) return { status: "unknown" } as const;
								for (const at of fenced.local.expiryDependencies)
									identityDeadline = Math.min(identityDeadline, Date.parse(at));
							} else {
								await protectedWriterBarrier(
									{ ...context, resourceType: context.descriptor.resourceType },
									tx,
									scope.tenantId,
								);
								const graph = await admitSqliteGroupGraph(context, tx, scope.tenantId);
								if (structural && graph.kind === "nested" && graph.row)
									throw new HierarchyUnavailableError("lineage_invalid");

								if (
									(await eligibilityFence({
										executor: tx,
										tenantId: scope.tenantId,
										subjects: [scope.actor],
									})) !== true
								)
									return { status: "unknown" } as const;
							}
							const session = await delegationStore.outcomeSession(tx);
							assertLive(signal);
							const result = await resolveInSession(
								{
									...session,
									readProtectedSlot: () =>
										journal.readProtectedSlot(tx, {
											environmentId,
											scopeId: scope.tenantId,
											actorType: scope.actor.type,
											actorId: scope.actor.id,
											idempotencyKey,
										}),
								},
								handle,
								gate,
								gate.epoch,
								proposed === undefined ? undefined : { intent: normalized },
							);
							if (
								identityDeadline !== Infinity &&
								!((await session.sealInstant()) < identityDeadline)
							)
								unavailable();
							assertLive(signal);
							return result;
						}),
					);
				} catch (error) {
					if (!(error instanceof DelegatedWriteError)) report?.(error);
					return { status: "unavailable" };
				}
			};

			function withAuthorizedTransaction(
				value: ProtectedUpdateIntent,
				delegated: DelegatedWriteOptions,
				operation: (guard: ProtectedUpdateGuard) => Promise<unknown>,
			): Promise<ProtectedWriteResult>;
			function withAuthorizedTransaction(
				value: ProtectedUpdateIntent,
				operation: (guard: ProtectedUpdateGuard) => Promise<unknown>,
			): Promise<ProtectedWriteResult>;
			function withAuthorizedTransaction(
				value: ProtectedUpdateIntent,
				dispatchOrOperation:
					| DelegatedWriteOptions
					| ((guard: ProtectedUpdateGuard) => Promise<unknown>),
				operation?: (guard: ProtectedUpdateGuard) => Promise<unknown>,
			) {
				if (typeof dispatchOrOperation === "function")
					return run(value, { kind: "callback", operation: dispatchOrOperation });
				if (!dispatchOrOperation || typeof operation !== "function")
					throw new TypeError("Delegated callback and options required");
				return run(value, { kind: "callback", operation }, dispatchOrOperation);
			}

			const loadDispatchAuthority = async (tx: ImmediateSqliteTransaction) => {
				const config = writeAuthority ?? unavailable();
				const durableContext = config.loadDurableContext;
				const { tenantId } = scope;
				const { clock, access, configuration } = await loadDispatchPolicy(tx, tenantId);
				const route = await sqliteProtectedRoute(context, tx, tenantId);
				const port = route === "enrolled" ? (protectedAdmission() ?? unavailable()) : undefined;
				if (port) {
					if (port.configuration.authorityEpoch !== authorityEpoch) unavailable();
					await sqliteProtectedReadGate(port, context, tx, tenantId);
				}
				const graph = await admitSqliteGroupGraph(context, tx, tenantId);
				const expiry = new DelegatedExpiry();
				const principals = new Map<string, TenantPrincipal>();
				const principalFor = async (party: ResourceRef) => {
					const key = canonicalValueJson(party);
					const cached = principals.get(key);
					if (cached) return cached;
					let principal: TenantPrincipal | undefined;
					if (port) {
						const fenced = await enrolledPrincipal(tx, port, graph, party, clock.evaluatedAt);
						if (!fenced) return undefined;
						expiry.addInstants(fenced.local.expiryDependencies);
						expiry.addPrincipal(fenced.local.principal);
						principal = fenced.principal;
					} else {
						const identity = captureJson(await resolve({ executor: tx, tenantId, subject: party }));
						if (
							identity.authority !== "complete-local-projection" ||
							!Array.isArray(identity.expiryDependencies) ||
							identity.expiryDependencies.length > 1024
						)
							unavailable();
						for (const at of identity.expiryDependencies) expiry.add(at);
						principal = captureResolvedPrincipal(
							{ ...scope, actor: party },
							party,
							identity.principal,
						);
						if (
							!principal &&
							identity.principal.eligible !== false &&
							identity.principal.group !== true
						)
							unavailable();
						if (principal?.eligible && graph.kind === "nested") {
							expiry.addPrincipal(principal);
							principal = await bindGraphPrincipal(tx, graph, principal);
						}
					}
					if (principal?.eligible) {
						expiry.addPrincipal(principal);
						principals.set(key, principal);
					}
					return principal?.eligible ? principal : undefined;
				};
				const eligible = async (subjects: readonly ResourceRef[]) => {
					if (!port) {
						const fenced = await eligibilityFence({ executor: tx, tenantId, subjects });
						if (fenced === false) return false;
						if (fenced !== true) unavailable();
					}
					for (const subject of subjects) if (!(await principalFor(subject))) return false;
					return true;
				};
				const resolveAnchor = (ref: ResourceRef) => config.resolveAnchor(tx, tenantId, ref);
				const facts = { expiry, policy: access.policy, eligible, resolveAnchor };
				return {
					facts,
					async check(ref: ResourceRef) {
						if (ref.type !== context.descriptor.resourceType) return undefined;
						const actorPrincipal = (await eligible([scope.actor]))
							? await principalFor(scope.actor)
							: undefined;
						if (!actorPrincipal) return undefined;
						const hierarchy = hierarchyReadRuntime(access);
						const read = async (principal: TenantPrincipal) => {
							const input = {
								tenantId,
								resourceId: ref.id,
								requestingPrincipals: requestingPrincipals(principal),
								requiredEligibleSubjects: [principal.subject],
								...(hierarchy && { hierarchy }),
							};
							return readAuthorizationAccessInTransaction(context, tx, input, clock.milliseconds);
						};
						const actorSnapshot = await read(actorPrincipal);
						if (!actorSnapshot) return undefined;
						const state = actorSnapshot.evaluation;
						const ancestry = [];
						for (const ancestor of state.resource.ancestors) {
							const live = (await resolveAnchor(ancestor)) ?? unavailable();
							ancestry.push({ ...ancestor, incarnationId: live.incarnationId });
						}
						return {
							...facts,
							resource: state.resource,
							incarnationId: state.incarnationId ?? unavailable(),
							ancestry,
							loadPartyBinding: async (party: ResourceRef) => {
								const principal = await principalFor(party);
								if (!principal) return undefined;
								const loaded = principal === actorPrincipal ? actorSnapshot : await read(principal);
								if (!loaded) return undefined;
								const { storage, evaluation: snapshot } = loaded;
								const evidence = inheritedEvidence(storage);
								if (evidence) {
									if (canonicalValueJson(evidence.principal) !== canonicalValueJson(principal))
										unavailable();
									expiry.addInstants(evidence.expiryDependencies);
									const until = evidence.metadata.hierarchy.validUntil;
									if (until !== null) expiry.addInstants([until]);
								}
								for (const membership of storage.memberships)
									if (membership.expiresAt) expiry.add(membership.expiresAt.getTime());
								if (
									snapshot.incarnationId !== state.incarnationId ||
									canonicalValueJson(snapshot.resource) !== canonicalValueJson(state.resource)
								)
									unavailable();
								const binding = bindPrincipal(access, configuration, snapshot, principal);
								return (
									binding && {
										subject: principal.subject,
										principals: principal.groups ?? [],
										assignments: binding.assignments,
									}
								);
							},
							...(durableContext && {
								loadDurableContext: (loaders: readonly string[]) =>
									durableContext(tx, scope, loaders),
							}),
						};
					},
				};
			};
			/** One agent-run invocation. Internal: never part of the public scoped writer. */
			const agentRunWriter = (
				invocation: AgentRunInvocation,
				report?: (error: unknown) => void,
			) => {
				type Update = Omit<ManagedUpdateIntent, "idempotencyKey">;
				const { idempotencyKey } = invocation;
				const guardedReport =
					report && ((error: unknown) => delegationRuntime.safeReport(report, error));
				return Object.freeze({
					withManagedUpdate(update: Update): Promise<ProtectedWriteResult> {
						if (!managed) throw new TypeError("Managed writes are not configured");
						const captured = managed.capture({ ...update, idempotencyKey });
						// Reject a malformed intent here, synchronously, before any database access.
						captureIntent(scope, captured.intent, "managedUpdate", idempotencyKey);
						return run(
							captured.intent,
							{ kind: "managedUpdate", captured },
							undefined,
							invocation,
							guardedReport,
						);
					},
					/** Always proposes an intent, so a malformed original conflicts and never voids. */
					resolveOutcomeForIntent(token: DelegatedAttemptHandle, update: Update | undefined) {
						return resolveOpened(
							() => invocation.open(token),
							{ intent: update && { ...update, idempotencyKey } },
							guardedReport,
						);
					},
				});
			};
			return {
				loadDispatchAuthority,
				agentRunWriter,
				writer: Object.freeze({
					resolveOutcome,
					resolveOutcomeForIntent: (token: DelegatedAttemptHandle, intent: unknown) =>
						resolveOutcome(token, { intent }),
					withManagedMove(value: ManagedMoveIntent, delegated?: DelegatedWriteOptions) {
						const move = captureMove(value);
						return run(move.captured.intent, { kind: "managedMove", ...move }, delegated);
					},
					lookupManagedMoveReceipt(value: ManagedMoveIntent): Promise<MutationReceipt | undefined> {
						const move = captureMove(value);
						return lookupOnly(
							captureIntent(scope, move.captured.intent, "managedMove").receiptIntent,
							move.enrolled
								? captureIntent(scope, move.enrolled.intent, "managedMove").receiptIntent
								: undefined,
						);
					},
					withManagedDelete(value: ManagedDeleteIntent, delegated?: DelegatedWriteOptions) {
						const captured = captureDelete(value);
						return run(captured.intent, { kind: "managedDelete", captured }, delegated);
					},
					/** Trusted recovery only; a receipt is not authorization for the replacement incarnation. */
					lookupManagedDeleteReceipt(
						value: ManagedDeleteIntent,
					): Promise<MutationReceipt | undefined> {
						return lookupOnly(
							captureIntent(scope, captureDelete(value).intent, "managedDelete").receiptIntent,
						);
					},
					withManagedUpdates(value: ManagedUpdateBatchIntent, delegated?: DelegatedWriteOptions) {
						return runBatch(captureBatch(value), delegated);
					},
					/** Trusted recovery of the complete atomic batch; never an authorization decision. */
					lookupManagedUpdatesReceipt(value: ManagedUpdateBatchIntent) {
						return lookupOnly(captureBatch(value).receiptIntent);
					},

					withAuthorizedTransaction,
					withManagedUpdate(value: ManagedUpdateIntent, delegated?: DelegatedWriteOptions) {
						if (!managed) throw new TypeError("Managed writes are not configured");
						const captured = managed.capture(value);
						return run(captured.intent, { kind: "managedUpdate", captured }, delegated);
					},
					lookupManagedReceipt(value: ManagedUpdateIntent) {
						if (!managed) throw new TypeError("Managed writes are not configured");
						const captured = managed.capture(value);
						return lookupOnly(captureIntent(scope, captured.intent, "managedUpdate").receiptIntent);
					},
					/**
					 * Trusted server recovery, not an authorization decision or evidence that missing means
					 * aborted: a run whose COMMIT is still in flight may yet commit. The same holds for every
					 * receipt lookup of this adapter.
					 */
					lookupReceipt(value: ProtectedUpdateIntent): Promise<MutationReceipt | undefined> {
						return lookupOnly(captureIntent(scope, value).receiptIntent);
					},
				}),
			};
		},
	};
	const forScope = (value: TenantContext) => scopes.scoped(value).writer;
	/** Bind authenticated HTTP dispatch to the same SQL authority as protected writes. */
	const delegatedDispatchOptions = (): DelegatedDispatchOptions<ImmediateSqliteTransaction> => {
		if (!delegationStore || !writeAuthority || !attemptsConfig)
			throw new TypeError(
				"Delegated dispatch requires a grant store, write authority and attempt sealer",
			);
		const load = (tx: ImmediateSqliteTransaction, scope: TenantContext) =>
			scopes.scoped(scope).loadDispatchAuthority(tx);
		return {
			service: writeAuthority.service,
			adapter: delegationStore,
			protectedWriter: forScope,
			transaction: <T>(work: (tx: ImmediateSqliteTransaction) => Promise<T>) =>
				withImmediateRetry(context.sql, work),
			grantSession: delegationStore.grantSession.bind(delegationStore),
			loadPolicy: async (tx: ImmediateSqliteTransaction, scope: TenantContext) =>
				(await loadDispatchPolicy(tx, scope.tenantId)).access.policy,
			loadIssue: async (tx: ImmediateSqliteTransaction, scope: TenantContext) =>
				(await load(tx, scope)).facts,
			loadCheck: async (tx: ImmediateSqliteTransaction, scope: TenantContext, ref: ResourceRef) =>
				(await load(tx, scope)).check(ref),
			// `BEGIN IMMEDIATE` already excludes every other writer until this transaction ends.
			lockResource: async () => {},
		};
	};
	return Object.freeze({
		receiptRoute() {
			return receiptRouteToken;
		},
		forScope,
		delegatedDispatchOptions,
		/** The storage port of Sharing's agent runs facade. Requires `managed`. */
		agentRunAuthority(): {
			readonly dispatch: DelegatedDispatchOptions<ImmediateSqliteTransaction>;
			readonly resourceType: string;
			readonly authorityEpoch: string;
			admitRestoreEpoch(tenantId: string): Promise<AdmittedRestoreEpochGate | null>;
			writer(
				scope: {
					readonly tenantId: string;
					readonly actor: ResourceRef;
					readonly representedSubject: ResourceRef;
					readonly audience: string;
					readonly runId: string;
					readonly restoreEpoch: string;
					readonly invocationId: string;
				},
				onInternalError?: (error: unknown) => void,
			): {
				withManagedUpdate(
					update: Omit<ManagedUpdateIntent, "idempotencyKey">,
				): Promise<ProtectedWriteResult>;
				resolveOutcomeForIntent(
					token: DelegatedAttemptHandle,
					update: Omit<ManagedUpdateIntent, "idempotencyKey"> | undefined,
				): Promise<ResolvedOutcome>;
			};
			sealAttempt(
				scope: {
					readonly tenantId: string;
					readonly actor: ResourceRef;
					readonly representedSubject: ResourceRef;
					readonly audience: string;
					readonly runId: string;
					readonly restoreEpoch: string;
					readonly invocationId: string;
				},
				token: DelegatedAttemptHandle,
			): string | undefined;
			openAttempt(
				scope: {
					readonly tenantId: string;
					readonly actor: ResourceRef;
					readonly representedSubject: ResourceRef;
					readonly audience: string;
					readonly runId: string;
					readonly restoreEpoch: string;
					readonly invocationId: string;
				},
				handle: string,
			): DelegatedAttemptHandle | undefined;
		} {
			if (!delegationStore || !writeAuthority || !attemptsConfig || !managed)
				throw new TypeError(
					"Agent runs require a grant store, write authority, attempt sealer and managed writes",
				);
			const createRuntime: unknown = Reflect.get(delegationRuntime, "createAgentRunAttemptRuntime");
			if (typeof createRuntime !== "function")
				throw new TypeError("agentRunAuthority requires @rolebook/sharing >= 2.1.0");
			const runtime = (createRuntime as typeof delegationRuntime.createAgentRunAttemptRuntime)({
				key: attemptsConfig.key,
				source: attemptsConfig.source,
				now: attemptsConfig.now,
				application: attemptsConfig.application,
				environment: environmentId,
				authoritySet: attemptsConfig.authoritySet,
			});
			return Object.freeze({
				dispatch: delegatedDispatchOptions(),
				resourceType: context.descriptor.resourceType,
				authorityEpoch,
				admitRestoreEpoch: runtime.admitRestoreEpoch,
				writer: (
					scope: Parameters<AgentRunRuntime["forInvocation"]>[0],
					onInternalError?: (error: unknown) => void,
				) =>
					scopes
						.scoped({ tenantId: scope.tenantId, actor: scope.actor })
						.agentRunWriter(runtime.forInvocation(scope), onInternalError),
				sealAttempt: runtime.sealAttempt,
				openAttempt: runtime.openAttempt,
			});
		},
	});
}

/**
 * A COMMIT whose outcome the driver could not report (`COMMIT_OUTCOME_UNKNOWN`). An error that
 * throws when it is read is not one, so the caller passes that error on instead of the throw.
 */
function commitOutcomeUnknown(error: unknown): boolean {
	try {
		return (
			typeof error === "object" &&
			error !== null &&
			(error as { readonly code?: unknown }).code === "COMMIT_OUTCOME_UNKNOWN"
		);
	} catch {
		return false;
	}
}

async function assertProtectedConnection(
	tx: ParameterizedSqliteExecutor,
	executor: ParameterizedSqliteExecutor,
): Promise<void> {
	await assertWritableConnection(tx);
	const databases = (await tx.query("PRAGMA database_list")).rows;
	assertProtectedExecutorDatabase(executor, databases);
	if (databases.some((database) => database.name !== "main" && database.name !== "temp"))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	const settings = (
		await tx.query(
			"SELECT (SELECT timeout FROM pragma_busy_timeout) AS busy, (SELECT synchronous FROM pragma_synchronous) AS synchronous",
		)
	).rows[0];
	if (settings?.busy !== 0 || settings.synchronous !== 2)
		throw new ConsistencyUnavailableError("dependency_unavailable");
}
