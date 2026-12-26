import {
	canonicalPolicyJson,
	definePolicy,
	diffPolicies,
	type PolicyDiff,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import { authorize } from "./access.js";
import { auditHistory } from "./audit.js";
import { previewCommand } from "./command-preview.js";
import {
	malformedContext,
	captureSharingCommand,
	ownDataRecord,
	parseRecipientSubject,
	validAuditEventId,
	validOpaqueId,
} from "./commands.js";
import {
	type ClassifiedCustomRoles,
	type CustomRoleStatus,
	type CustomRoleView,
	classifyCustomRoles,
} from "./custom-roles.js";
import { auditedAuthorization } from "./decision-audit.js";
import { defineSharing } from "./define.js";
import { describeAccess } from "./describe.js";
import { AccessibleListingError } from "./errors.js";
import {
	isPolicyStoreRowError,
	PolicyStoreError,
	PolicyUnavailableError,
	type PolicyUnavailableReason,
} from "./errors.js";
import { executeCaptured, lookupCaptured } from "./execution.js";
import { inheritedInvitationsSafe } from "./governance-invitations.js";
import { createGovernedSharing } from "./governance.js";
import { claimDefinitionStorage, qualifiedPolicyIssuer } from "./hierarchy-runtime.js";
import { explainInspection } from "./inspection.js";
import {
	listAccess,
	listAccessEvidence,
	listAccessible,
	type ObservedPolicy,
	type PolicyFloor,
	type VersionedListing,
} from "./listing.js";
import { type MutationTransactionHooks, remainingMutationBudget } from "./mutation-transaction.js";
import { permissions } from "./permissions.js";
import type {
	ActivePolicyPointer,
	PolicyActivation,
	PolicyAuditEvent,
	PolicyStore,
	PolicyVersionSummary,
	StoredPolicyVersion,
	TenantCustomRoles,
} from "./policy-store.js";
import {
	CUSTOM_POLICY_ROLE_PREFIX,
	MAX_POLICY_LABEL_LENGTH,
	POLICY_DIGEST,
} from "./policy-store.js";
import {
	disabledSharingDiagnostics,
	type SharingDiagnosticsSource,
} from "./sharing-diagnostics.js";
import {
	adminReads,
	governanceInspectFor,
	type CreateSharingOptions,
	captureSharingOptions,
	captureTenantContext,
	executionLookupSupported,
	type SharingRuntimeView,
	type SharingShared,
	snapshotDefinitionInput,
	tenantSharingFrom,
} from "./sharing.js";
import { listSubjectAccess } from "./subject-access.js";
import {
	getVersionedTransactionRuntime,
	registerVersionedTransactionRuntime,
	type VersionedTransactionRuntime,
} from "./transaction-runtime-registry.js";
import type {
	ResourceKey,
	ResourceSharing,
	SharingCommand,
	SharingExecutionLookupResult,
	SharingResourceConfigurations,
	TenantContext,
	TenantSharing,
} from "./types.js";
import {
	type CustomRoleAdministration,
	type CustomRoleSessionAccess,
	type CustomRoleSetEntry,
	type CustomRoleSetInput,
	type CustomRoleSetResult,
	type CustomRoleSetRoleRef,
	createCustomRoleAdministration,
} from "./versioned-custom-roles.js";
import {
	type CustomRolePreviewInput,
	type CustomRolePreviewResult,
	type ImpactChange,
	type ImpactInput,
	ImpactPreview,
	type ImpactPreviewSessionAccess,
	type ImpactResult,
	type PolicyCandidateDocument,
	type PreparedCandidate,
} from "./versioned-impact-preview.js";
import {
	buildClassifiedTenantRuntime,
	buildVersionedBase,
	prepareStoredVersion,
	type PreparedVersion,
} from "./versioned-runtime-build.js";
import {
	actorOf,
	capturedDigest,
	capturedPage,
	type Generation,
	type LoadedVersion,
	loadPreparedVersion,
	type PinnedTenant,
	TenantCache,
	type TenantEntry,
	tenantEnvelope,
} from "./versioned-state.js";
import { parseCounter, policyDigest, validateVersion } from "./versions.js";

export type {
	CustomRoleAdministration,
	CustomRolePreviewInput,
	CustomRoleSetEntry,
	CustomRoleSetInput,
	CustomRoleSetResult,
	CustomRoleSetRoleRef,
	CustomRolePreviewResult,
	CustomRoleStatus,
	CustomRoleView,
	ImpactChange,
	ImpactInput,
	ImpactResult,
	PolicyCandidateDocument,
};

const POLICY_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const SEED_ACTOR: ResourceRef = Object.freeze({ type: "rolebook", id: "seed" });
/**
 * Tenant loads one `ensureTenant` call may run before it fails closed with `STALE` because every
 * load was overtaken by a local invalidation or a new generation. Each load makes at most two
 * passes over the store. The bound is per call, not per operation: `pinTenant` calls `ensureTenant`
 * again after a superseded generation, up to `POINTER_LOAD_ATTEMPTS` times in all.
 */
const TENANT_LOAD_ATTEMPTS = 3;
/**
 * Pointer refreshes one operation may run while its active generation is known to be superseded,
 * before it fails closed with `STALE`. Each refresh makes at most two pointer reads.
 */
const POINTER_LOAD_ATTEMPTS = 3;

/**
 * What one read of a tenant's roles produced: the entry it installed or confirmed, with the
 * generation it belongs to, or nothing because newer state overtook the read.
 */
type TenantRead = ({ readonly kind: "loaded" } & PinnedTenant) | { readonly kind: "discarded" };
/** A read as one caller sees it: `tolerated` is a store outage within the staleness window. */
type TenantLoad = TenantRead | { readonly kind: "tolerated" };
const DISCARDED = Object.freeze({ kind: "discarded" as const });
const TOLERATED = Object.freeze({ kind: "tolerated" as const });

export interface CreateVersionedSharingOptions<
	TResources extends SharingResourceConfigurations = SharingResourceConfigurations,
> extends CreateSharingOptions<TResources> {
	readonly policyStore: PolicyStore;
	/** Integer 100..60_000. Default 5_000. */
	readonly refreshIntervalMs?: number;
	/** Integer `refreshIntervalMs`..300_000. Default 30_000, clamped up to `refreshIntervalMs`. */
	readonly maxStalenessMs?: number;
	/** Default `"activate-if-empty"`. */
	readonly seed?: "activate-if-empty" | "require-active";
	/** Policy roles every version must declare. Default `[]`. */
	readonly requiredPolicyRoles?: readonly string[];
	/**
	 * Tenant runtimes kept, least-recently used, per tier: tenants without custom roles and tenants
	 * with them are bounded separately. Integer 1..65_536. Default 1_024.
	 */
	readonly tenantCacheSize?: number;
	/**
	 * Monotonic elapsed-time source in milliseconds for freshness and staleness only.
	 * Defaults to `() => performance.now()`. Never used for stored or returned timestamps.
	 */
	readonly monotonicNow?: () => number;
	/**
	 * Called at most once, synchronously, the first time the active digest differs from the seed.
	 * A throw or a rejected promise is ignored.
	 */
	readonly onSeedDrift?: (input: {
		readonly seedDigest: string;
		readonly activeDigest: string;
		readonly generation: string;
	}) => void;
	/**
	 * Operator-side reporter, called synchronously with the original thrown value whenever a
	 * policy-store call rejects or refreshing the active policy or a tenant's custom roles faults,
	 * once per failed load. `reason` is the `PolicyUnavailableReason` the failure maps to. It is
	 * diagnostics only: it cannot change the outcome, and a throw or a rejected promise is ignored.
	 */
	readonly onInternalError?: PolicyErrorReporter;
}

/** See `CreateVersionedSharingOptions.onInternalError`. */
export type PolicyErrorReporter = (
	error: unknown,
	context: {
		readonly reason: PolicyUnavailableReason;
		/** Present when the failure was loading that tenant's custom roles. */
		readonly tenantId?: string;
	},
) => void;

export interface ActivePolicyState {
	readonly generation: string;
	readonly digest: string;
	readonly label?: string;
	/** Wall-clock instant at which the confirming pointer read started. Freshness uses a monotonic clock. */
	readonly confirmedAt: Date;
	readonly seedMatchesActive: boolean;
}

export interface PolicyAdministration {
	saveDraft(input: {
		readonly policy: RolebookPolicy;
		readonly label?: string;
		readonly actor: ResourceRef;
	}): Promise<
		| { readonly ok: true; readonly code: "SAVED" | "EXISTS"; readonly digest: string }
		| {
				readonly ok: false;
				readonly code:
					| "POLICY_TOO_LARGE"
					| "POLICY_INVALID"
					| "RESERVED_ROLE_NAME"
					| "DEFINITION_INCOMPATIBLE"
					| "INVALID_ACTOR"
					| "INVALID_LABEL";
				readonly reason?: string;
		  }
	>;
	readVersion(input: { readonly digest: string }): Promise<
		| {
				readonly ok: true;
				readonly code: "FOUND";
				readonly version: PolicyVersionSummary;
				readonly policy: Readonly<RolebookPolicy>;
				readonly active: boolean;
		  }
		| { readonly ok: false; readonly code: "VERSION_NOT_FOUND" | "VERSION_CORRUPT" }
	>;
	listVersions(input: { readonly limit: number; readonly cursor?: string }): Promise<{
		readonly versions: readonly PolicyVersionSummary[];
		readonly nextCursor?: string;
	}>;
	listActivations(input: { readonly limit: number; readonly cursor?: string }): Promise<{
		readonly activations: readonly PolicyActivation[];
		readonly nextCursor?: string;
	}>;
	diff(input: {
		readonly from: string | "active";
		readonly to: string | "active";
	}): Promise<
		| { readonly ok: true; readonly code: "DIFFED"; readonly diff: PolicyDiff }
		| { readonly ok: false; readonly code: "VERSION_NOT_FOUND" | "VERSION_CORRUPT" }
	>;
	previewImpact(input: ImpactInput): Promise<ImpactResult>;
	previewCustomRoles(input: CustomRolePreviewInput): Promise<CustomRolePreviewResult>;
	publish(input: {
		readonly digest: string;
		readonly expectedGeneration: string;
		readonly actor: ResourceRef;
	}): Promise<
		| {
				readonly ok: true;
				readonly code: "ACTIVATED";
				readonly generation: string;
				readonly digest: string;
		  }
		| {
				readonly ok: false;
				readonly code: "GENERATION_CONFLICT";
				readonly activeGeneration: string;
		  }
		| { readonly ok: false; readonly code: "ALREADY_ACTIVE"; readonly activeGeneration: string }
		| {
				readonly ok: false;
				readonly code:
					| "VERSION_NOT_FOUND"
					| "VERSION_CORRUPT"
					| "DEFINITION_INCOMPATIBLE"
					| "INVALID_ACTOR"
					| "GENERATION_EXHAUSTED";
		  }
	>;
}

export interface VersionedResourceSharing<
	TResources extends SharingResourceConfigurations,
> extends ResourceSharing<TResources> {
	readonly policies: PolicyAdministration;
	readonly customRoles: CustomRoleAdministration;
	current(): ActivePolicyState;
	refresh(): Promise<ActivePolicyState>;
}

/**
 * `createVersionedSharing()`'s instance with its factory-local diagnostics snapshot. One recorder
 * serves the instance for its lifetime, across every policy generation and tenant runtime.
 */
export interface VersionedResourceSharingWithDiagnostics<
	TResources extends SharingResourceConfigurations,
>
	extends VersionedResourceSharing<TResources>, SharingDiagnosticsSource {
	readonly decisionAuditMetrics?: { readonly errorCount: number };
}

class RefreshFailure extends Error {
	constructor(
		readonly reason: PolicyUnavailableReason,
		readonly sticky: boolean,
		readonly origin?: { readonly error: unknown },
	) {
		super(reason);
		this.name = "RefreshFailure";
	}

	unavailable(): PolicyUnavailableError {
		return unavailableError(this.reason, this.origin);
	}
}

function unavailableError(
	reason: PolicyUnavailableReason,
	origin: { readonly error: unknown } | undefined,
): PolicyUnavailableError {
	return origin === undefined
		? new PolicyUnavailableError(reason)
		: new PolicyUnavailableError(reason, reason, { cause: origin.error });
}

function diffFailure(code: string) {
	return Object.freeze({
		ok: false as const,
		code: (code === "VERSION_NOT_FOUND" ? "VERSION_NOT_FOUND" : "VERSION_CORRUPT") as
			| "VERSION_NOT_FOUND"
			| "VERSION_CORRUPT",
	});
}

function integerOption(
	value: number | undefined,
	fallback: number,
	min: number,
	max: number,
): number {
	const chosen = value ?? fallback;
	if (typeof chosen !== "number" || !Number.isInteger(chosen) || chosen < min || chosen > max) {
		throw new PolicyStoreError("INVALID_OPTIONS");
	}
	return chosen;
}

/** Default 30s, never below the refresh interval, never above 300s. */
function stalenessOption(value: number | undefined, refreshIntervalMs: number): number {
	if (value === undefined) return Math.max(30_000, refreshIntervalMs);
	if (typeof value !== "number" || !Number.isInteger(value) || value > 300_000) {
		throw new PolicyStoreError("INVALID_OPTIONS");
	}
	return Math.max(value, refreshIntervalMs);
}

function capturedEndpoint(value: unknown): string | "active" {
	if (value === "active") return "active";
	return capturedDigest(value);
}

function snapshotResource(value: unknown): ResourceKey | undefined {
	return parseRecipientSubject(value);
}

class VersionedSession {
	/** Set once at construction: the bridge strict listing pages build their runtime through. */
	private pageBridge: VersionedTransactionRuntime | undefined;
	private readonly shared: SharingShared;
	private readonly store: PolicyStore;
	private readonly catalog: SharingResourceConfigurations;
	private readonly required: readonly string[];
	private readonly refreshIntervalMs: number;
	private readonly maxStalenessMs: number;
	private readonly monotonicNow: () => number;
	private readonly onSeedDrift?: CreateVersionedSharingOptions["onSeedDrift"];
	private readonly onInternalError: PolicyErrorReporter | undefined;
	private readonly seedDigest: string;
	private readonly tenantCacheSize: number;
	private highWater = Number.NEGATIVE_INFINITY;
	private installEpoch = 0;
	private sticky: PolicyUnavailableReason | undefined;
	private driftNotified = false;
	/** Every generation below this one the store has told this instance is no longer active. */
	private supersededBelow = 0n;
	/** Incremented on each such report, so a pointer read can tell it started earlier. */
	private supersessions = 0;
	private flight: Promise<void> | undefined;
	private readonly tenantFlights = new Map<string, Promise<TenantRead>>();
	private readonly tenantEpochs = new Map<string, number>();
	private readonly tenantFailures = new Map<string, PolicyUnavailableReason>();
	/** The highest policy generation (with its digest) a successful strict page was decided under. */
	private pageGeneration: { readonly generation: bigint; readonly digest: string } | undefined;
	/** Per tenant, the highest custom-role revision a successful strict page was decided under. */
	private readonly pageTenantRevisions = new Map<string, bigint>();
	private active: Generation;

	constructor(
		active: Generation,
		options: {
			readonly shared: SharingShared;
			readonly store: PolicyStore;
			readonly catalog: SharingResourceConfigurations;
			readonly required: readonly string[];
			readonly refreshIntervalMs: number;
			readonly maxStalenessMs: number;
			readonly monotonicNow: () => number;
			readonly onSeedDrift?: CreateVersionedSharingOptions["onSeedDrift"];
			readonly onInternalError?: PolicyErrorReporter;
			readonly seedDigest: string;
			readonly highWater: number;
			readonly tenantCacheSize: number;
		},
	) {
		this.onInternalError = options.onInternalError;
		this.active = active;
		this.shared = options.shared;
		this.store = options.store;
		this.catalog = options.catalog;
		this.required = options.required;
		this.refreshIntervalMs = options.refreshIntervalMs;
		this.maxStalenessMs = options.maxStalenessMs;
		this.monotonicNow = options.monotonicNow;
		this.onSeedDrift = options.onSeedDrift;
		this.seedDigest = options.seedDigest;
		this.highWater = options.highWater;
		this.tenantCacheSize = options.tenantCacheSize;
	}

	private readElapsed(startup = false): number {
		const raw = this.monotonicNow();
		if (typeof raw !== "number" || !Number.isFinite(raw)) {
			if (startup)
				throw new PolicyStoreError("INVALID_OPTIONS", "monotonicNow must return a finite number");
			throw new PolicyUnavailableError("CLOCK_FAULT");
		}
		const value = raw < this.highWater ? this.highWater : raw;
		this.highWater = value;
		return value;
	}

	private wallNow(startup = false): Date {
		let now: Date;
		try {
			now = this.shared.clock.now();
		} catch (error) {
			if (startup)
				throw new PolicyStoreError("INVALID_OPTIONS", "clock.now() must return a finite Date");
			throw error;
		}
		if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
			if (startup)
				throw new PolicyStoreError("INVALID_OPTIONS", "clock.now() must return a finite Date");
			throw new PolicyUnavailableError("CLOCK_FAULT");
		}
		return now;
	}

	private stickyFail(reason: PolicyUnavailableReason, origin?: { readonly error: unknown }): never {
		this.sticky = reason;
		if (origin) this.report(origin.error, reason);
		throw new RefreshFailure(reason, true, origin);
	}

	/** Diagnostics only: a missing, throwing, or rejecting reporter never changes the outcome. */
	private report(error: unknown, reason: PolicyUnavailableReason, tenantId?: string): void {
		const reporter = this.onInternalError;
		if (!reporter) return;
		try {
			const result: unknown = reporter(
				error,
				Object.freeze(tenantId === undefined ? { reason } : { reason, tenantId }),
			);
			if (result instanceof Promise) result.then(undefined, () => undefined);
		} catch {
			// Diagnostics only.
		}
	}

	/** A policy-store call rejected with something that is not a row error: availability only. */
	private unreachable(error: unknown, tenantId?: string): RefreshFailure {
		this.report(error, "STORE_UNREACHABLE", tenantId);
		return new RefreshFailure("STORE_UNREACHABLE", false, { error });
	}

	/**
	 * Settle a pointer or tenant load once, for every caller sharing its flight. A failure that is
	 * not already classified did not come from a store call, so it is an internal fault: reported
	 * and never tolerated as staleness.
	 */
	private classifyLoadFailure(error: unknown, tenantId?: string): unknown {
		if (error instanceof RefreshFailure || error instanceof PolicyUnavailableError) return error;
		this.report(error, "INTERNAL_ERROR", tenantId);
		return new RefreshFailure("INTERNAL_ERROR", false, { error });
	}

	private tolerate(error: unknown, confirmedAt: number): void {
		if (error instanceof PolicyUnavailableError) throw error;
		const failure =
			error instanceof RefreshFailure
				? error
				: new RefreshFailure("INTERNAL_ERROR", false, { error });
		if (this.sticky) {
			throw failure.sticky && failure.reason === this.sticky
				? failure.unavailable()
				: new PolicyUnavailableError(this.sticky);
		}
		if (failure.sticky) {
			if (failure.reason !== "TENANT_ROLES_INVALID" && failure.reason !== "REVISION_REGRESSED") {
				this.sticky = failure.reason;
			}
			throw failure.unavailable();
		}
		const now2 = this.readElapsed();
		if (failure.reason === "STORE_UNREACHABLE" && now2 - confirmedAt <= this.maxStalenessMs) return;
		throw failure.unavailable();
	}

	private noteDrift(digest: string, generation: string): void {
		if (this.driftNotified || digest === this.seedDigest || !this.onSeedDrift) return;
		this.driftNotified = true;
		try {
			const result: unknown = this.onSeedDrift({
				seedDigest: this.seedDigest,
				activeDigest: digest,
				generation,
			});
			if (result instanceof Promise) result.then(undefined, () => undefined);
		} catch {
			// Diagnostics only.
		}
	}

	private audit(
		action: PolicyAuditEvent["action"],
		actor: ResourceRef,
		fields: Omit<PolicyAuditEvent, "id" | "action" | "actor" | "occurredAt">,
		occurredAt: Date,
	): PolicyAuditEvent {
		const id: unknown = this.shared.ids.next();
		if (!validAuditEventId(id))
			throw new TypeError("Sharing id generator returned an invalid audit event id");
		return Object.freeze({ id, action, actor, occurredAt, ...fields });
	}

	private prepare(
		stored: StoredPolicyVersion,
	): PreparedVersion | "VERSION_CORRUPT" | "DEFINITION_INCOMPATIBLE" {
		return prepareStoredVersion(this.catalog, this.required, stored);
	}

	/** Reports seed drift once, after the active version is known. A throwing callback is ignored. */
	observeInitialDrift(): void {
		this.noteDrift(this.active.digest, this.active.generation);
	}

	private makeGeneration(
		prepared: PreparedVersion,
		generation: string,
		startedAt: number,
	): Generation {
		return {
			...buildVersionedBase(this.shared, this.catalog, prepared, generation),
			confirmedAtElapsed: startedAt,
			confirmedAt: this.wallNow(),
			stale: false,
			tenants: new TenantCache(this.tenantCacheSize),
		};
	}

	private assignGeneration(next: Generation): void {
		if (BigInt(next.generation) <= BigInt(this.active.generation)) return;
		this.active = next;
		this.installEpoch += 1;
		this.noteDrift(next.digest, next.generation);
	}

	current(): ActivePolicyState {
		return Object.freeze({
			generation: this.active.generation,
			digest: this.active.digest,
			...(this.active.label === undefined ? {} : { label: this.active.label }),
			confirmedAt: this.active.confirmedAt,
			seedMatchesActive: this.active.digest === this.seedDigest,
		});
	}

	async refresh(): Promise<ActivePolicyState> {
		this.active.stale = true;
		await this.ensureFresh();
		return this.current();
	}

	private async ensureFresh(): Promise<void> {
		if (this.sticky) throw new PolicyUnavailableError(this.sticky);
		const now = this.readElapsed();
		if (
			!this.active.stale &&
			!this.isSuperseded(this.active.generation) &&
			now - this.active.confirmedAtElapsed < this.refreshIntervalMs
		)
			return;
		// A refresh may end without a change, for example when its read started before the report
		// that superseded the active generation. Never continue under that generation.
		for (let attempt = 0; attempt < POINTER_LOAD_ATTEMPTS; attempt += 1) {
			await this.refreshPointer();
			if (!this.isSuperseded(this.active.generation)) return;
		}
		throw new PolicyUnavailableError("STALE");
	}

	private refreshPointer(): Promise<void> {
		if (this.sticky) return Promise.reject(new PolicyUnavailableError(this.sticky));
		if (!this.flight) {
			const load = this.loadPointer().catch((error: unknown) => {
				throw this.classifyLoadFailure(error);
			});
			const flight = load.finally(() => {
				if (this.flight === flight) this.flight = undefined;
			});
			this.flight = flight;
		}
		const confirmedAt = this.active.confirmedAtElapsed;
		return this.flight.then(undefined, (error: unknown) => {
			// A generation this instance knows is superseded is not served from the staleness window.
			if (
				this.isSuperseded(this.active.generation) &&
				error instanceof RefreshFailure &&
				error.reason === "STORE_UNREACHABLE"
			) {
				throw error.unavailable();
			}
			this.tolerate(error, confirmedAt);
		});
	}

	private isSuperseded(generation: string): boolean {
		return BigInt(generation) < this.supersededBelow;
	}

	/**
	 * The store reported that no generation below `activeAtLeast` is active: refresh, and never
	 * serve the active generation stale while it is below that.
	 */
	private markSuperseded(activeAtLeast: bigint | undefined): void {
		this.active.stale = true;
		if (activeAtLeast === undefined || activeAtLeast <= BigInt(this.active.generation)) return;
		if (activeAtLeast > this.supersededBelow) this.supersededBelow = activeAtLeast;
		this.supersessions += 1;
	}

	/** The store reported that `generation` is not active, so a later one is. */
	private markNotActive(generation: string | undefined): void {
		this.markSuperseded(generation === undefined ? undefined : BigInt(generation) + 1n);
	}

	private async loadPointer(): Promise<void> {
		if (this.sticky) throw new PolicyUnavailableError(this.sticky);
		let startedAt = this.readElapsed();
		let epoch = this.installEpoch;
		let marks = this.supersessions;
		let reread = false;
		while (true) {
			let pointer: ActivePolicyPointer;
			try {
				pointer = await this.store.readActivePointer();
			} catch (error) {
				if (isPolicyStoreRowError(error)) this.stickyFail("POINTER_INVALID", { error });
				throw this.unreachable(error);
			}
			const generation = parseCounter(pointer?.generation);
			const digestOk =
				pointer?.generation === "0"
					? pointer.digest === null
					: typeof pointer?.digest === "string" && POLICY_DIGEST.test(pointer.digest);
			if (generation === undefined || !digestOk) this.stickyFail("POINTER_INVALID");
			const activeGeneration = BigInt(this.active.generation);
			if (this.installEpoch !== epoch && generation < activeGeneration && !reread) {
				reread = true;
				startedAt = this.readElapsed();
				epoch = this.installEpoch;
				marks = this.supersessions;
				continue;
			}
			if (generation < activeGeneration) {
				if (this.installEpoch !== epoch) return;
				this.stickyFail("POINTER_REGRESSED");
			}
			if (generation === activeGeneration) {
				if (pointer.digest !== this.active.digest) this.stickyFail("POINTER_DIGEST_MISMATCH");
				if (this.isSuperseded(this.active.generation)) {
					// A read that started before the report is not evidence that this generation is active.
					if (this.supersessions !== marks) {
						if (reread) return;
						reread = true;
						startedAt = this.readElapsed();
						epoch = this.installEpoch;
						marks = this.supersessions;
						continue;
					}
					this.supersededBelow = activeGeneration;
				}
				const wall = this.wallNow();
				this.active.confirmedAtElapsed = Math.max(this.active.confirmedAtElapsed, startedAt);
				this.active.confirmedAt = wall;
				this.active.stale = false;
				return;
			}
			await this.installPointer(pointer, startedAt);
			return;
		}
	}

	private async installPointer(pointer: ActivePolicyPointer, startedAt: number): Promise<void> {
		const digest = pointer.digest;
		if (digest === null) this.stickyFail("POINTER_INVALID");
		let stored: StoredPolicyVersion | undefined;
		try {
			stored = await this.store.readVersion({ digest });
		} catch (error) {
			if (isPolicyStoreRowError(error)) this.stickyFail("VERSION_INVALID", { error });
			throw this.unreachable(error);
		}
		if (!stored) this.stickyFail("VERSION_INVALID");
		const prepared = this.prepare(stored);
		if (typeof prepared === "string") this.stickyFail("VERSION_INVALID");
		if (BigInt(pointer.generation) <= BigInt(this.active.generation)) return;
		const next = this.makeGeneration(prepared, pointer.generation, startedAt);
		this.assignGeneration(next);
	}

	private async runtimeFor(tenantId: string): Promise<SharingRuntimeView> {
		return (await this.pinTenant(tenantId)).entry.runtime;
	}

	/**
	 * A fresh tenant entry with the generation it was built for, taken in one turn. The pair comes
	 * from the load itself, so another tenant that evicts the entry afterwards changes nothing here.
	 */
	private async pinTenant(tenantId: string): Promise<PinnedTenant> {
		for (let attempt = 0; attempt < POINTER_LOAD_ATTEMPTS; attempt += 1) {
			await this.ensureFresh();
			const pinned = await this.ensureTenant(tenantId);
			// A report that arrived while the tenant was loading supersedes the generation it was
			// built for: refresh again rather than decide under it.
			if (pinned && !this.isSuperseded(pinned.entry.generation)) return pinned;
		}
		throw new PolicyUnavailableError("STALE");
	}

	/** `undefined` when the active generation is known to be superseded: refresh it first. */
	private async ensureTenant(tenantId: string): Promise<PinnedTenant | undefined> {
		const failed = this.tenantFailures.get(tenantId);
		if (failed) throw new PolicyUnavailableError(failed);
		const now = this.readElapsed();
		const cached = this.active.tenants.get(tenantId);
		if (
			cached &&
			!cached.stale &&
			cached.generation === this.active.generation &&
			now - cached.confirmedAtElapsed < this.refreshIntervalMs
		) {
			return Object.freeze({ active: this.active, entry: cached });
		}
		// Serve a load's own result, never a later cache lookup: another tenant may have evicted the
		// entry already. A load that was discarded, or that an invalidation or a newer generation
		// overtook before this caller resumed, is not served: load again, a bounded number of times.
		for (let attempt = 0; attempt < TENANT_LOAD_ATTEMPTS; attempt += 1) {
			const load = await this.loadTenant(tenantId);
			const after = this.tenantFailures.get(tenantId);
			if (after) throw new PolicyUnavailableError(after);
			if (this.isSuperseded(this.active.generation)) return undefined;
			if (load.kind === "tolerated") {
				// The store is unreachable. Only an entry still cached may stand in for it.
				const entry = this.active.tenants.get(tenantId);
				if (!entry || entry.stale) throw new PolicyUnavailableError("STORE_UNREACHABLE");
				return Object.freeze({ active: this.active, entry });
			}
			if (load.kind === "loaded" && this.isCurrentLoad(tenantId, load)) {
				return Object.freeze({ active: load.active, entry: load.entry });
			}
		}
		throw new PolicyUnavailableError("STALE");
	}

	/**
	 * Whether a finished load still describes the tenant. The entry may already be evicted, and an
	 * invalidation marks only a cached entry stale, so the epoch is compared as well.
	 */
	private isCurrentLoad(tenantId: string, { active, entry }: PinnedTenant): boolean {
		return (
			!this.tenantFailures.has(tenantId) &&
			active === this.active &&
			entry.generation === this.active.generation &&
			!entry.stale &&
			!this.isSuperseded(entry.generation) &&
			entry.epoch === (this.tenantEpochs.get(tenantId) ?? 0)
		);
	}

	private loadTenant(tenantId: string): Promise<TenantLoad> {
		let flight = this.tenantFlights.get(tenantId);
		if (!flight) {
			flight = this.readTenant(tenantId)
				.catch((error: unknown) => {
					throw this.classifyLoadFailure(error, tenantId);
				})
				.finally(() => {
					if (this.tenantFlights.get(tenantId) === flight) this.tenantFlights.delete(tenantId);
				});
			this.tenantFlights.set(tenantId, flight);
		}
		const confirmedAt =
			this.active.tenants.get(tenantId)?.confirmedAtElapsed ?? this.active.confirmedAtElapsed;
		return flight.then<TenantLoad, TenantLoad>(undefined, (error: unknown) => {
			const entry = this.active.tenants.get(tenantId);
			// An entry a local invalidation marked stale is not served from the staleness window.
			if (
				(!entry || entry.stale) &&
				error instanceof RefreshFailure &&
				error.reason === "STORE_UNREACHABLE"
			) {
				throw error.unavailable();
			}
			this.tolerate(error, entry?.confirmedAtElapsed ?? confirmedAt);
			return TOLERATED;
		});
	}

	private async readTenant(tenantId: string): Promise<TenantRead> {
		const failed = this.tenantFailures.get(tenantId);
		if (failed) throw new PolicyUnavailableError(failed);
		let startedAt = this.readElapsed();
		let epoch = this.tenantEpochs.get(tenantId) ?? 0;
		let reread = false;
		while (true) {
			let revisionText: string;
			try {
				revisionText = await this.store.readTenantRolesRevision({ tenantId });
			} catch (error) {
				if (isPolicyStoreRowError(error)) {
					this.failTenant(tenantId, "TENANT_ROLES_INVALID", { error });
				}
				throw this.unreachable(error, tenantId);
			}
			const revision = parseCounter(revisionText);
			if (revision === undefined) this.failTenant(tenantId, "TENANT_ROLES_INVALID");
			const entry = this.active.tenants.get(tenantId);
			const current = entry ? parseCounter(entry.revision) : 0n;
			if (entry && current !== undefined && revision < current) {
				if ((this.tenantEpochs.get(tenantId) ?? 0) !== epoch && !reread) {
					reread = true;
					startedAt = this.readElapsed();
					epoch = this.tenantEpochs.get(tenantId) ?? epoch;
					continue;
				}
				if ((this.tenantEpochs.get(tenantId) ?? 0) === epoch) {
					this.failTenant(tenantId, "REVISION_REGRESSED");
				}
				return DISCARDED;
			}
			if (
				entry &&
				revisionText === entry.revision &&
				entry.generation === this.active.generation &&
				(this.tenantEpochs.get(tenantId) ?? 0) === epoch
			) {
				const wall = this.wallNow();
				entry.confirmedAtElapsed = Math.max(entry.confirmedAtElapsed, startedAt);
				entry.confirmedAt = wall;
				entry.stale = false;
				this.active.tenants.set(tenantId, entry);
				return { kind: "loaded", active: this.active, entry };
			}
			let roles: TenantCustomRoles;
			try {
				roles = await this.store.readTenantRoles({ tenantId });
			} catch (error) {
				if (isPolicyStoreRowError(error)) {
					this.failTenant(tenantId, "TENANT_ROLES_INVALID", { error });
				}
				throw this.unreachable(error, tenantId);
			}
			if (!tenantEnvelope(roles, tenantId)) this.failTenant(tenantId, "TENANT_ROLES_INVALID");
			if ((this.tenantEpochs.get(tenantId) ?? 0) !== epoch) {
				if (reread) return DISCARDED;
				reread = true;
				startedAt = this.readElapsed();
				epoch = this.tenantEpochs.get(tenantId) ?? epoch;
				continue;
			}
			const latest = this.active.tenants.get(tenantId);
			if (
				latest &&
				parseCounter(roles.revision) !== undefined &&
				BigInt(roles.revision) < BigInt(latest.revision)
			) {
				return DISCARDED;
			}
			return this.installTenant(tenantId, roles, startedAt, epoch);
		}
	}

	private failTenant(
		tenantId: string,
		reason: PolicyUnavailableReason,
		origin?: { readonly error: unknown },
	): never {
		this.tenantFailures.set(tenantId, reason);
		if (origin) this.report(origin.error, reason, tenantId);
		throw new RefreshFailure(reason, true, origin);
	}

	private installTenant(
		tenantId: string,
		roles: TenantCustomRoles,
		startedAt: number,
		epoch: number,
	): TenantRead {
		const version = `${this.active.generation}:${this.active.digest};tenant-roles:${roles.revision}`;
		const classified = classifyCustomRoles(
			this.active.policy,
			this.active.resources,
			roles,
			version,
		);
		const runtime = this.runtimeFromClassification(classified, roles.revision, version);
		const views = classified.views;
		if ((this.tenantEpochs.get(tenantId) ?? 0) !== epoch) return DISCARDED;
		const entry: TenantEntry = {
			revision: roles.revision,
			epoch,
			confirmedAtElapsed: startedAt,
			confirmedAt: this.wallNow(),
			stale: false,
			generation: this.active.generation,
			runtime,
			roles,
			views,
		};
		this.active.tenants.set(tenantId, entry);
		return { kind: "loaded", active: this.active, entry };
	}

	private runtimeFromClassification(
		classified: ClassifiedCustomRoles,
		revision: string,
		version: string,
	): SharingRuntimeView {
		return buildClassifiedTenantRuntime(this.shared, this.active, classified, revision, version);
	}

	private invalidateTenant(tenantId: string): void {
		const next = (this.tenantEpochs.get(tenantId) ?? 0) + 1;
		this.tenantEpochs.set(tenantId, next);
		const entry = this.active.tenants.get(tenantId);
		if (!entry) return;
		entry.epoch = next;
		entry.stale = true;
		this.active.tenants.set(tenantId, entry);
	}

	/**
	 * Read access for previews and custom-role administration. They act on the generation they
	 * pin and report back only `invalidateTenant` and `markNotActive`; refresh, publish, install
	 * and every epoch stay here.
	 */
	private sessionAccess(): ImpactPreviewSessionAccess & CustomRoleSessionAccess {
		const access: ImpactPreviewSessionAccess & CustomRoleSessionAccess = {
			shared: this.shared,
			store: this.store,
			ensureFresh: () => this.ensureFresh(),
			active: () => this.active,
			pinTenant: (tenantId) => this.pinTenant(tenantId),
			loadPrepared: (digest) => this.loadPrepared(digest),
			prepareCandidate: (policy) => this.prepareCandidate(policy),
			invalidateTenant: (tenantId) => this.invalidateTenant(tenantId),
			markNotActive: (generation) => this.markNotActive(generation),
			wallNow: () => this.wallNow(),
			audit: (action, actor, fields, occurredAt) => this.audit(action, actor, fields, occurredAt),
		};
		return Object.freeze(access);
	}

	policies(): PolicyAdministration {
		const preview = new ImpactPreview(this.sessionAccess());
		const administration: PolicyAdministration = {
			saveDraft: (input) => this.saveDraft(input),
			readVersion: (input) => this.readVersion(input),
			listVersions: (input) => this.listVersions(input),
			listActivations: (input) => this.listActivations(input),
			diff: (input) => this.diff(input),
			previewImpact: (input) => preview.previewImpact(input),
			previewCustomRoles: (input) => preview.previewCustomRoles(input),
			publish: (input) => this.publish(input),
		};
		return Object.freeze(administration);
	}

	customRoles(): CustomRoleAdministration {
		return createCustomRoleAdministration(this.sessionAccess());
	}

	private async saveDraft(input: {
		readonly policy: RolebookPolicy;
		readonly label?: string;
		readonly actor: ResourceRef;
	}) {
		const source = ownDataRecord(input);
		const actor = actorOf(source?.actor);
		if (!actor) return Object.freeze({ ok: false as const, code: "INVALID_ACTOR" as const });
		const labelResult = draftLabel(source?.label, source?.policy);
		if (labelResult === "invalid")
			return Object.freeze({ ok: false as const, code: "INVALID_LABEL" as const });
		let policy: RolebookPolicy;
		try {
			policy = definePolicy(source?.policy as never);
		} catch (error) {
			const reason = error instanceof Error ? error.message : "Invalid policy";
			return Object.freeze({
				ok: false as const,
				code: "POLICY_INVALID" as const,
				reason: reason.length > 512 ? reason.slice(0, 512) : reason,
			});
		}
		const document = canonicalPolicyJson(policy);
		const validated = validateVersion(document, this.catalog, this.required);
		if (!validated.ok) {
			return Object.freeze(
				validated.reason === undefined
					? { ok: false as const, code: validated.code }
					: { ok: false as const, code: validated.code, reason: validated.reason },
			);
		}
		const digest = policyDigest(validated.policy);
		await this.ensureFresh();
		const occurredAt = this.wallNow();
		const status = await this.store.saveVersion({
			version: Object.freeze({
				digest,
				document,
				...(labelResult === undefined ? {} : { label: labelResult }),
				createdAt: occurredAt,
				createdBy: actor,
			}),
			audit: this.audit("policy.version_saved", actor, { digest }, occurredAt),
		});
		return Object.freeze({
			ok: true as const,
			code: status === "saved" ? ("SAVED" as const) : ("EXISTS" as const),
			digest,
		});
	}

	private async readVersion(input: { readonly digest: string }) {
		const digest = capturedDigest(ownDataRecord(input)?.digest);
		await this.ensureFresh();
		const stored = await this.store.readVersion({ digest });
		if (!stored) return Object.freeze({ ok: false as const, code: "VERSION_NOT_FOUND" as const });
		const prepared = this.prepare(stored);
		if (typeof prepared === "string")
			return Object.freeze({ ok: false as const, code: "VERSION_CORRUPT" as const });
		return Object.freeze({
			ok: true as const,
			code: "FOUND" as const,
			version: Object.freeze({
				digest: stored.digest,
				...(stored.label === undefined ? {} : { label: stored.label }),
				createdAt: stored.createdAt,
				createdBy: stored.createdBy,
			}),
			policy: prepared.policy,
			active: stored.digest === this.active.digest,
		});
	}

	private async listVersions(input: { readonly limit: number; readonly cursor?: string }) {
		const page = capturedPage(ownDataRecord(input));
		await this.ensureFresh();
		return this.store.listVersions(page);
	}

	private async listActivations(input: { readonly limit: number; readonly cursor?: string }) {
		const page = capturedPage(ownDataRecord(input));
		await this.ensureFresh();
		return this.store.listActivations(page);
	}

	private async diff(input: { readonly from: string | "active"; readonly to: string | "active" }) {
		const source = ownDataRecord(input);
		const fromToken = capturedEndpoint(source?.from);
		const toToken = capturedEndpoint(source?.to);
		await this.ensureFresh();
		// `"active"` resolves once, right after the refresh: a publish that lands while a version is
		// read cannot make the two endpoints name different generations. Equal digests share one read.
		const activeDigest = this.active.digest;
		const fromDigest = fromToken === "active" ? activeDigest : fromToken;
		const toDigest = toToken === "active" ? activeDigest : toToken;
		const from = await this.loadPrepared(fromDigest);
		if (!("digest" in from)) return diffFailure(from.code);
		const to = toDigest === fromDigest ? from : await this.loadPrepared(toDigest);
		if (!("digest" in to)) return diffFailure(to.code);
		return Object.freeze({
			ok: true as const,
			code: "DIFFED" as const,
			diff: diffPolicies(from.policy, to.policy),
		});
	}

	/**
	 * A candidate document validated as `saveDraft` validates one and prepared in memory, for a
	 * preview only: no version row and no audit event are written.
	 */
	private prepareCandidate(policy: unknown): PreparedCandidate {
		let defined: RolebookPolicy;
		try {
			defined = definePolicy(policy as never);
		} catch {
			return Object.freeze({ ok: false as const, code: "POLICY_INVALID" as const });
		}
		const document = canonicalPolicyJson(defined);
		const validated = validateVersion(document, this.catalog, this.required);
		if (!validated.ok)
			return Object.freeze({
				ok: false as const,
				code:
					validated.code === "DEFINITION_INCOMPATIBLE"
						? ("DEFINITION_INCOMPATIBLE" as const)
						: ("POLICY_INVALID" as const),
			});
		const prepared = this.prepare({
			digest: policyDigest(validated.policy),
			document,
			createdAt: new Date(0),
			createdBy: { type: "rolebook", id: "preview" },
		});
		return typeof prepared === "string"
			? Object.freeze({ ok: false as const, code: "DEFINITION_INCOMPATIBLE" as const })
			: prepared;
	}

	private loadPrepared(digest: string): Promise<LoadedVersion> {
		return loadPreparedVersion(this.store, this.catalog, this.required, digest);
	}

	private async publish(input: {
		readonly digest: string;
		readonly expectedGeneration: string;
		readonly actor: ResourceRef;
	}) {
		const source = ownDataRecord(input);
		const actor = actorOf(source?.actor);
		if (!actor) return Object.freeze({ ok: false as const, code: "INVALID_ACTOR" as const });
		const digest = capturedDigest(source?.digest);
		const expectedGeneration =
			typeof source?.expectedGeneration === "string" ? source.expectedGeneration : "";
		// Do not join an in-flight pointer refresh. A publish has to be able to install while that
		// read is still outstanding; the refresh then discards a pointer older than this install.
		if (this.sticky) throw new PolicyUnavailableError(this.sticky);
		this.readElapsed();
		const stored = await this.store.readVersion({ digest });
		if (!stored) return Object.freeze({ ok: false as const, code: "VERSION_NOT_FOUND" as const });
		const prepared = this.prepare(stored);
		if (prepared === "DEFINITION_INCOMPATIBLE") {
			return Object.freeze({ ok: false as const, code: "DEFINITION_INCOMPATIBLE" as const });
		}
		if (typeof prepared === "string") {
			return Object.freeze({ ok: false as const, code: "VERSION_CORRUPT" as const });
		}
		if (!inheritedInvitationsSafe(prepared.policy, prepared.resources, "publish"))
			return Object.freeze({ ok: false as const, code: "DEFINITION_INCOMPATIBLE" as const });
		const occurredAt = this.wallNow();
		const result = await this.store.activate({
			digest,
			expectedGeneration,
			activatedAt: occurredAt,
			activatedBy: actor,
			audit: this.audit("policy.activated", actor, { digest }, occurredAt),
		});
		if (result.status === "activated") {
			const startedAt = this.readElapsed();
			if (BigInt(result.generation) > BigInt(this.active.generation)) {
				this.assignGeneration(this.makeGeneration(prepared, result.generation, startedAt));
			}
			return Object.freeze({
				ok: true as const,
				code: "ACTIVATED" as const,
				generation: result.generation,
				digest,
			});
		}
		if (result.status === "conflict") {
			this.markSuperseded(parseCounter(result.generation));
			return Object.freeze({
				ok: false as const,
				code: "GENERATION_CONFLICT" as const,
				activeGeneration: result.generation,
			});
		}
		if (result.status === "already_active") {
			return Object.freeze({
				ok: false as const,
				code: "ALREADY_ACTIVE" as const,
				activeGeneration: result.generation,
			});
		}
		if (result.status === "exhausted") {
			return Object.freeze({ ok: false as const, code: "GENERATION_EXHAUSTED" as const });
		}
		return Object.freeze({ ok: false as const, code: "VERSION_NOT_FOUND" as const });
	}

	forTenant<TResources extends SharingResourceConfigurations>(
		context: TenantContext,
	): TenantSharing<TResources> {
		const captured = captureTenantContext(context);
		const malformed = malformedContext(captured);
		return tenantSharingFrom<TResources>(
			{
				authorize: (input) => this.authorize(captured, malformed, input),
				execute: (command) => this.execute(captured, malformed, command),
				executeWithHooks: (command, hooks) => this.execute(captured, malformed, command, hooks),
				resources: () => this.active.base.access.resources,
				...(executionLookupSupported(this.active.base.access.resources)
					? {
							lookupExecution: (command: SharingCommand<SharingResourceConfigurations>) =>
								this.lookupExecution(captured, malformed, command),
						}
					: {}),
				listAccessible: (input) => this.list(captured, malformed, input),
				listAccess: (input) => this.listAccessOf(captured, malformed, input),
				describeAccess: (input) => this.describe(captured, malformed, input),
				previewCommand: async (command) =>
					malformed
						? Object.freeze({ ok: false as const, code: "NOT_FOUND_OR_DENIED" })
						: previewCommand(() => this.runtimeFor(captured.tenantId), captured, command),
				listSubjectAccess: async (input) => {
					if (malformed)
						throw new AccessibleListingError("UNKNOWN_RESOURCE_TYPE", "invalid context");
					// The subject's pages decide under the policy stored in each page's own snapshot, exactly
					// as `listAccess()` does; each description is the instance's own `describeAccess()`.
					return listSubjectAccess(
						{
							list: (context, query) =>
								listAccessEvidence(this.active.base.access, context, query, this.listing(false)),
							describe: (context, query) => this.describe(context, false, query),
						},
						this.shared.cursors,
						captured,
						input,
					);
				},
				permissions: (input) => this.permissionsOf(captured, malformed, input),
				auditHistory: (input) => this.auditHistory(captured, malformed, input),
				// A malformed context never reaches `pin`: inspection answers it before any provider work.
				explain: (input) =>
					explainInspection(
						{
							inspection: this.shared.inspection,
							catalog: this.catalog,
							pin: async (tenantId) => (await this.runtimeFor(tenantId)).access,
						},
						captured,
						input,
					),
			},
			// Observes the final public value, after `PolicyUnavailableError` conversions above.
			this.shared.diagnostics,
			this.shared.governance
				? createGovernedSharing(
						captured,
						this.shared.governance,
						getVersionedTransactionRuntime(this),
						{
							cursors: this.shared.cursors.governanceRequests,
							governanceInspect: governanceInspectFor(this.catalog),
						},
					)
				: undefined,
		);
	}

	private async authorize(
		context: TenantContext,
		malformed: boolean,
		input: { readonly resource: ResourceKey; readonly action: string },
	) {
		const source = ownDataRecord(input);
		const resource = snapshotResource(source?.resource);
		const action = source?.action;
		let used: SharingRuntimeView | undefined;
		const run = async (evidence?: { evaluatedAt?: number }) => {
			if (!resource || typeof action !== "string") {
				return Object.freeze({ allowed: false as const, code: "NOT_FOUND_OR_DENIED" as const });
			}
			const snap = Object.freeze({ resource, action });
			const runtime = malformed ? this.active.base : await this.runtimeFor(context.tenantId);
			used = runtime;
			return authorize(runtime.access, context, snap, evidence);
		};
		return this.shared.decisionAudit && !malformed
			? auditedAuthorization(
					this.shared.decisionAudit,
					this.shared.clock,
					context,
					resource,
					action,
					run,
					() => used?.access,
				)
			: run();
	}

	private async execute(
		context: TenantContext,
		malformed: boolean,
		command: SharingCommand<SharingResourceConfigurations>,
		hooks?: MutationTransactionHooks,
	) {
		const captured = captureSharingCommand(command);
		if (!captured.ok) return captured;
		try {
			remainingMutationBudget(hooks?.deadline);
			const runtime = malformed ? this.active.base : await this.runtimeFor(context.tenantId);
			// Resolving the runtime spends the same budget the write does.
			const result = await executeCaptured(runtime.execution, context, captured.command, hooks);
			if (!result.ok && result.code === "POLICY_GENERATION_CHANGED")
				this.markNotActive(runtime.access.expectedPolicy?.generation);
			if (!result.ok && result.code === "TENANT_ROLES_CHANGED")
				this.invalidateTenant(context.tenantId);
			return result;
		} catch (error) {
			if (error instanceof PolicyUnavailableError) {
				return Object.freeze({ ok: false as const, code: "POLICY_UNAVAILABLE" as const });
			}
			throw error;
		}
	}

	/**
	 * `lookupExecution` on the runtime `execute` would use. A context that does not capture never
	 * loads a tenant: it is refused before the read. A runtime that cannot load answers
	 * `POLICY_UNAVAILABLE`, as `execute` does; nothing is retried or written.
	 */
	private async lookupExecution(
		context: TenantContext,
		malformed: boolean,
		command: SharingCommand<SharingResourceConfigurations>,
	): Promise<SharingExecutionLookupResult> {
		const captured = captureSharingCommand(command);
		if (!captured.ok) return Object.freeze({ status: "refused" as const, code: captured.code });
		try {
			const runtime = malformed ? this.active.base : await this.runtimeFor(context.tenantId);
			return await lookupCaptured(runtime.execution, context, captured.command, async () => {
				const visible = await this.permissionsOf(context, malformed, {
					resource: captured.command.resource,
				});
				return visible.ok;
			});
		} catch (error) {
			if (error instanceof PolicyUnavailableError) {
				return Object.freeze({ status: "refused" as const, code: "POLICY_UNAVAILABLE" as const });
			}
			throw error;
		}
	}

	/**
	 * Strict pages decide under the policy stored in their own snapshot. The request goes to the
	 * canonical entry untouched, which captures and checks it (limit, type, action, cursor) against
	 * the fixed catalog of the base runtime before any await, exactly as plain sharing does, so a
	 * stale cache can neither block nor decide a page and a malformed cursor is `INVALID_CURSOR`.
	 */
	private list(
		context: TenantContext,
		malformed: boolean,
		input: {
			readonly type: string;
			readonly action: string;
			readonly limit: number;
			readonly cursor?: string;
		},
	) {
		return listAccessible(this.active.base.access, context, input, this.listing(malformed));
	}

	/**
	 * Strict `listAccess()` pages, like `listAccessible()`, read the stored policy pointer, version
	 * and tenant custom roles inside the page's own snapshot and decide under exactly that state,
	 * so every entry carries that page's `policyVersion`. Stored state the instance's refresh would
	 * refuse, including a generation below this instance's active one (a regressed store), is
	 * `AccessListingUnavailableError` with reason `policy_evidence_missing`; an instance that already
	 * refuses to serve answers `PolicyUnavailableError` before any page opens. As for `listAccessible()`, the cursor is sealed with
	 * the instance's shared keys and is not bound to a policy version: after a policy change the
	 * next page continues from the same position and is evaluated under the new policy.
	 */
	private listAccessOf(
		context: TenantContext,
		malformed: boolean,
		input: { readonly type: string; readonly limit: number; readonly cursor?: string },
	) {
		return listAccess(this.active.base.access, context, input, this.listing(malformed));
	}

	/** The versioned half of a strict page; a malformed context opens no page at all. */
	private listing(malformed: boolean): VersionedListing | undefined {
		const bridge = this.pageBridge;
		if (malformed || !bridge) return undefined;
		return Object.freeze({
			bridge,
			admit: (tenantId: string) => this.pageFloor(tenantId),
			observe: (tenantId: string, state: ObservedPolicy) => this.observePage(tenantId, state),
		});
	}

	/**
	 * The floor a strict page must meet, read before it opens. The instance's sticky and per-tenant
	 * failures refuse the page exactly as they refuse every other operation; the floor itself
	 * combines the active generation and digest, the cached tenant role revision, and the highest
	 * state earlier strict pages were decided under.
	 */
	private pageFloor(tenantId: string): PolicyFloor {
		if (this.sticky) throw new PolicyUnavailableError(this.sticky);
		const failed = this.tenantFailures.get(tenantId);
		if (failed) throw new PolicyUnavailableError(failed);
		let generation = BigInt(this.active.generation);
		let digest: string | null = this.active.digest;
		const page = this.pageGeneration;
		if (page && page.generation > generation) ({ generation, digest } = page);
		else if (page && page.generation === generation && digest === null) digest = page.digest;
		const cached = this.active.tenants.get(tenantId);
		const cachedRevision = cached ? parseCounter(cached.revision) : undefined;
		const observed = this.pageTenantRevisions.get(tenantId) ?? 0n;
		const tenantRevision =
			cachedRevision !== undefined && cachedRevision > observed ? cachedRevision : observed;
		return Object.freeze({ generation, digest, tenantRevision });
	}

	/** A successful strict page raises the generation and tenant-revision floors it observed. */
	private observePage(tenantId: string, state: ObservedPolicy): void {
		const page = this.pageGeneration;
		if (!page || state.generation > page.generation)
			this.pageGeneration = Object.freeze({ generation: state.generation, digest: state.digest });
		if (state.tenantRevision > (this.pageTenantRevisions.get(tenantId) ?? 0n))
			this.pageTenantRevisions.set(tenantId, state.tenantRevision);
	}

	/** Called once by `createVersionedSharing`, right after the bridge is registered. */
	bindPageBridge(bridge: VersionedTransactionRuntime): void {
		if (this.pageBridge) throw new TypeError("Page bridge already bound");
		this.pageBridge = bridge;
	}

	listingRuntime() {
		const versioned = this.listing(false);
		if (!versioned) throw new TypeError("Missing versioned page bridge");
		return { access: this.active.base.access, versioned };
	}

	private async describe(
		context: TenantContext,
		malformed: boolean,
		input: { readonly resource: ResourceKey },
	) {
		const source = ownDataRecord(input);
		const resource = snapshotResource(source?.resource);
		if (!resource)
			return Object.freeze({ ok: false as const, code: "NOT_FOUND_OR_DENIED" as const });
		const runtime = malformed ? this.active.base : await this.runtimeFor(context.tenantId);
		return describeAccess(runtime.access, context, Object.freeze({ resource }));
	}

	private async permissionsOf(
		context: TenantContext,
		malformed: boolean,
		input: { readonly resource: ResourceKey },
	) {
		const source = ownDataRecord(input);
		const resource = snapshotResource(source?.resource);
		if (!resource)
			return Object.freeze({ ok: false as const, code: "NOT_FOUND_OR_DENIED" as const });
		const runtime = malformed ? this.active.base : await this.runtimeFor(context.tenantId);
		return permissions(runtime.access, context, Object.freeze({ resource }));
	}

	private async auditHistory(
		context: TenantContext,
		malformed: boolean,
		input: { readonly resource: ResourceKey; readonly limit: number; readonly cursor?: string },
	) {
		// Own-data copies taken before the runtime await, handed to the canonical entry as captured:
		// it checks limit, resource type and cursor in its own order, so a malformed value is
		// refused (`INVALID_CURSOR` for a cursor that is not a string) instead of read as absent.
		const source = ownDataRecord(input);
		const captured = Object.freeze({
			resource: ownDataRecord(source?.resource),
			limit: source?.limit,
			cursor: source?.cursor,
		}) as unknown as Parameters<typeof auditHistory>[2];
		const runtime = malformed ? this.active.base : await this.runtimeFor(context.tenantId);
		return auditHistory(runtime.access, context, captured);
	}

	api<
		TResources extends SharingResourceConfigurations,
	>(): VersionedResourceSharingWithDiagnostics<TResources> {
		const diagnostics = this.shared.diagnostics;
		return Object.freeze({
			forTenant: (context: TenantContext) => this.forTenant<TResources>(context),
			...adminReads<TResources>((context) => this.forTenant<TResources>(context)),
			policies: this.policies(),
			customRoles: this.customRoles(),
			current: () => this.current(),
			refresh: () => this.refresh(),
			inspectionEnabled: this.shared.inspection !== undefined,
			...(this.shared.decisionAudit && { decisionAuditMetrics: this.shared.decisionAudit.metrics }),
			// Synchronous, like `current()`; reads counters only and never touches policy state.
			diagnostics: () => diagnostics?.snapshot() ?? disabledSharingDiagnostics(),
		});
	}
}

function draftLabel(label: unknown, policy: unknown): string | undefined | "invalid" {
	if (label !== undefined) {
		return typeof label === "string" && label.length >= 1 && label.length <= MAX_POLICY_LABEL_LENGTH
			? label
			: "invalid";
	}
	const version =
		policy && typeof policy === "object" ? (policy as { version?: unknown }).version : undefined;
	if (version === undefined) return undefined;
	return typeof version === "string" &&
		version.length >= 1 &&
		version.length <= MAX_POLICY_LABEL_LENGTH
		? version
		: "invalid";
}

function validPointer(pointer: ActivePolicyPointer): boolean {
	if (parseCounter(pointer?.generation) === undefined) return false;
	if (pointer.generation === "0") return pointer.digest === null;
	return typeof pointer.digest === "string" && POLICY_DIGEST.test(pointer.digest);
}

/** Create sharing that evaluates the store's active policy and per-tenant custom roles. */
export async function createVersionedSharing<TResources extends SharingResourceConfigurations>(
	options: CreateVersionedSharingOptions<TResources>,
): Promise<VersionedResourceSharingWithDiagnostics<TResources>> {
	const policyStore = options.policyStore;
	const issuer = qualifiedPolicyIssuer(policyStore);
	// One snapshot of the definition for validation, the governance binding, the runtime and the
	// storage claim.
	const input = snapshotDefinitionInput(options.definition ?? {});
	const shared: SharingShared = Object.freeze({
		...captureSharingOptions(options, input.resources as SharingResourceConfigurations, {
			store: policyStore,
		}),
		...(issuer === undefined ? {} : { policyIssuer: issuer }),
	});
	const refreshIntervalMs = integerOption(options.refreshIntervalMs, 5_000, 100, 60_000);
	const maxStalenessMs = stalenessOption(options.maxStalenessMs, refreshIntervalMs);
	const tenantCacheSize = integerOption(options.tenantCacheSize, 1_024, 1, 65_536);
	const seed = options.seed ?? "activate-if-empty";
	if (seed !== "activate-if-empty" && seed !== "require-active")
		throw new PolicyStoreError("INVALID_OPTIONS");
	const requiredInput = options.requiredPolicyRoles ?? [];
	if (!Array.isArray(requiredInput) || requiredInput.length > 128)
		throw new PolicyStoreError("INVALID_OPTIONS");
	const required = requiredInput.slice();
	if (required.some((role) => typeof role !== "string" || !POLICY_NAME.test(role))) {
		throw new PolicyStoreError("INVALID_OPTIONS");
	}
	if (options.monotonicNow !== undefined && typeof options.monotonicNow !== "function") {
		throw new PolicyStoreError("INVALID_OPTIONS");
	}
	if (options.onSeedDrift !== undefined && typeof options.onSeedDrift !== "function") {
		throw new PolicyStoreError("INVALID_OPTIONS");
	}
	if (options.onInternalError !== undefined && typeof options.onInternalError !== "function") {
		throw new PolicyStoreError("INVALID_OPTIONS");
	}
	if (!policyStore) throw new PolicyStoreError("INVALID_OPTIONS");
	const resources = input.resources as SharingResourceConfigurations | undefined;
	if (!resources || typeof resources !== "object") throw new PolicyStoreError("ADAPTER_NOT_FENCED");
	for (const configuration of Object.values(resources)) {
		if (configuration?.adapter?.policyFence !== "enforced")
			throw new PolicyStoreError("ADAPTER_NOT_FENCED");
	}
	const definition = defineSharing(input as never);
	if (
		Object.keys(definition.policy.roles).some((name) => name.startsWith(CUSTOM_POLICY_ROLE_PREFIX))
	) {
		throw new PolicyStoreError("SEED_INVALID");
	}
	for (const role of required) {
		if (!Object.hasOwn(definition.policy.roles, role)) throw new PolicyStoreError("SEED_INVALID");
	}
	const monotonicNow = options.monotonicNow ?? (() => performance.now());
	const probe = monotonicNow();
	if (typeof probe !== "number" || !Number.isFinite(probe)) {
		throw new PolicyStoreError("INVALID_OPTIONS", "monotonicNow must return a finite number");
	}
	const startedWall = shared.clock.now();
	if (!(startedWall instanceof Date) || !Number.isFinite(startedWall.getTime())) {
		throw new PolicyStoreError("INVALID_OPTIONS", "clock.now() must return a finite Date");
	}
	const seedDigest = policyDigest(definition.policy);
	let pointer = await policyStore.readActivePointer();
	if (!validPointer(pointer)) throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
	if (pointer.generation === "0") {
		if (seed === "require-active") throw new PolicyStoreError("NO_ACTIVE_POLICY");
		if (!inheritedInvitationsSafe(definition.policy, definition.resources, "publish"))
			throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
		const document = canonicalPolicyJson(definition.policy);
		const version = Object.freeze({
			digest: seedDigest,
			document,
			...(definition.policy.version === undefined ? {} : { label: definition.policy.version }),
			createdAt: startedWall,
			createdBy: SEED_ACTOR,
		});
		const id: unknown = shared.ids.next();
		if (!validAuditEventId(id))
			throw new TypeError("Sharing id generator returned an invalid audit event id");
		await policyStore.saveVersion({
			version,
			audit: Object.freeze({
				id,
				action: "policy.version_saved",
				digest: seedDigest,
				actor: SEED_ACTOR,
				occurredAt: startedWall,
			}),
		});
		const activationId: unknown = shared.ids.next();
		if (!validAuditEventId(activationId)) {
			throw new TypeError("Sharing id generator returned an invalid audit event id");
		}
		const activated = await policyStore.activate({
			digest: seedDigest,
			expectedGeneration: "0",
			activatedAt: startedWall,
			activatedBy: SEED_ACTOR,
			audit: Object.freeze({
				id: activationId,
				action: "policy.activated",
				digest: seedDigest,
				actor: SEED_ACTOR,
				occurredAt: startedWall,
			}),
		});
		if (activated.status === "conflict") {
			pointer = await policyStore.readActivePointer();
			if (!validPointer(pointer) || pointer.generation === "0") {
				throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
			}
		} else if (activated.status === "activated" || activated.status === "already_active") {
			pointer = Object.freeze({ generation: activated.generation, digest: seedDigest });
		} else {
			throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
		}
	}
	if (pointer.digest === null) throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
	const stored = await policyStore.readVersion({ digest: pointer.digest });
	if (!stored) throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
	const prepared = prepareStoredVersion(definition.resources, required, stored);
	if (typeof prepared === "string") throw new PolicyStoreError("ACTIVE_VERSION_INVALID");
	const active: Generation = {
		...buildVersionedBase(shared, definition.resources, prepared, pointer.generation),
		confirmedAtElapsed: probe,
		confirmedAt: startedWall,
		stale: false,
		tenants: new TenantCache(tenantCacheSize),
	};
	const session = new VersionedSession(active, {
		shared,
		store: policyStore,
		catalog: definition.resources,
		required,
		refreshIntervalMs,
		maxStalenessMs,
		monotonicNow,
		...(options.onSeedDrift === undefined ? {} : { onSeedDrift: options.onSeedDrift }),
		...(options.onInternalError === undefined ? {} : { onInternalError: options.onInternalError }),
		seedDigest,
		highWater: probe,
		tenantCacheSize,
	});
	session.observeInitialDrift();
	const api = session.api<TResources>();
	const bridge: VersionedTransactionRuntime = Object.freeze({
		policyStore: policyStore,
		listingRuntime: () => session.listingRuntime(),
		definitionResources: definition.resources,
		buildFromStoredState(
			input: Parameters<VersionedTransactionRuntime["buildFromStoredState"]>[0],
		) {
			if (
				!validOpaqueId(input.tenantId) ||
				!validPointer(input.pointer) ||
				input.pointer.digest === null
			)
				throw new PolicyUnavailableError("POINTER_INVALID");
			if (!input.version) throw new PolicyUnavailableError("VERSION_INVALID");
			if (input.version.digest !== input.pointer.digest)
				throw new PolicyUnavailableError("POINTER_DIGEST_MISMATCH");
			if (!tenantEnvelope(input.tenantRoles, input.tenantId))
				throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
			const at = Date.parse(input.evaluatedAt);
			if (!Number.isFinite(at) || new Date(at).toISOString() !== input.evaluatedAt)
				throw new TypeError("Invalid transaction evaluation time");
			const prepared = prepareStoredVersion(definition.resources, required, input.version);
			if (typeof prepared === "string") throw new PolicyUnavailableError("VERSION_INVALID");
			const forbidden = (): never => {
				throw new TypeError("Transaction runtimes require transaction-loaded authority");
			};
			const transactionShared = Object.freeze({
				...shared,
				callbacks: Object.freeze({
					identity: Object.freeze({
						resolvePrincipal: async () => forbidden(),
						matchesInvitationRecipient: async () => forbidden(),
					}),
					invitationTokens: Object.freeze({ issue: forbidden, digest: forbidden }),
				}),
				clock: Object.freeze({ now: () => new Date(at) }),
			});
			const base = buildVersionedBase(
				transactionShared,
				definition.resources,
				prepared,
				input.pointer.generation,
			);
			const version = `${base.generation}:${base.digest};tenant-roles:${input.tenantRoles.revision}`;
			const classified = classifyCustomRoles(
				base.policy,
				base.resources,
				input.tenantRoles,
				version,
			);
			const runtime = buildClassifiedTenantRuntime(
				transactionShared,
				base,
				classified,
				input.tenantRoles.revision,
				version,
			);
			return Object.freeze({
				runtime,
				policyVersion: runtime.access.policyVersion ?? `${base.generation}:${base.digest}`,
				expectedPolicy: Object.freeze({
					generation: base.generation,
					tenantRolesRevision: input.tenantRoles.revision,
				}),
				readmissionCursors: shared.cursors.readmission,
				previewCandidate(
					candidate: import("./transaction-runtime-registry.js").ReadmissionCandidate,
				) {
					const roles = candidate.candidateCustomRoles ?? input.tenantRoles;
					if (!tenantEnvelope(roles, input.tenantId))
						throw new PolicyUnavailableError("TENANT_ROLES_INVALID");
					const catalog = candidate.candidateConfig
						? Object.fromEntries(
								Object.entries(candidate.candidateConfig).map(([type, config]) => {
									if (!Object.hasOwn(definition.resources, type))
										throw new TypeError("Unknown candidate resource");
									return [type, { ...config, adapter: definition.resources[type]?.adapter }];
								}),
							)
						: definition.resources;
					const definitionCandidate = defineSharing({
						policy: candidate.candidatePolicy,
						resources: catalog,
					} as never);
					const proposed = {
						policy: definitionCandidate.policy,
						resources: definitionCandidate.resources,
						generation: base.generation,
						digest: policyDigest(candidate.candidatePolicy),
					};
					const classifiedCandidate = classifyCustomRoles(
						proposed.policy,
						proposed.resources,
						roles,
						version,
					);
					return {
						runtime: buildClassifiedTenantRuntime(
							transactionShared,
							proposed,
							classifiedCandidate,
							roles.revision,
							version,
						),
						customRoleViews: classifiedCandidate.views,
					};
				},
				customRoleViews: classified.views,
			});
		},
	});
	registerVersionedTransactionRuntime(api, bridge);
	registerVersionedTransactionRuntime(session, bridge);
	session.bindPageBridge(bridge);
	// sharing.inheritance/1: after every validation and the store read, this instance's validated
	// definition claims its storage (inheriting for opted-in types, flat otherwise); a conflicting
	// instance throws here and leaves nothing claimed.
	claimDefinitionStorage(definition.resources, definition.policy);
	return api;
}
