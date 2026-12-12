import type { RolebookPolicy } from "@rolebook/core";
import { createAuthorizer } from "@rolebook/core";
import { authorize, principalFor, type SharingAccess } from "./access.js";
import { auditHistory } from "./audit.js";
import { preflightCapabilities, type SharingCoreCapability } from "./capabilities.js";
import { previewCommand, type SharingCommandPreviewResult } from "./command-preview.js";
import { malformedContext, ownDataRecord, parseRecipientSubject } from "./commands.js";
import type { ConsistentPage } from "./consistent-page-types.js";
import { captureKeySelection } from "./consistent-page.js";
import { type CursorSealers, createCursorSealers } from "./cursors.js";
import { defineSharing } from "./define.js";
import { describeAccess } from "./describe.js";
import {
	execute,
	jitteredMutationBackoffMs,
	lookupExecution,
	type MutationExecution,
	timerWait,
} from "./execution.js";
import { inheritedInvitationOptIn } from "./governance-invitations.js";
import {
	assertGovernanceAttachment,
	createGovernedSharing,
	type GovernanceAttachment,
	type GovernedSharing,
} from "./governance.js";
import { claimDefinitionStorage } from "./hierarchy-runtime.js";
import type {
	InspectionAuditSink,
	InspectionLimiter,
	InspectionResult,
} from "./inspection-types.js";
import { captureInspectionOptions, explainInspection, type InspectionState } from "./inspection.js";
import { listAccess, listAccessEvidence, listAccessible, withAuthorizedKeys } from "./listing.js";
import {
	type MutationTransactionHooks,
	mutationTransactionAdapter,
	registerMutationTransactionPort,
} from "./mutation-transaction.js";
import { createMutationPreparation } from "./mutations.js";
import { permissions } from "./permissions.js";
import {
	createSharingDiagnosticsRecorder,
	disabledSharingDiagnostics,
	type SharingDiagnosticsOptions,
	type SharingDiagnosticsRecorder,
	type SharingDiagnosticsSource,
	type SharingOperationName,
} from "./sharing-diagnostics.js";
import {
	listSubjectAccess,
	type SubjectAccessPage,
	type SubjectAccessQuery,
} from "./subject-access.js";
import { randomIdGenerator, systemClock } from "./tokens.js";
import { getVersionedTransactionRuntime } from "./transaction-runtime-registry.js";
import type {
	AccessDescriptionResult,
	AccessiblePage,
	AccessPage,
	ActionFor,
	AuditHistoryResult,
	InvitationTokenProtector,
	ResourceKey,
	ResourcePermissionsResult,
	ResourceSharing,
	ResourceType,
	RoleFor,
	SharingAdapter,
	SharingClock,
	SharingCommand,
	SharingDecision,
	SharingDefinition,
	SharingExecutionLookupResult,
	SharingIdGenerator,
	SharingMutationResult,
	SharingResourceConfigurations,
	TenantContext,
	TenantIdentityAdapter,
	TenantSharing,
} from "./types.js";

import {
	captureDecisionAudit,
	auditedAuthorization,
	type DecisionAuditOptions,
	type DecisionAudit,
} from "./decision-audit.js";
const DEFAULT_INVITATION_TTL = 30 * 24 * 60 * 60 * 1_000;

export interface CreateSharingOptions<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> {
	readonly requireCapabilities?: readonly SharingCoreCapability[];
	readonly definition: SharingDefinition<RolebookPolicy<string, string>, TResources>;
	readonly identity: TenantIdentityAdapter;
	readonly invitationTokens: InvitationTokenProtector;
	readonly clock?: SharingClock;
	readonly ids?: SharingIdGenerator;
	readonly decisionAudit?: DecisionAuditOptions;
	/** Re-runs after a revision conflict, excluding the first attempt. Defaults to 3; at most 10. */
	readonly mutationRetries?: number;
	/**
	 * Milliseconds to pause before retry `retry` (1 for the first retry), from 0 to 1000. Defaults
	 * to capped exponential backoff with full jitter; return 0 to retry immediately.
	 */
	readonly mutationBackoffMs?: (retry: number) => number;
	/** Performs a positive backoff pause. Defaults to a timer; inject one for deterministic tests. */
	readonly mutationWait?: (milliseconds: number) => Promise<void>;
	readonly maxInvitationTtlMs?: number;
	/**
	 * Secret key that seals `listAccessible()` and `auditHistory()` cursors (AES-256-GCM, each kind
	 * under its own derived key): `generateListingCursorKey()` output, used as its UTF-8 bytes, or
	 * at least 32 random bytes as a `Uint8Array`. Pass an ordered list to rotate: the first key
	 * seals and every key opens. When omitted, each `createSharing` instance generates its own
	 * random key, so a cursor is valid only within the instance that issued it; configure one
	 * shared key for paging across processes, instances, or restarts.
	 */
	readonly listingCursorKey?: string | Uint8Array | readonly (string | Uint8Array)[];
	/**
	 * Enables `TenantSharing.explain`. Omit to leave current-state inspection disabled. When set,
	 * both hooks must be callable or construction throws. `limiter.acquire` applies the host's
	 * tenant and actor rate limits; `audit.append` durably records each authorized attempt before
	 * any detail is returned.
	 */
	readonly inspection?: {
		readonly audit: InspectionAuditSink;
		readonly limiter: InspectionLimiter;
	};
	/**
	 * Optional factory-local operational diagnostics, captured once at construction: redacted
	 * counts for `diagnostics()` and, when `observe` is set, one bounded asynchronous observer.
	 * Omit to leave every operation exactly as without diagnostics. Never an authorization input.
	 */
	readonly diagnostics?: SharingDiagnosticsOptions | undefined;
	/**
	 * Exposes `forTenant().governance` when every resource adapter carries this gate and binding
	 * by object identity. `requestTtlMs` is the request lifetime added to the authority clock.
	 * Omit it and the façade stays off; a gate on the adapter still refuses governed direct commands.
	 */
	readonly governance?: GovernanceAttachment;
}

/** `createSharing()`'s instance: `ResourceSharing` plus its factory-local diagnostics snapshot. */
export interface ResourceSharingWithDiagnostics<TResources extends SharingResourceConfigurations>
	extends ResourceSharing<TResources>, SharingDiagnosticsSource {
	readonly decisionAuditMetrics?: { readonly errorCount: number };
}

/** Options captured once per instance and shared by every runtime, including across a version swap. */
export interface SharingShared {
	readonly decisionAudit?: DecisionAudit;
	readonly callbacks: SharingAccess["callbacks"];
	readonly cursors: CursorSealers;
	readonly clock: SharingClock;
	readonly ids: SharingIdGenerator;
	readonly retries: number;
	readonly backoffMs: (retry: number) => number;
	readonly wait: (milliseconds: number) => Promise<void>;
	readonly maxInvitationTtlMs: number;
	/** Captured `inspection` hooks and the instance's slot table; absent when disabled. */
	readonly inspection?: InspectionState;
	/** The factory's one diagnostics recorder; absent when `diagnostics` was omitted. */
	readonly diagnostics?: SharingDiagnosticsRecorder;
	/** The governance attachment, present only when construction validated it against the adapters. */
	readonly governance?: GovernanceAttachment;
	/**
	 * Versioned only: the policy store's registered qualified issuer (`[schema, prefix]`), or absent
	 * for a legacy store. Inherited reads require it.
	 */
	readonly policyIssuer?: string;
}

/** One immutable evaluation runtime: compiled policy, access, and mutation execution. */
export interface SharingRuntimeView {
	readonly access: SharingAccess;
	readonly execution: MutationExecution;
}

export interface SharingVersioning {
	/** The active version's digest this runtime was compiled from (versioned runtimes). */
	readonly activeDigest?: string;
	readonly policyVersion: string;
	readonly expectedPolicy: NonNullable<SharingAccess["expectedPolicy"]>;
	readonly unavailableRoles: ReadonlyMap<string, ReadonlySet<string>>;
	readonly retiredRoles?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * One read of a caller's definition: `policy`, `resources` and each resource's own configuration
 * properties are read exactly once, so validation, the governance binding, the runtime and the
 * storage claim all see the same snapshot (an accessor cannot answer differently later).
 */
const SNAPSHOT_KEYS = [
	"adapter",
	"inheritance",
	"allowLeave",
	"memberRoles",
	"ownershipRole",
	"actions",
	"management",
] as const;

export function snapshotDefinitionInput(input: unknown): {
	readonly policy: unknown;
	readonly resources: unknown;
} {
	const definition = input as { readonly policy?: unknown; readonly resources?: unknown };
	const policy = definition.policy;
	const raw = definition.resources;
	if (raw === null || typeof raw !== "object") return Object.freeze({ policy, resources: raw });
	const resources: Record<string, unknown> = {};
	for (const [type, configuration] of Object.entries(raw)) {
		if (configuration === null || typeof configuration !== "object") {
			resources[type] = configuration;
			continue;
		}
		// The supported properties, each read once with an ordinary property read (prototype
		// getters included), as `defineSharing` reads them.
		const source = configuration as Readonly<Record<string, unknown>>;
		const copy: Record<string, unknown> = {};
		for (const key of SNAPSHOT_KEYS) {
			// The optional `inheritance` is read only when present (`in` also sees prototype getters),
			// so a flat configuration that refuses unknown property reads constructs as before.
			if (key === "inheritance" && !(key in source)) continue;
			// A prototype property must never opt a resource into self-removal.
			if (key === "allowLeave" && !Object.hasOwn(source, key)) continue;
			const value = source[key];
			if (value !== undefined) copy[key] = value;
		}
		resources[type] = Object.freeze(copy);
	}
	return Object.freeze({ policy, resources: Object.freeze(resources) });
}

/** Validate and capture `CreateSharingOptions` the way `createSharing` always has. */
export function captureSharingOptions(
	options: CreateSharingOptions,
	/** The instance's one snapshot of `options.definition.resources`. */
	definitionResources: SharingResourceConfigurations,
	versioned?: { store: import("./policy-store.js").PolicyStore },
): SharingShared {
	const clock = options.clock ?? systemClock;
	const ids = options.ids ?? randomIdGenerator;
	const retries = options.mutationRetries ?? 3;
	const backoffMs = options.mutationBackoffMs ?? jitteredMutationBackoffMs;
	const wait = options.mutationWait ?? timerWait;
	const maxInvitationTtlMs = options.maxInvitationTtlMs ?? DEFAULT_INVITATION_TTL;
	if (!Number.isInteger(retries) || retries < 0 || retries > 10)
		throw new Error("mutationRetries must be between 0 and 10");
	if (typeof backoffMs !== "function") throw new TypeError("mutationBackoffMs must be a function");
	if (typeof wait !== "function") throw new TypeError("mutationWait must be a function");
	if (!Number.isFinite(maxInvitationTtlMs) || maxInvitationTtlMs <= 0) {
		throw new Error("maxInvitationTtlMs must be positive");
	}
	// Listing and audit cursors derive from one capture of the configured secrets, each under its
	// own label, so neither kind of cursor opens as the other. Created once per instance and shared
	// by every runtime, so cursors stay valid across a swap.
	const listingCursorKey = options.listingCursorKey;
	// Capture the identity adapter and token protector once: principal resolution, invitation
	// matching, digesting, and fingerprinting must all see the same pair for this instance's
	// lifetime, so a later change to the caller's options object cannot split them.
	const callbacks = Object.freeze({
		identity: options.identity,
		invitationTokens: options.invitationTokens,
	});
	preflightCapabilities(
		{ ...callbacks, listingCursorKey, requireCapabilities: options.requireCapabilities },
		definitionResources,
		versioned,
	);
	const cursors = createCursorSealers(listingCursorKey);
	const decisionAudit = captureDecisionAudit(options.decisionAudit);
	const inspection = captureInspectionOptions(options);
	// Read once: the attachment validated here is the one the runtime uses.
	for (const configuration of Object.values(definitionResources))
		inheritedInvitationOptIn(configuration.adapter.governanceBinding);
	const governance = options.governance;
	if (governance) assertGovernanceAttachment(definitionResources, callbacks.identity, governance);
	// Captured last, so every earlier option error keeps its precedence. One recorder per factory.
	const diagnostics = createSharingDiagnosticsRecorder(options.diagnostics);
	return Object.freeze({
		...(decisionAudit && { decisionAudit }),
		callbacks,
		cursors,
		clock,
		ids,
		retries,
		backoffMs,
		wait,
		maxInvitationTtlMs,
		...(inspection === undefined ? {} : { inspection }),
		...(diagnostics === undefined ? {} : { diagnostics }),
		...(governance === undefined ? {} : { governance }),
	});
}

/**
 * Build one immutable runtime from an already-compiled policy and already-validated resources.
 * `versioning` is set only by a versioned instance.
 */
export function buildRuntime(
	shared: SharingShared,
	policy: Readonly<RolebookPolicy>,
	resources: SharingResourceConfigurations,
	versioning?: SharingVersioning,
): SharingRuntimeView {
	const authorizer = createAuthorizer(policy);
	const access: SharingAccess = Object.freeze({
		...(shared.decisionAudit && { decisionAudit: shared.decisionAudit }),
		callbacks: shared.callbacks,
		policy,
		resources,
		authorizer,
		cursors: shared.cursors.listing,
		auditCursors: shared.cursors.audit,
		accessCursors: shared.cursors.access,
		clock: shared.clock,
		...(shared.diagnostics === undefined ? {} : { diagnostics: shared.diagnostics }),
		...(versioning
			? {
					policyVersion: versioning.policyVersion,
					expectedPolicy: versioning.expectedPolicy,
					unavailableRoles: versioning.unavailableRoles,
					...(versioning.retiredRoles === undefined
						? {}
						: { retiredRoles: versioning.retiredRoles }),
					...(versioning.activeDigest === undefined
						? {}
						: {
								// The compiled runtime's own identity (R6 §2 read row): issuer, pointer, roles.
								compiledRuntime: Object.freeze({
									policyIssuer: shared.policyIssuer,
									activeGeneration: versioning.expectedPolicy.generation,
									activeDigest: versioning.activeDigest,
									tenantRolesRevision: versioning.expectedPolicy.tenantRolesRevision,
								}),
							}),
				}
			: {}),
	});
	const execution: MutationExecution = Object.freeze({
		access,
		clock: shared.clock,
		ids: shared.ids,
		retries: shared.retries,
		backoffMs: shared.backoffMs,
		wait: shared.wait,
		...(shared.diagnostics === undefined ? {} : { diagnostics: shared.diagnostics }),
		prepareMutation: createMutationPreparation({
			invitationTokens: shared.callbacks.invitationTokens,
			identity: shared.callbacks.identity,
			clock: shared.clock,
			ids: shared.ids,
			maxInvitationTtlMs: shared.maxInvitationTtlMs,
			resolvePrincipal: (context, subject) => principalFor(access, context, subject, "target"),
		}),
	});
	return Object.freeze({ access, execution });
}

/**
 * Capture a tenant context once from own data descriptors, so a later change to the caller's
 * object cannot move an operation to another tenant or actor. Malformed fields become `""`.
 */
export function captureTenantContext(context: TenantContext): TenantContext {
	const source = ownDataRecord(context);
	const actor = parseRecipientSubject(source?.actor);
	return Object.freeze({
		tenantId: typeof source?.tenantId === "string" ? source.tenantId : "",
		actor: actor ?? Object.freeze({ type: "", id: "" }),
	});
}

/** The untyped operations behind a tenant facade, for one captured context. */
export interface TenantOperations {
	authorize(input: {
		readonly resource: ResourceKey;
		readonly action: string;
	}): Promise<SharingDecision>;
	execute(command: SharingCommand<SharingResourceConfigurations>): Promise<SharingMutationResult>;
	/**
	 * `execute` carrying a trusted caller's hooks into the writer's transaction (internal; registered
	 * as the tenant's mutation-transaction port with `resources`).
	 */
	executeWithHooks?(
		command: SharingCommand<SharingResourceConfigurations>,
		hooks: MutationTransactionHooks,
	): Promise<SharingMutationResult>;
	/** The resource catalog `executeWithHooks` writes through. */
	resources?(): SharingResourceConfigurations;
	/** Absent when a resource adapter does not implement `lookupMutationIdempotency`. */
	lookupExecution?(
		command: SharingCommand<SharingResourceConfigurations>,
	): Promise<SharingExecutionLookupResult>;
	listAccessible(input: {
		readonly type: string;
		readonly action: string;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<AccessiblePage>;
	listAccess(input: {
		readonly type: string;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<AccessPage>;
	describeAccess(input: { readonly resource: ResourceKey }): Promise<AccessDescriptionResult>;
	/** Read-only dry run of one sharing command; absent on a tenant built without it. */
	previewCommand?(command: unknown): Promise<SharingCommandPreviewResult>;
	/** What one subject may do on one resource type, seen by the bound actor; may be absent. */
	listSubjectAccess?(input: SubjectAccessQuery): Promise<SubjectAccessPage>;
	permissions(input: { readonly resource: ResourceKey }): Promise<ResourcePermissionsResult>;
	auditHistory(input: {
		readonly resource: ResourceKey;
		readonly limit: number;
		readonly cursor?: string;
	}): Promise<AuditHistoryResult>;
	explain(input: unknown): Promise<InspectionResult>;
}

/** Whether every resource adapter offers the pure read `lookupExecution` needs. */
export function executionLookupSupported(resources: SharingResourceConfigurations): boolean {
	return Object.values(resources).every(
		(configuration) => typeof configuration.adapter.lookupMutationIdempotency === "function",
	);
}

/** The typed, frozen `TenantSharing` over untyped operations. Shared by both constructors. */
export function tenantSharingFrom<TResources extends SharingResourceConfigurations>(
	source: TenantOperations,
	diagnostics?: SharingDiagnosticsRecorder,
	governance?: GovernedSharing,
): TenantSharing<TResources> {
	// The one public boundary of both constructors: each call is observed exactly once, after any
	// versioned conversion, and without a recorder the operations are exactly the originals.
	const operations = diagnostics ? observedOperations(source, diagnostics) : source;
	const tenant: TenantSharing<TResources> = {
		authorize: (input) => operations.authorize(input),
		execute: (command) =>
			operations.execute(command as SharingCommand<SharingResourceConfigurations>),
		conditionalExecution: true,
		...(operations.lookupExecution
			? {
					lookupExecution: (command: SharingCommand<TResources>) =>
						(operations.lookupExecution as NonNullable<TenantOperations["lookupExecution"]>)(
							command as SharingCommand<SharingResourceConfigurations>,
						),
				}
			: {}),
		listAccessible: <TType extends ResourceType<TResources>>(input: {
			readonly type: TType;
			readonly action: ActionFor<TResources, TType>;
			readonly limit: number;
			readonly cursor?: string;
		}) => operations.listAccessible(input) as Promise<AccessiblePage<TType>>,
		listAccess: <TType extends ResourceType<TResources>>(input: {
			readonly type: TType;
			readonly limit: number;
			readonly cursor?: string;
		}) => operations.listAccess(input) as Promise<AccessPage<ActionFor<TResources, TType>, TType>>,
		describeAccess: <TType extends ResourceType<TResources>>(input: {
			readonly resource: ResourceKey<TType>;
		}) =>
			operations.describeAccess(input) as Promise<
				AccessDescriptionResult<RoleFor<TResources, TType>, TType>
			>,
		permissions: <TType extends ResourceType<TResources>>(input: {
			readonly resource: ResourceKey<TType>;
		}) =>
			operations.permissions(input) as Promise<
				ResourcePermissionsResult<ActionFor<TResources, TType>, TType>
			>,
		auditHistory: <TType extends ResourceType<TResources>>(input: {
			readonly resource: ResourceKey<TType>;
			readonly limit: number;
			readonly cursor?: string;
		}) => operations.auditHistory(input) as Promise<AuditHistoryResult<TType>>,
		explain: (input) => operations.explain(input),
		...(source.previewCommand
			? {
					previewCommand: source.previewCommand as NonNullable<
						TenantSharing<TResources>["previewCommand"]
					>,
				}
			: {}),
		...(source.listSubjectAccess ? { listSubjectAccess: source.listSubjectAccess } : {}),
		...(governance ? { governance } : {}),
	};
	const frozen = Object.freeze(tenant);
	const executeWithHooks = operations.executeWithHooks;
	const resources = source.resources;
	if (executeWithHooks && resources)
		registerMutationTransactionPort(frozen, {
			adapter: (resourceType) => {
				const catalog = resources();
				return Object.hasOwn(catalog, resourceType)
					? mutationTransactionAdapter(catalog[resourceType]?.adapter)
					: undefined;
			},
			execute: (command, hooks) => executeWithHooks(command, hooks),
		});
	return frozen;
}

function observedOperations(
	source: TenantOperations,
	diagnostics: SharingDiagnosticsRecorder,
): TenantOperations {
	const observe =
		<TInput, TResult>(name: SharingOperationName, call: (input: TInput) => TResult) =>
		(input: TInput): TResult =>
			diagnostics.operation(name, () => call(input));
	return {
		authorize: observe("authorize", (input) => source.authorize(input)),
		execute: observe("execute", (command) => source.execute(command)),
		...(source.executeWithHooks
			? {
					executeWithHooks: (
						command: SharingCommand<SharingResourceConfigurations>,
						hooks: MutationTransactionHooks,
					) =>
						diagnostics.operation("execute", () =>
							(source.executeWithHooks as NonNullable<TenantOperations["executeWithHooks"]>)(
								command,
								hooks,
							),
						),
				}
			: {}),
		// Not an operation the diagnostics snapshot counts: its shape stays as it was.
		...(source.lookupExecution ? { lookupExecution: source.lookupExecution } : {}),
		listAccessible: observe("listAccessible", (input) => source.listAccessible(input)),
		listAccess: observe("listAccess", (input) => source.listAccess(input)),
		describeAccess: observe("describeAccess", (input) => source.describeAccess(input)),
		permissions: observe("permissions", (input) => source.permissions(input)),
		auditHistory: observe("auditHistory", (input) => source.auditHistory(input)),
		explain: observe("explain", (input) => source.explain(input)),
	};
}

/**
 * A tenant facade that resolves its runtime once per call. Plain `createSharing` resolves
 * synchronously so each operation starts exactly as it did before the runtime split.
 */
export function tenantFacade<TResources extends SharingResourceConfigurations>(
	resolve: (tenantId: string) => SharingRuntimeView,
	context: TenantContext,
	inspection?: InspectionState,
	diagnostics?: SharingDiagnosticsRecorder,
	governance?: GovernanceAttachment,
	cursors?: CursorSealers,
): TenantSharing<TResources> {
	const captured = captureTenantContext(context);
	const runtime = () => resolve(captured.tenantId);
	return tenantSharingFrom<TResources>(
		{
			authorize: (input) => {
				const access = runtime().access;
				if (!access.decisionAudit || malformedContext(captured))
					return authorize(access, captured, input);
				const source = ownDataRecord(input);
				const resource = parseRecipientSubject(source?.resource);
				const action = source?.action;
				return auditedAuthorization(
					access.decisionAudit,
					access.clock,
					captured,
					resource,
					action,
					(evidence) => authorize(access, captured, { resource, action } as typeof input, evidence),
					() => access,
				);
			},
			execute: (command) => execute(runtime().execution, captured, command),
			executeWithHooks: (command, hooks) => execute(runtime().execution, captured, command, hooks),
			resources: () => runtime().access.resources,
			...(executionLookupSupported(runtime().access.resources)
				? {
						lookupExecution: (command: SharingCommand<SharingResourceConfigurations>) =>
							lookupExecution(runtime().execution, captured, command, async (resource) => {
								const visible = await permissions(runtime().access, captured, { resource });
								return visible.ok;
							}),
					}
				: {}),
			listAccessible: (input) => listAccessible(runtime().access, captured, input),
			listAccess: (input) => listAccess(runtime().access, captured, input),
			describeAccess: (input) => describeAccess(runtime().access, captured, input),
			previewCommand: (command) => previewCommand(runtime(), captured, command),
			...(cursors
				? {
						listSubjectAccess: (input: SubjectAccessQuery) =>
							listSubjectAccess(
								{
									list: (context, query) => listAccessEvidence(runtime().access, context, query),
									describe: (context, query) => describeAccess(runtime().access, context, query),
								},
								cursors,
								captured,
								input,
							),
					}
				: {}),
			permissions: (input) => permissions(runtime().access, captured, input),
			auditHistory: (input) => auditHistory(runtime().access, captured, input),
			explain: (input) =>
				explainInspection(
					{
						inspection,
						catalog: runtime().access.resources,
						pin: () => runtime().access,
					},
					captured,
					input,
				),
		},
		diagnostics,
		governance && cursors
			? createGovernedSharing(captured, governance, undefined, {
					cursors: cursors.governanceRequests,
					governanceInspect: (type) =>
						governanceInspectPermission(runtime().access.resources, type),
				})
			: undefined,
	);
}

/**
 * The explicit `management.governanceInspect` permission of `type`, or undefined when the catalog
 * names none. Never falls back to `management.inspect` or any other permission.
 */
export function governanceInspectPermission(
	resources: SharingResourceConfigurations,
	type: string,
): string | undefined {
	if (!Object.hasOwn(resources, type)) return undefined;
	const permission = resources[type]?.management.governanceInspect;
	return typeof permission === "string" && permission.length > 0 ? permission : undefined;
}

/** `governanceInspectPermission` over one fixed catalog, as `governance.listRequests()` reads it. */
export function governanceInspectFor(
	resources: SharingResourceConfigurations,
): (type: string) => string | undefined {
	return (type) => governanceInspectPermission(resources, type);
}

const staticRuntimes = new WeakMap<object, SharingRuntimeView>();

/** Internal. Only a fixed-policy instance can supply its runtime without a policy-store read. */
export function getStaticTransactionRuntime(instance: object): SharingRuntimeView | undefined {
	return staticRuntimes.get(instance);
}

/** Driver entry. Only the original sharing instance supplies the catalog, identity and floors. */
export async function runAuthorizedKeyRead<T>(
	sharing: object,
	adapter: SharingAdapter,
	input: {
		readonly context: TenantContext;
		readonly type: string;
		readonly action: string;
		readonly directMembershipOnly?: boolean;
		readonly resourceIds?: readonly string[];
	},
	operation: (page: ConsistentPage, ids: readonly string[], context: TenantContext) => Promise<T>,
): Promise<T> {
	const request = ownDataRecord(input);
	if (
		!request ||
		Object.keys(request).some(
			(key) => !["context", "type", "action", "directMembershipOnly", "resourceIds"].includes(key),
		)
	)
		throw new TypeError("Invalid authorized key read request");
	const captured = captureTenantContext(request.context as TenantContext);
	if (malformedContext(captured)) throw new TypeError("Invalid authorized key read context");
	const selection = captureKeySelection(request);
	const fixed = getStaticTransactionRuntime(sharing);
	const { access, versioned } = fixed
		? { access: fixed.access, versioned: undefined }
		: getVersionedTransactionRuntime(sharing).listingRuntime();
	return withAuthorizedKeys(
		access,
		captured,
		request.type as string,
		request.action as string,
		adapter,
		versioned,
		operation,
		selection,
	);
}

/** Create the deep resource-sharing module. Rolebook remains the only policy evaluator. */
export function createSharing<TResources extends SharingResourceConfigurations>(
	options: CreateSharingOptions<TResources>,
): ResourceSharingWithDiagnostics<TResources> {
	const definition = defineSharing(snapshotDefinitionInput(options.definition) as never);
	const shared = captureSharingOptions(options, definition.resources);
	const runtime = buildRuntime(shared, definition.policy, definition.resources);
	// sharing.inheritance/1: after every validation, this instance's definition claims its storage
	// (inheriting for opted-in types, flat otherwise); a conflicting instance throws here.
	claimDefinitionStorage(definition.resources, definition.policy);
	const instance = Object.freeze({
		forTenant(context: TenantContext) {
			return tenantFacade<TResources>(
				() => runtime,
				context,
				shared.inspection,
				shared.diagnostics,
				shared.governance,
				shared.cursors,
			);
		},
		...adminReads<TResources>((context) =>
			tenantFacade<TResources>(
				() => runtime,
				context,
				shared.inspection,
				shared.diagnostics,
				shared.governance,
				shared.cursors,
			),
		),
		inspectionEnabled: shared.inspection !== undefined,
		...(shared.decisionAudit && { decisionAuditMetrics: shared.decisionAudit.metrics }),
		diagnostics: () => shared.diagnostics?.snapshot() ?? disabledSharingDiagnostics(),
	});
	staticRuntimes.set(instance, runtime);
	return instance;
}

/** The top-level spelling of the tenant-scoped previews: each call binds `{ tenantId, actor }`. */
export function adminReads<TResources extends SharingResourceConfigurations>(
	forTenant: (context: TenantContext) => TenantSharing<TResources>,
): Pick<ResourceSharing<TResources>, "previewCommand" | "listSubjectAccess"> {
	return {
		previewCommand: (input) => {
			const tenant = forTenant({ tenantId: input?.tenantId, actor: input?.actor });
			if (!tenant.previewCommand) throw new TypeError("previewCommand is not available");
			return tenant.previewCommand(input.command);
		},
		listSubjectAccess: (input) => {
			const { tenantId, actor, ...query } = input ?? ({} as never);
			const tenant = forTenant({ tenantId, actor });
			if (!tenant.listSubjectAccess) throw new TypeError("listSubjectAccess is not available");
			return tenant.listSubjectAccess(query);
		},
	};
}
