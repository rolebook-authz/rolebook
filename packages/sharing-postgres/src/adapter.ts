import type { ResourceRef } from "@rolebook/core";
import type {
	GovernanceBinding,
	OwnerRef,
	SettledRecordPruner,
	SharingAdapter,
	SharingClock,
} from "@rolebook/sharing";
import { registerAdapterCapabilities } from "@rolebook/sharing/internal/transaction-runtime";
import {
	createConsistentPageRunner,
	registerHierarchyMutationEntry,
	registerHierarchyReadEntry,
	type GovernanceDirectGate,
} from "@rolebook/sharing/internal/transaction-runtime";
import { accountTableFor } from "./account-identity.js";
import { registerPostgresAuditReader } from "./audit-reader.js";
import {
	capturePostgresPageIdentity,
	type PostgresPageIdentity,
	postgresPageBackend,
} from "./consistent-page.js";
import {
	createFencedPostgresDelegationStore,
	type PostgresDelegationStore,
} from "./delegation-store.js";
import { readOnlyEligibilityOf } from "./eligibility.js";
import type {
	PostgresAuthorizationFactFence,
	PostgresEligibilityFence,
	PostgresEligibilityReader,
	PostgresInvitationRecipientFence,
} from "./eligibility.js";
import { bindPostgresGovernanceEffect } from "./governance-effect-binding.js";
import { confirmPostgresGroupGraphIntegrity } from "./group-graph-commands.js";
import { lockPostgresGraphMembership } from "./group-graph-fence.js";
import { registerGraphCorruptionConfirmation } from "./group-graph-fence.js";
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
	boundAdapter,
	capturePostgresMembership,
	registerPostgresMembership,
	refuseUnsupportedBoundRoute,
} from "./membership-bridge.js";
import { registerPostgresMutationTransactions } from "./mutation-transaction.js";
import { applyMutation, enteredMutation } from "./mutations.js";
import { supportsListingKeys } from "./page-keys.js";
import { isCheckedPgExecutor } from "./pg-executor.js";
import { getPostgresPolicyAuthority } from "./policy-store.js";
import type { PostgresPolicyFence } from "./policy-store.js";
import {
	enteredDecisionRead,
	previewEnrolled,
	listAuditEvents,
	listCandidates,
	readOwnerInventory,
	listPendingInvitations,
	countRoleUsage,
	readAccess,
	readAccessBatch,
	readInvitation,
	lookupMutationIdempotency,
	readCommandPreviewFacts,
	readMutationIdempotency,
} from "./reads.js";
import { pruneSettledRecords } from "./retention.js";
import { postgresExplicitSchema, type PostgresResourceDescriptor } from "./schema.js";
import type {
	ParameterizedSqlExecutor,
	SerializablePostgresTransaction,
	SerializableRetryOptions,
} from "./sql.js";
import { boundFlatRoute, createAdapterContext } from "./statements.js";

export {
	InvalidPostgresAuditCursorError,
	InvalidPostgresCursorError,
	PolicyStoreRowError,
	PostgresLifecycleConflictError,
	PostgresSharingRowError,
} from "./errors.js";

export interface CreatePostgresSharingAdapterOptions {
	readonly executor: ParameterizedSqlExecutor;
	readonly resource: PostgresResourceDescriptor;
	/**
	 * Expiry uses database wall-clock time by default (`clock_timestamp()`): invitation expiry on
	 * acceptance, and membership expiry in every membership read and when a grant or an acceptance
	 * meets an existing row. Pass the same clock as `createSharing` for deterministic tests.
	 */
	readonly clock?: SharingClock;
	/**
	 * Lock and verify every required tenant identity using this same transaction. Implementations
	 * normally SELECT the authoritative workspace-member rows FOR SHARE. This closes the race
	 * between an identity preflight and the resource mutation commit.
	 */
	readonly lockEligibleSubjects: PostgresEligibilityFence;
	/**
	 * Optional hook invoked at the start of `applyMutation`'s direct flat `SERIALIZABLE`
	 * transaction before any snapshot-taking query executes (for example, to acquire a table lock
	 * that conflicts with concurrent identity writes on the same connection before the transaction
	 * snapshot is taken). Not invoked on governed effects or enrolled hierarchy writers. Nested teams
	 * do not need it: `groupGraph.directory.lockMembership` runs first on every writing path.
	 */
	readonly beforeMutationSnapshot?: (input: {
		readonly executor: ParameterizedSqlExecutor;
		readonly tenantId: string;
	}) => Promise<void>;
	/**
	 * The read-only equivalent of `lockEligibleSubjects` for strict `listAccess()`/
	 * `listAccessible()` pages (ROLEBOOK-33), which read in a SERIALIZABLE READ ONLY transaction
	 * where `FOR SHARE` cannot run. It must give the same answer from the same authoritative rows,
	 * read through the supplied executor without locks or writes. The first-party fences
	 * (`createPostgresMembershipEligibilityFence`, `createPostgresLocalIdentityProjection`) carry
	 * their own equivalent; a custom `lockEligibleSubjects` without one makes every strict page
	 * `identity_evidence_missing`, never a page that skips the eligibility check.
	 */
	readonly readEligibleSubjects?: PostgresEligibilityReader;
	/**
	 * Required for email-bound invitations. It must read and lock authoritative local identity
	 * rows using this transaction; an absent fence deliberately rejects email acceptance.
	 */
	readonly lockInvitationRecipient?: PostgresInvitationRecipientFence;
	/**
	 * Required whenever a mutation carries authorization facts: mapped workspace roles, or the team
	 * memberships and team set `@rolebook/teams` attaches so a mutation authorized through a team is
	 * fenced. It runs in the mutation transaction: `true` lets the mutation proceed, `"conflict"`
	 * rolls it back and returns `conflict` so the sharing module re-authorizes, and anything else
	 * returns `identity_ineligible`.
	 */
	readonly revalidateAuthorizationFacts?: PostgresAuthorizationFactFence;
	/**
	 * Subject types that are flat group principals, such as teams. They may hold memberships but
	 * never ownership: initialization returns `group_owner` and an ownership transfer to one is
	 * rejected with `group_owner`. Defaults to `["team"]`.
	 */
	readonly groupSubjectTypes?: readonly string[];
	/**
	 * When set, every mutation fences the active policy generation and the tenant's custom-role
	 * revision inside the mutation transaction, and the adapter reports `policyFence: "enforced"`.
	 */
	readonly fencePolicy?: PostgresPolicyFence;
	/**
	 * In-transaction direct-execute gate. After idempotency replay and before any effect or
	 * idempotency write, governed commands ask whether a rule applies. `required` and any
	 * unreadable answer refuse with `governance_required`. Invitations are not asked. The same
	 * object must be the sharing attachment's gate when governance is exposed.
	 */
	readonly governanceGate?: GovernanceDirectGate;
	/** Checked executor, policy fence and identity. Object identity, shared with the attachment. */
	readonly governanceBinding?: GovernanceBinding;
	readonly serializableRetry?: SerializableRetryOptions;
	/**
	 * Identity evidence for strict `listAccess()`/`listAccessible()` pages (ROLEBOOK-33): the identity
	 * adapter object the sharing instance is created with (`source`) and the complete local
	 * projection it answers from (`resolver`, `createPostgresLocalIdentityProjection().identity`),
	 * read inside each page's transaction. Supplying it attests that `source` answers from exactly
	 * that projection. Without it, a strict page needs an identity that offers bracketed evidence
	 * (`TenantIdentityAdapter.resolvePagePrincipal`), or answers `identity_evidence_missing`.
	 */
	readonly pageIdentity?: PostgresPageIdentity;
	/**
	 * Optional nested-team profile. Only a transactional directory qualifies. When a graph row
	 * exists and this is omitted, direct-only reads and writes refuse.
	 */
	readonly groupGraph?: import("./group-graph-fence.js").PostgresGroupGraphOption;
}

export interface InitializePostgresSharingResourceInput {
	readonly tenantId: string;
	readonly resourceId: string;
	/** A group principal can never own a resource; see `OwnerRef`. */
	readonly owner: OwnerRef;
	readonly actor: ResourceRef;
	readonly occurredAt: Date;
}

export type PostgresLifecycleApplicationResult = "applied" | "not_found" | "conflict";
export type PostgresLifecycleResult =
	| "applied"
	| "already_applied"
	| "not_found"
	| "conflict"
	| "identity_ineligible";

interface PostgresLifecycleInput {
	readonly actor: ResourceRef;
	/**
	 * Subjects whose current source-tenant eligibility must be locked before the
	 * application lifecycle callback can run. The adapter always includes and
	 * deduplicates `actor`, so callers cannot accidentally omit the actor fence.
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

export interface DeletePostgresResourceInTransactionInput extends PostgresLifecycleInput {
	readonly tenantId: string;
	readonly resourceId: string;
	/**
	 * Perform the application's conditional resource deletion using this exact
	 * transaction. It must use the supplied pre-version in its own WHERE clause,
	 * return `applied` only after the row is deleted, and never catch a later
	 * PostgresLifecycleConflictError inside the lifecycle transaction.
	 */
	readonly deleteResource: (
		transaction: SerializablePostgresTransaction,
	) => Promise<PostgresLifecycleApplicationResult>;
}

export interface MovePostgresResourceInTransactionInput extends PostgresLifecycleInput {
	readonly fromTenantId: string;
	readonly toTenantId: string;
	readonly resourceId: string;
	/** Version the application mutation must write on the destination resource row. */
	readonly resultingResourceVersion: string;
	/**
	 * Perform the application's conditional resource update using this exact
	 * transaction. For a cross-tenant move it must move `(tenant, resource)` and
	 * write `resultingResourceVersion` atomically with its source-version CAS,
	 * return `applied` only after that update succeeds, and never catch a later
	 * PostgresLifecycleConflictError inside the lifecycle transaction.
	 */
	readonly moveResource: (
		transaction: SerializablePostgresTransaction,
	) => Promise<PostgresLifecycleApplicationResult>;
}

/** Result of creating the required initial ownership record for a resource. */
export type InitializePostgresSharingResourceResult =
	| "applied"
	| "already_initialized"
	| "identity_ineligible"
	| "owner_mismatch"
	| "group_owner"
	| "not_found";

export interface PostgresSharingAdapter extends SharingAdapter, SettledRecordPruner {
	/** Acquire the caller-owned SERIALIZABLE transaction required by lifecycle work. */
	withLifecycleTransaction<T>(
		operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	): Promise<T>;
	/**
	 * Atomically runs an application-owned resource deletion, the FK cascade of
	 * live sharing state, lifecycle idempotency, and the deletion audit event. It
	 * fails if any of the resource's sharing rows survive under any tenant.
	 */
	resourceDeletedInTransaction(
		transaction: SerializablePostgresTransaction,
		input: DeletePostgresResourceInTransactionInput,
	): Promise<PostgresLifecycleResult>;
	/**
	 * Atomically runs an application-owned move plus the explicit re-keying of
	 * the retained owner (the live foreign keys restrict key changes), lifecycle
	 * idempotency, sharing-revision CAS, and audit event.
	 */
	resourceMovedInTransaction(
		transaction: SerializablePostgresTransaction,
		input: MovePostgresResourceInTransactionInput,
	): Promise<PostgresLifecycleResult>;
	/**
	 * Call after inserting the concrete application resource, in the same business
	 * transaction when possible. It creates the one required owner row.
	 */
	initializeResource(
		input: InitializePostgresSharingResourceInput,
	): Promise<InitializePostgresSharingResourceResult>;
	/**
	 * Use inside the application's SERIALIZABLE resource-creation transaction to avoid an
	 * ownerless gap. Use `asSerializablePostgresTransaction()` for an ORM transaction that was
	 * explicitly opened at SERIALIZABLE isolation.
	 */
	initializeResourceInTransaction(
		executor: SerializablePostgresTransaction,
		input: InitializePostgresSharingResourceInput,
	): Promise<InitializePostgresSharingResourceResult>;
	/**
	 * Opt-in delegated authority store bound to this adapter's explicit PostgreSQL schema and
	 * delegation table prefix (`resource.delegation`). Present only when `resource.delegation` is
	 * configured. Open sessions inside a registered SERIALIZABLE transaction such as
	 * `withLifecycleTransaction()` or `withSerializableRetry()`.
	 */
	readonly delegation?: PostgresDelegationStore;
	readonly decisionEvents?: import("@rolebook/sharing").DecisionEventStore;
}

/**
 * PostgreSQL implementation of the core SharingAdapter contract.  Every live
 * lookup includes the tenant id, and all mutations lock the concrete resource
 * row under SERIALIZABLE isolation before changing sharing state.
 */
export function createPostgresSharingAdapter(
	options: CreatePostgresSharingAdapterOptions,
): PostgresSharingAdapter {
	const captured = capturePostgresMembership(options);
	const pageIdentity = capturePostgresPageIdentity(options.pageIdentity);
	const context = createAdapterContext(options, accountTableFor(pageIdentity?.source));
	const delegation = options.resource.delegation
		? createFencedPostgresDelegationStore(
				{
					executor: options.executor,
					tablePrefix: options.resource.delegation.tablePrefix,
					schema:
						options.resource.delegation.schema ??
						postgresExplicitSchema(options.resource, "delegation"),
				},
				(tx) => lockPostgresGraphMembership(context, tx),
			)
		: undefined;
	if (options.governanceBinding) {
		if (options.governanceBinding.executor !== options.executor)
			throw new TypeError("governance binding executor does not match the sharing adapter");
		if (options.governanceBinding.policyFence !== options.fencePolicy)
			throw new TypeError("governance binding policy fence does not match the sharing adapter");
		bindPostgresGovernanceEffect(options.governanceBinding, context);
	}
	const adapter: PostgresSharingAdapter = {
		runConsistentPage: createConsistentPageRunner(postgresPageBackend(context, pageIdentity)),
		readAccess: (input) => readAccess(context, input),
		countRoleUsage: (input) => countRoleUsage(context, input),
		readAccessBatch: (input) => readAccessBatch(context, input),
		readInvitation: (input) => readInvitation(context, input),
		listPendingInvitations: (input) => listPendingInvitations(context, input),
		listAuditEvents: (input) => listAuditEvents(context, input),
		readMutationIdempotency: (input) => readMutationIdempotency(context, input),
		lookupMutationIdempotency: (input) => lookupMutationIdempotency(context, input),
		readCommandPreviewFacts: (input) => readCommandPreviewFacts(context, input),
		applyMutation: (input) => applyMutation(context, input),
		readOwnerInventory: (input) => readOwnerInventory(context, input),
		listCandidates: (input) => listCandidates(context, input),
		withLifecycleTransaction: (operation) => withLifecycleTransaction(context, operation),
		resourceDeletedInTransaction: (transaction, input) =>
			resourceDeletedInTransaction(context, transaction, input),
		resourceMovedInTransaction: (transaction, input) =>
			resourceMovedInTransaction(context, transaction, input),

		async resourceDeleted(_input) {
			// Deleting the application row outside the caller-owned lifecycle callback
			// cannot be composed safely with application work.
			return "unsupported";
		},

		async resourceMoved(_input) {
			// A move cannot be honest without the caller's concrete application UPDATE.
			// Use resourceMovedInTransaction inside withLifecycleTransaction instead.
			return "unsupported";
		},

		initializeResource: (input) => initializeResource(context, input),
		initializeResourceInTransaction: (transaction, input) =>
			initializeResourceInTransaction(context, transaction, input),
		async pruneSettledRecords(input) {
			refuseUnsupportedBoundRoute(context);
			return pruneSettledRecords(context, input);
		},
		...(options.fencePolicy ? { policyFence: "enforced" as const } : {}),
		...(options.governanceGate ? { governanceGate: options.governanceGate } : {}),
		...(options.governanceBinding ? { governanceBinding: options.governanceBinding } : {}),
		...(delegation ? { delegation, decisionEvents: delegation.decisionEvents } : {}),
	};
	const graphIntegrity = options.groupGraph?.integrity;
	const controlTables = context.writerBarrier;
	if (graphIntegrity !== undefined && options.groupGraph && controlTables) {
		const graph = options.groupGraph;
		const integrity = graphIntegrity;
		registerGraphCorruptionConfirmation(context.options, async (tenantId, starts) => {
			await confirmPostgresGroupGraphIntegrity(
				{
					executor: context.sql,
					tables: controlTables,
					...(context.tenantSqlType ? { tenantSqlType: context.tenantSqlType } : {}),
					teamType: graph.teamType,
					identityStability: graph.identityStability,
					integrity,
					...(options.serializableRetry ? { serializableRetry: options.serializableRetry } : {}),
				},
				{ tenantId, starts },
			);
		});
	}
	registerAdapterCapabilities(adapter, {
		requiresEligibleUserInvitation: context.accountTable !== undefined,
		checkedQueryExecutor: isCheckedPgExecutor(context.sql),
		pageIdentitySource: pageIdentity?.source,
		readEligibleSubjectsCallable:
			typeof (
				context.options.readEligibleSubjects ??
				readOnlyEligibilityOf(context.options.lockEligibleSubjects)
			) === "function",
		invitationRecipientFence: typeof context.options.lockInvitationRecipient === "function",
		policyFence: typeof context.options.fencePolicy === "function",
		listingKeyColumns: supportsListingKeys(context),
		// Older Sharing versions only recognize the original text profile.
		textKeyColumns: context.tenantSqlType === "text" && context.resourceSqlType === "text",
		matchesPolicyStoreExecutor(store) {
			try {
				return getPostgresPolicyAuthority(store).executor === context.sql;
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
	// Unconditional routing capability: every first-party adapter is entered enrollment-first, so
	// an enrolled tenant is HIERARCHY_UNAVAILABLE before generic identity even without the internal
	// inherited-read configuration.
	registerHierarchyReadEntry(adapter, {
		read: (input) =>
			boundAdapter(context)
				? boundFlatRoute(context, input.tenantId, false)
				: enteredDecisionRead(context, input),
		async previewEnrolled(tenantId) {
			if (!boundAdapter(context)) return previewEnrolled(context, tenantId);
			await boundFlatRoute(context, tenantId, false);
			return false;
		},
		// sharing.inheritance/1: a Sharing instance claims this storage as inheriting or flat.
		storageClaimable: (kind) => storageClaimable(context.options, kind),
		claimStorage: (kind) => claimStorage(context.options, kind),
		storageToken: () => storageToken(context.options),
	});
	// W3: the unconditional first-party mutation sentinel (raw actor, before any generic gate).
	registerPostgresMutationTransactions(adapter, context);
	registerPostgresAuditReader(adapter, context);
	registerHierarchyMutationEntry(adapter, {
		mutate: (input) =>
			boundAdapter(context)
				? boundFlatRoute(context, input.tenantId, true, input.hooks)
				: enteredMutation(context, input),
	});
	Object.freeze(adapter);
	registerPostgresMembership(adapter, context, captured);
	return adapter;
}

const adapterAuthorities = new WeakMap<
	PostgresSharingAdapter,
	ReturnType<typeof createAdapterContext>
>();
/** Internal provenance bridge; does not accept a structurally similar adapter. */
export function getPostgresAdapterAuthority(
	adapter: PostgresSharingAdapter,
): ReturnType<typeof createAdapterContext> {
	const context = adapterAuthorities.get(adapter);
	if (!context) throw new TypeError("Expected the original PostgreSQL sharing adapter");
	return context;
}
