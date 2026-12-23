import type { ResourceRef } from "@rolebook/core";
import type {
	AuditEventPage,
	GovernanceBinding,
	OwnerRef,
	SettledRecordPruner,
	SharingAdapter,
	SharingClock,
	SharingInvitation,
} from "@rolebook/sharing";
import { registerAdapterCapabilities } from "@rolebook/sharing/internal/transaction-runtime";
import {
	createConsistentPageRunner,
	registerHierarchyMutationEntry,
	registerHierarchyReadEntry,
	type GovernanceDirectGate,
} from "@rolebook/sharing/internal/transaction-runtime";
import { registerSqliteAuditReader } from "./audit-reader.js";
import { isBunSqliteQueryExecutor } from "./bun-query-executor.js";
import {
	captureSqlitePageIdentity,
	type SqlitePageIdentity,
	sqlitePageBackend,
} from "./consistent-page.js";
import { createSqliteDelegationStore, type SqliteDelegationStore } from "./delegation-store.js";
import { eligibilityEvidenceOf } from "./eligibility.js";
import type {
	SqliteAuthorizationFactFence,
	SqliteEligibilityFence,
	SqliteEligibilityReader,
	SqliteInvitationRecipientFence,
} from "./eligibility.js";
import { bindSqliteGovernanceEffect } from "./governance-effect-binding.js";
import { confirmSqliteGroupGraphIntegrity } from "./group-graph-commands.js";
import { registerGraphCorruptionConfirmation } from "./group-graph-fence.js";
import { sqliteTenantEnrolled } from "./hierarchy-reads.js";
import {
	claimStorage,
	registerStorageClaim,
	storageClaimable,
	storageToken,
} from "./inherited-flat-refusal.js";
import {
	initializeResource,
	initializeResourceInTransaction,
	resourceDeletedInTransaction,
	resourceMovedInTransaction,
	withLifecycleTransaction,
} from "./lifecycle.js";
import {
	captureSqliteBridgeInputs,
	registerSqliteMembershipBridge,
	refuseUnsupportedBoundRoute,
	isBoundAdapter,
	requireBoundInvocation,
	assertBoundFlatGraph,
} from "./membership-bridge.js";
import { registerSqliteMutationTransactions } from "./mutation-transaction.js";
import {
	applyMutation,
	enteredMutation,
	readGatedIdempotency,
	routeMutation,
} from "./mutations.js";
import { getSqlitePolicyAuthority } from "./policy-store.js";
import type { SqlitePolicyFence } from "./policy-store.js";
import {
	enteredDecisionRead,
	previewEnrolled,
	listAuditEvents,
	listCandidates,
	ownerInventorySupported,
	readOwnerInventory,
	listPendingInvitations,
	lookupMutationIdempotency,
	countRoleUsage,
	readCommandPreviewFacts,
	readAccess,
	readAccessBatch,
	readInvitation,
} from "./reads.js";
import { pruneSettledRecords } from "./retention.js";
import type { SqliteResourceDescriptor } from "./schema.js";
import { withDeferredRetry } from "./sql.js";
import type {
	ImmediateRetryOptions,
	ImmediateSqliteTransaction,
	ParameterizedSqliteExecutor,
} from "./sql.js";
import { type SqliteAdapterContext, createAdapterContext } from "./statements.js";

export {
	InvalidSqliteAuditCursorError,
	InvalidSqliteCursorError,
	PolicyStoreRowError,
	SqliteForeignKeysDisabledError,
	SqliteJournalModeError,
	SqliteLifecycleConflictError,
	SqliteSharingRowError,
} from "./errors.js";

export interface CreateSqliteSharingAdapterOptions {
	readonly executor: ParameterizedSqliteExecutor;
	readonly resource: SqliteResourceDescriptor;
	/**
	 * Invitation expiry uses the database clock by default, and membership expiry the process
	 * clock. Override alongside createSharing for deterministic tests: both then use this clock.
	 */
	readonly clock?: SharingClock;
	/**
	 * Verify every required tenant identity using this same transaction, normally by reading the
	 * authoritative workspace-member rows. Mutations run it under the write lock, which closes the
	 * race between an identity preflight and the resource mutation commit.
	 */
	readonly lockEligibleSubjects: SqliteEligibilityFence;
	/**
	 * The strict-page evidence of `lockEligibleSubjects` for `listAccess()`/`listAccessible()`
	 * (ROLEBOOK-33): the same authority's answer read through the page's read-only data lease,
	 * judged at the page's `evaluatedAt`, with every expiry it depends on. The first-party fences
	 * (`createSqliteMembershipEligibilityFence`, `createSqliteLocalIdentityProjection`) carry their
	 * own; a custom `lockEligibleSubjects` without one makes every strict page
	 * `identity_evidence_missing` — a boolean answer does not show what time it depends on.
	 */
	readonly readEligibleSubjects?: SqliteEligibilityReader;
	/**
	 * Required for email-bound invitations. It must read authoritative local identity rows using
	 * this transaction; an absent fence deliberately rejects email acceptance.
	 */
	readonly lockInvitationRecipient?: SqliteInvitationRecipientFence;
	/**
	 * Required whenever a mutation carries authorization facts: mapped workspace roles, or the team
	 * memberships and team set `@rolebook/teams` attaches so a mutation authorized through a team is
	 * fenced. It runs under the write lock: `true` lets the mutation proceed, `"conflict"` rolls it
	 * back and returns `conflict` so the sharing module re-authorizes, and anything else returns
	 * `identity_ineligible`.
	 */
	readonly revalidateAuthorizationFacts?: SqliteAuthorizationFactFence;
	/**
	 * Subject types that are flat group principals, such as teams. They may hold memberships but
	 * never ownership: initialization returns `group_owner` and an ownership transfer to one is
	 * rejected with `group_owner`. Defaults to `["team"]`.
	 */
	readonly groupSubjectTypes?: readonly string[];
	/** Bounds the `SQLITE_BUSY` retries of every transaction the adapter opens. */
	readonly busyRetry?: ImmediateRetryOptions;
	/**
	 * When set, every mutation fences the active policy generation and the tenant's custom-role
	 * revision inside the mutation transaction, and the adapter reports `policyFence: "enforced"`.
	 */
	readonly fencePolicy?: SqlitePolicyFence;
	/**
	 * In-transaction direct-execute gate. After idempotency replay and before any effect or
	 * idempotency write, governed commands ask whether a rule applies. `required` and any
	 * unreadable answer refuse with `governance_required`. Invitations are not asked. The same
	 * object must be the sharing attachment's gate when governance is exposed.
	 */
	readonly governanceGate?: GovernanceDirectGate;
	/** Checked executor, policy fence and identity. Object identity, shared with the attachment. */
	readonly governanceBinding?: GovernanceBinding;
	/**
	 * Identity evidence for strict `listAccess()`/`listAccessible()` pages (ROLEBOOK-33): the identity
	 * adapter object the sharing instance is created with (`source`) and the complete local
	 * projection it answers from (`resolver`, `createSqliteLocalIdentityProjection().identity`), read
	 * inside each page's transaction. Supplying it attests that `source` answers from exactly that
	 * projection. Without it, a strict page needs an identity that offers bracketed evidence
	 * (`TenantIdentityAdapter.resolvePagePrincipal`), or answers `identity_evidence_missing`.
	 * Strict pages also need the worker query executor (`createBunSqliteQueryExecutor`).
	 */
	readonly pageIdentity?: SqlitePageIdentity;
	/**
	 * Optional nested-team profile. Only a transactional directory qualifies. When a graph row
	 * exists and this is omitted, direct-only reads and writes refuse. SQLite has no SQL roles;
	 * graph activation requires exclusive deployment authority.
	 */
	readonly groupGraph?: import("./group-graph-fence.js").SqliteGroupGraphOption;
}

export interface InitializeSqliteSharingResourceInput {
	readonly tenantId: string;
	readonly resourceId: string;
	/** A group principal can never own a resource; see `OwnerRef`. */
	readonly owner: OwnerRef;
	readonly actor: ResourceRef;
	readonly occurredAt: Date;
}

export type SqliteLifecycleApplicationResult = "applied" | "not_found" | "conflict";
export type SqliteLifecycleResult =
	| "applied"
	| "already_applied"
	| "not_found"
	| "conflict"
	| "identity_ineligible";

interface SqliteLifecycleInput {
	readonly actor: ResourceRef;
	/**
	 * Subjects whose current source-tenant eligibility must be verified before the application
	 * lifecycle callback can run. The adapter always includes and deduplicates `actor`, so callers
	 * cannot accidentally omit the actor fence.
	 */
	readonly requiredEligibleSubjects: readonly ResourceRef[];
	readonly idempotencyKey: string;
	/** Stable digest for this lifecycle command; reusing the key for another command conflicts. */
	readonly idempotencyFingerprint: string;
	readonly occurredAt: Date;
	/** Version read from the authoritative resource before the application mutation. */
	readonly expectedResourceVersion: string;
	/** Sharing revision read with the authoritative resource before the application mutation. */
	readonly expectedSharingRevision: string;
}

export interface DeleteSqliteResourceInTransactionInput extends SqliteLifecycleInput {
	readonly tenantId: string;
	readonly resourceId: string;
	/**
	 * Perform the application's conditional resource deletion using this exact transaction. It
	 * must use the supplied pre-version in its own WHERE clause, return `applied` only after the
	 * row is deleted, and never catch a later SqliteLifecycleConflictError inside the lifecycle
	 * transaction.
	 */
	readonly deleteResource: (
		transaction: ImmediateSqliteTransaction,
	) => Promise<SqliteLifecycleApplicationResult>;
}

export interface MoveSqliteResourceInTransactionInput extends SqliteLifecycleInput {
	readonly fromTenantId: string;
	readonly toTenantId: string;
	readonly resourceId: string;
	/** Version the application mutation must write on the destination resource row. */
	readonly resultingResourceVersion: string;
	/**
	 * Perform the application's conditional resource update using this exact transaction. For a
	 * cross-tenant move it must move `(tenant, resource)` and write `resultingResourceVersion`
	 * atomically with its source-version CAS, return `applied` only after that update succeeds,
	 * and never catch a later SqliteLifecycleConflictError inside the lifecycle transaction.
	 */
	readonly moveResource: (
		transaction: ImmediateSqliteTransaction,
	) => Promise<SqliteLifecycleApplicationResult>;
}

/** Result of creating the required initial ownership record for a resource. */
export type InitializeSqliteSharingResourceResult =
	| "applied"
	| "already_initialized"
	| "identity_ineligible"
	| "owner_mismatch"
	| "group_owner"
	| "not_found";

type ListAuditEventsInput = Parameters<SharingAdapter["listAuditEvents"]>[0];
type ListPendingInvitationsInput = Parameters<SharingAdapter["listPendingInvitations"]>[0];

export interface SqliteSharingAdapter extends SharingAdapter, SettledRecordPruner {
	/**
	 * Without `incarnationId` the answer is always a page. With one, it is `undefined` when that
	 * incarnation is not the key's live one or the key has no live owner.
	 */
	listAuditEvents(
		input: ListAuditEventsInput & { readonly incarnationId?: undefined },
	): Promise<AuditEventPage>;
	listAuditEvents(input: ListAuditEventsInput): Promise<AuditEventPage | undefined>;
	/**
	 * An unbounded read without `incarnationId` always returns a list. With one, it is `undefined` when that
	 * incarnation is not the key's live one or the key has no live owner.
	 */
	listPendingInvitations(
		input: ListPendingInvitationsInput & {
			readonly incarnationId?: undefined;
			readonly bounded?: undefined;
		},
	): Promise<readonly SharingInvitation[]>;
	listPendingInvitations(
		input: ListPendingInvitationsInput,
	): Promise<readonly SharingInvitation[] | undefined>;
	/** Acquire the caller-owned `BEGIN IMMEDIATE` transaction required by lifecycle work. */
	withLifecycleTransaction<T>(
		operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
	): Promise<T>;
	/**
	 * Atomically runs an application-owned resource deletion, the FK cascade of live sharing
	 * state, lifecycle idempotency, and the deletion audit event.
	 */
	resourceDeletedInTransaction(
		transaction: ImmediateSqliteTransaction,
		input: DeleteSqliteResourceInTransactionInput,
	): Promise<SqliteLifecycleResult>;
	/**
	 * Atomically runs an application-owned move plus the composite-FK update cascade, lifecycle
	 * idempotency, sharing-revision CAS, and audit event.
	 */
	resourceMovedInTransaction(
		transaction: ImmediateSqliteTransaction,
		input: MoveSqliteResourceInTransactionInput,
	): Promise<SqliteLifecycleResult>;
	/**
	 * Call after inserting the concrete application resource, in the same business transaction
	 * when possible. It creates the one required owner row.
	 */
	initializeResource(
		input: InitializeSqliteSharingResourceInput,
	): Promise<InitializeSqliteSharingResourceResult>;
	/**
	 * Use inside the application's `BEGIN IMMEDIATE` resource-creation transaction to avoid an
	 * ownerless gap. Use `asImmediateSqliteTransaction()` for a driver transaction that was
	 * explicitly opened with `BEGIN IMMEDIATE`.
	 */
	initializeResourceInTransaction(
		executor: ImmediateSqliteTransaction,
		input: InitializeSqliteSharingResourceInput,
	): Promise<InitializeSqliteSharingResourceResult>;
	/**
	 * Opt-in delegated authority store bound to this adapter's delegation table prefix
	 * (`resource.delegation`). Present only when `resource.delegation` is configured. Open
	 * sessions inside a registered `BEGIN IMMEDIATE` transaction such as
	 * `withLifecycleTransaction()` or `withImmediateRetry()`.
	 */
	readonly delegation?: SqliteDelegationStore;
	readonly decisionEvents?: import("@rolebook/sharing").DecisionEventStore;
}

/**
 * SQLite implementation of the core SharingAdapter contract. Every live lookup includes the
 * tenant id, and every mutation runs in `BEGIN IMMEDIATE`, holding the database write lock while
 * it checks the resource revision and identity fences and changes sharing state.
 */
export function createSqliteSharingAdapter(
	options: CreateSqliteSharingAdapterOptions,
): SqliteSharingAdapter {
	const captured = captureSqliteBridgeInputs(options);
	const pageIdentity = captureSqlitePageIdentity(options.pageIdentity);
	const context = createAdapterContext(options);
	const delegation = options.resource.delegation
		? createSqliteDelegationStore({
				executor: options.executor,
				tablePrefix: options.resource.delegation.tablePrefix,
			})
		: undefined;
	if (options.governanceBinding) {
		if (options.governanceBinding.executor !== options.executor)
			throw new TypeError("governance binding executor does not match the sharing adapter");
		if (options.governanceBinding.policyFence !== options.fencePolicy)
			throw new TypeError("governance binding policy fence does not match the sharing adapter");
		bindSqliteGovernanceEffect(options.governanceBinding, context);
	}
	const adapter: SqliteSharingAdapter = {
		runConsistentPage: createConsistentPageRunner(sqlitePageBackend(context, pageIdentity)),
		readAccess: (input) => readAccess(context, input),
		countRoleUsage: (input) => countRoleUsage(context, input),
		readAccessBatch: (input) => readAccessBatch(context, input),
		readInvitation: (input) => readInvitation(context, input),
		// The overloads only narrow the answer for a caller that passes no incarnation.
		listPendingInvitations: ((input: ListPendingInvitationsInput) =>
			listPendingInvitations(context, input)) as SqliteSharingAdapter["listPendingInvitations"],
		listAuditEvents: ((input: ListAuditEventsInput) =>
			listAuditEvents(context, input)) as SqliteSharingAdapter["listAuditEvents"],
		readMutationIdempotency: (input) => readGatedIdempotency(context, input),
		lookupMutationIdempotency: (input) => lookupMutationIdempotency(context, input),
		readCommandPreviewFacts: (input) => readCommandPreviewFacts(context, input),
		applyMutation: (input) => applyMutation(context, input),
		// Omitted under a Sharing peer without owner inventory, which then reports the
		// capability as missing instead of this adapter answering.
		...(ownerInventorySupported
			? {
					readOwnerInventory: (input: Parameters<typeof readOwnerInventory>[1]) =>
						readOwnerInventory(context, input),
				}
			: {}),
		listCandidates: (input) => listCandidates(context, input),
		withLifecycleTransaction: (operation) => withLifecycleTransaction(context, operation),
		resourceDeletedInTransaction: (transaction, input) =>
			resourceDeletedInTransaction(context, transaction, input),
		resourceMovedInTransaction: (transaction, input) =>
			resourceMovedInTransaction(context, transaction, input),

		async resourceDeleted(_input) {
			// Deleting the application row outside the caller-owned lifecycle callback cannot be
			// composed safely with application work.
			return "unsupported";
		},

		async resourceMoved(_input) {
			// A move cannot be honest without the caller's concrete application UPDATE. Use
			// resourceMovedInTransaction inside withLifecycleTransaction instead.
			return "unsupported";
		},

		initializeResource: (input) => initializeResource(context, input),
		initializeResourceInTransaction: (transaction, input) =>
			initializeResourceInTransaction(context, transaction, input),
		pruneSettledRecords: async (input) => {
			refuseUnsupportedBoundRoute(context, "pruneSettledRecords");
			return pruneSettledRecords(context, input);
		},
		...(options.fencePolicy ? { policyFence: "enforced" as const } : {}),
		...(options.governanceGate ? { governanceGate: options.governanceGate } : {}),
		...(options.governanceBinding ? { governanceBinding: options.governanceBinding } : {}),
		...(delegation ? { delegation, decisionEvents: delegation.decisionEvents } : {}),
	};
	const graphIntegrity = options.groupGraph?.integrity;
	if (graphIntegrity !== undefined && options.groupGraph && context.writerBarrier) {
		const graph = options.groupGraph;
		const integrity = graphIntegrity;
		registerGraphCorruptionConfirmation(context.options, async (tenantId, starts) => {
			await confirmSqliteGroupGraphIntegrity(
				{
					executor: context.sql,
					tables: context.writerBarrier,
					teamType: graph.teamType,
					identityStability: graph.identityStability,
					integrity,
				},
				{ tenantId, starts },
			);
		});
	}
	// SQLite migrations verify TEXT keys and their collation. Older Sharing versions
	// inspect textKeyColumns, so supply the same evidence under both field names.
	const listingKeyColumns = context.tenantColumn.toLowerCase() !== context.idColumn.toLowerCase();
	registerAdapterCapabilities(adapter, {
		checkedQueryExecutor: isBunSqliteQueryExecutor(context.sql),
		pageIdentitySource: pageIdentity?.source,
		readEligibleSubjectsCallable:
			typeof (
				context.options.readEligibleSubjects ??
				eligibilityEvidenceOf(context.options.lockEligibleSubjects)
			) === "function",
		invitationRecipientFence: typeof context.options.lockInvitationRecipient === "function",
		policyFence: typeof context.options.fencePolicy === "function",
		listingKeyColumns,
		textKeyColumns: listingKeyColumns,
		matchesPolicyStoreExecutor(store) {
			try {
				return getSqlitePolicyAuthority(store)?.executor === context.sql;
			} catch {
				return false;
			}
		},
	});
	adapterAuthorities.set(adapter, context);
	registerStorageClaim(context.options, context.sql, {
		resourceTable: context.resourceTable,
		sharingTablePrefix: context.descriptor.sharingTablePrefix,
	});
	// Unconditional routing capability (see the PostgreSQL twin): an enrolled tenant is
	// HIERARCHY_UNAVAILABLE before generic identity even without the internal read configuration.
	// Sharing calls these routing sentinels even for flat runtimes. Bound calls prove
	// absence in a short snapshot, then repeat admission in the owning transaction.
	const flatRoute = async (tenantId: string) => {
		requireBoundInvocation(context);
		await withDeferredRetry(
			context.sql,
			async (tx) => {
				if (await sqliteTenantEnrolled(context, tx, tenantId))
					refuseUnsupportedBoundRoute(context, "enrolled");
				await assertBoundFlatGraph(context, tx, tenantId);
			},
			context.options.busyRetry,
		);
		return { kind: "flat" as const };
	};
	registerHierarchyReadEntry(adapter, {
		read: (input) =>
			isBoundAdapter(context) ? flatRoute(input.tenantId) : enteredDecisionRead(context, input),
		previewEnrolled: async (tenantId) => {
			if (!isBoundAdapter(context)) return previewEnrolled(context, tenantId);
			await flatRoute(tenantId);
			return false;
		},
		// sharing.inheritance/1: a Sharing instance claims this storage as inheriting or flat.
		storageClaimable: (kind) => storageClaimable(context.options, kind),
		claimStorage: (kind) => claimStorage(context.options, kind),
		storageToken: () => storageToken(context.options),
	});
	registerSqliteMutationTransactions(adapter, context);
	registerSqliteAuditReader(adapter, context);
	// W3: the unconditional first-party mutation sentinel (raw actor, before any generic gate).
	registerHierarchyMutationEntry(adapter, {
		mutate: (input) =>
			isBoundAdapter(context) ? routeMutation(context, input) : enteredMutation(context, input),
	});
	Object.freeze(adapter);
	registerSqliteMembershipBridge(adapter, context, captured);
	return adapter;
}

const adapterAuthorities = new WeakMap<SqliteSharingAdapter, SqliteAdapterContext>();
/** Internal original-instance authority binding. */
export function getSqliteAdapterAuthority(
	adapter: SqliteSharingAdapter,
): SqliteAdapterContext | undefined {
	return adapterAuthorities.get(adapter);
}
