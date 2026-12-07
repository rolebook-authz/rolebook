import type { ResourceRef } from "@rolebook/core";
/**
 * SQLite authenticated hierarchy control facade (C1 control-v4; packet v4 §§1–5). Applications
 * reach it only through the guarded public wrapper `createSqliteHierarchyControl` in
 * `inherited-sharing.ts` (sharing.inheritance/1); this factory itself is not a package export and
 * not reachable from the sharing bridge.
 *
 * Construction: ONE private capture (`captureSqliteHierarchyAuthority`) is made from
 * the command-facade options and shared by the command facade this control facade delegates
 * ordinary structure to — the same issuer object and its own E/I fences, bootstrap provider,
 * profile, configuration, epoch and immediate executor (SQLite keys are exact text: no codec).
 * There is no second runtime, clock, provider or identity resolver.
 *
 * Actor methods accept only the bounded actor, tenant and idempotency key; every server input is
 * derived. Each attempt is one registered `BEGIN IMMEDIATE` transaction (the database write lock
 * serializes every rank) in the C1 order
 * `B X → A X → H X → Gg S → bootstrap R S → G S → T S → E/I S → effect → J` with P empty. Every
 * non-applied result rolled back.
 */
import { validOpaqueId } from "@rolebook/sharing";
import {
	controlActivate,
	controlConfirmCorruption,
	controlConfirmReadCorruption,
	controlEnroll,
	controlAdoptBatch,
	snapshotPlacements,
	type AdoptionPlacement,
	controlHeightRepair,
	controlInventoryBatch,
	previewPublishReadmission,
	type ReadmissionPreviewInput,
	type ReadmissionPreviewResult,
	controlRelease,
	controlRotateAuthorityEpoch,
	type HierarchyConfirmationDetector,
	type HierarchyControlAuthority,
	type HierarchyControlCapture,
	type HierarchyControlJobResult,
	HierarchyControlOutcome,
	type HierarchyReadOriginPredicate,
	type HierarchyControlResult,
	HierarchyUnavailableError,
	isHierarchyUnavailableError,
} from "@rolebook/sharing/internal/transaction-runtime";
import { readSqliteGraphSnapshot, readSqliteGraphTeamType } from "./group-graph-sql.js";
import { lockSqliteTenantBootstrapRow } from "./hierarchy-bootstrap.js";
import {
	type CreateSqliteHierarchyCommandsOptions,
	captureSqliteHierarchyAuthority,
	type SqliteHierarchyAuthority,
	sqliteHierarchyCommandsFor,
} from "./hierarchy-commands.js";
import { unplacedResource } from "./hierarchy-placement.js";
import { registerInheritedCorruptionConfirmation } from "./hierarchy-reads.js";
import { sqliteControlSession } from "./hierarchy-store.js";
import { quoteIdentifier } from "./schema.js";
import {
	type ImmediateSqliteTransaction,
	isRetryableBusyError,
	withImmediateRetry,
} from "./sql.js";
import { resourceRow } from "./statements.js";

/** The owner row is the source of the resource's live incarnation. */
function initializedOwner(context: ReturnType<SqliteHierarchyAuthority["contextOf"]>): string {
	return `EXISTS (
 SELECT 1 FROM ${context.ownerTable} AS o
 WHERE o.tenant_id = r.${context.tenantColumn} AND o.resource_id = r.${context.idColumn}
 AND length(o.subject_type) > 0 AND length(o.subject_id) > 0 AND length(o.incarnation_id) > 0
 )`;
}
/** Per-transaction control authority, derived ONLY from the captured command backend. */
function controlAuthorityFor(
	authority: SqliteHierarchyAuthority,
	tx: ImmediateSqliteTransaction,
): HierarchyControlAuthority {
	const backend = authority.backendFor(tx);
	return Object.freeze({
		controlProfileId: backend.controlProfileId,
		issuer: backend.issuer,
		bootstrap: backend.bootstrap,
		readBootstrapRow: backend.readBootstrapRow,
		readPolicyIdentity: backend.readPolicyIdentity,
		buildRuntime: backend.buildRuntime,
		listRegisteredFamilies: backend.listRegisteredFamilies,
		readInstant: backend.readInstant,
		resolveIdentity: backend.resolveIdentity,
		fenceIdentities: backend.fenceIdentities,
		seal: backend.seal,
		unplacedResource: (tenantId: string) =>
			unplacedResource(
				authority.configuration.types.map((resourceType) => ({
					...authority.contextOf(resourceType),
					resourceType,
				})),
				quoteIdentifier(["main", authority.controlTables.link]),
				tx,
				tenantId,
			),
		async uninitializedResource(tenantId: string) {
			for (const type of authority.configuration.types) {
				const context = authority.contextOf(type);
				const rows = await tx.query(
					`SELECT 1 FROM ${context.resourceTable} r WHERE r.${context.tenantColumn}=? AND NOT ${initializedOwner(context)} LIMIT 1`,
					[tenantId],
				);
				if (rows.rows.length) return type;
			}
			return undefined;
		},
		async lockInitializedResource(tenantId: string, ref: ResourceRef) {
			const context = authority.contextOf(ref.type);
			const rows = await tx.query(
				`SELECT CASE WHEN ${initializedOwner(context)} THEN 1 ELSE 0 END AS initialized FROM ${context.resourceTable} r WHERE r.${context.tenantColumn}=? AND r.${context.idColumn}=?`,
				[tenantId, ref.id],
			);
			return Number(rows.rows[0]?.initialized) === 1;
		},
		session: sqliteControlSession(tx, authority.controlTables),
		// RC1 physical re-proof port: the same captured adapter context, the CURRENT transaction,
		// a plain row lookup of the exact tenant/resource key.
		async resourceExists(tenantId: string, ref: { readonly type: string; readonly id: string }) {
			return (await resourceRow(authority.contextOf(ref.type), tx, tenantId, ref.id)) !== undefined;
		},
		readTenantBootstrap: (tenantId: string) =>
			lockSqliteTenantBootstrapRow(authority.bootstrap, tx, tenantId),
		readGraphSnapshot: (tenantId: string) =>
			readSqliteGraphSnapshot(tx, authority.controlTables, tenantId),
		readGraphTeamType: (tenantId: string) =>
			readSqliteGraphTeamType(tx, authority.controlTables, tenantId),
		// SQLite has no tenant-key codec (exact text keys): nothing to bind.
		async bindTenantCodec() {},
	});
}

const controlFacades = new WeakSet<object>();
const controlOperations = new WeakMap<object, SqliteHierarchyControlOperations>();
const controlAuthorities = new WeakMap<object, SqliteHierarchyAuthority>();
const controlCommands = new WeakMap<object, object>();
const controlReadConfirmers = new WeakMap<
	object,
	(tenantId: string, predicate: HierarchyReadOriginPredicate) => Promise<HierarchyControlJobResult>
>();

/** Internal (owning tests only): this facade's same-capture read-origin confirmer. */
export function sqliteHierarchyControlReadConfirmerOf(
	facade: object,
):
	| ((
			tenantId: string,
			predicate: HierarchyReadOriginPredicate,
	  ) => Promise<HierarchyControlJobResult>)
	| undefined {
	return controlReadConfirmers.get(facade);
}

/** Internal (owning tests only): the command facade ordinary structure delegates to. */
export function sqliteHierarchyControlCommandsOf(facade: object): object | undefined {
	return controlCommands.get(facade);
}

/** Internal brand check (owning tests). */
export function isSqliteHierarchyControl(value: unknown): boolean {
	return typeof value === "object" && value !== null && controlFacades.has(value);
}

/** Internal (owning tests only): the capture the control facade was built from. */
export function sqliteHierarchyControlAuthorityOf(
	facade: object,
): SqliteHierarchyAuthority | undefined {
	return controlAuthorities.get(facade);
}

/**
 * Internal server/operator jobs of one control facade: never actor APIs, never on `forTenant`.
 * `rotateAuthorityEpoch` is the non-exported operator-only C1 rotation.
 */
export interface SqliteHierarchyControlOperations {
	runInventoryBatch(tenantId: string, batchSize?: number): Promise<HierarchyControlJobResult>;
	rotateAuthorityEpoch(
		tenantId: string,
		provider?: import("@rolebook/sharing").HierarchyEpochProvider,
	): Promise<HierarchyControlJobResult>;
	confirmCorruption(
		tenantId: string,
		detector: HierarchyConfirmationDetector,
	): Promise<HierarchyControlJobResult>;
}

export function sqliteHierarchyControlOperations(
	facade: object,
): SqliteHierarchyControlOperations | undefined {
	return controlOperations.get(facade);
}

/** One branded control facade over one private capture (see module comment). */
export function createSqliteHierarchyControl(options: CreateSqliteHierarchyCommandsOptions) {
	const authority = captureSqliteHierarchyAuthority(options);
	const commands = sqliteHierarchyCommandsFor(authority);
	const capture: HierarchyControlCapture = Object.freeze({
		configuration: authority.configuration,
		authorityEpoch: authority.authorityEpoch,
		configurationGeneration: authority.configurationGeneration,
		families: authority.families,
		policyStoreId: authority.policyStoreId,
	});
	const tenantKey = (tenantId: unknown): string => {
		if (!validOpaqueId(tenantId)) throw new TypeError("Invalid hierarchy control tenant");
		return tenantId;
	};

	/** One registered BEGIN IMMEDIATE attempt sequence; rolled-back outcomes map to their result. */
	const run = async <
		T extends HierarchyControlResult | HierarchyControlJobResult | ReadmissionPreviewResult,
	>(
		_enrollment: boolean,
		work: (control: HierarchyControlAuthority) => Promise<T>,
	): Promise<T> => {
		try {
			return await withImmediateRetry(
				authority.executor,
				async (tx) => {
					await authority.assertBindings(tx);
					return work(controlAuthorityFor(authority, tx));
				},
				authority.immediateRetry,
			);
		} catch (error) {
			if (error instanceof HierarchyControlOutcome) return error.result as T;
			if (isHierarchyUnavailableError(error)) throw error;
			// Exhausted SQLITE_BUSY retries: the closed refusal (as PostgreSQL 40001).
			if (isRetryableBusyError(error))
				throw new HierarchyUnavailableError("serialization_conflict", { cause: error });
			throw error;
		}
	};

	const facade = Object.freeze({
		configuration: authority.configuration,
		forTenant(scope: { readonly tenantId: string; readonly actor: ResourceRef }) {
			const tenantId = tenantKey(scope?.tenantId);
			const actor = scope?.actor;
			const type = actor?.type,
				id = actor?.id;
			if (!validOpaqueId(type) || !validOpaqueId(id))
				throw new TypeError("Invalid hierarchy control scope");
			const raw = Object.freeze({ type, id });
			const keyed = (input: { readonly idempotencyKey: string } | undefined) => {
				const idempotencyKey = input?.idempotencyKey;
				if (!validOpaqueId(idempotencyKey))
					throw new TypeError("Invalid hierarchy control idempotency key");
				return Object.freeze({ tenantId, actor: raw, idempotencyKey });
			};
			return Object.freeze({
				previewPublishReadmission(input: ReadmissionPreviewInput) {
					const candidate = structuredClone(input);
					return run(false, (control) =>
						previewPublishReadmission(control, capture, tenantId, raw, candidate),
					);
				},
				enroll(input: { readonly idempotencyKey: string }): Promise<HierarchyControlResult> {
					const request = keyed(input);
					return run(true, (control) => controlEnroll(control, capture, request));
				},
				enrollForAdoption(input: { readonly idempotencyKey: string }) {
					const request = keyed(input);
					return run(true, (control) => controlEnroll(control, capture, request, true));
				},
				adoptBatch(input: {
					readonly idempotencyKey: string;
					readonly placements: readonly AdoptionPlacement[];
				}) {
					const request = { ...keyed(input), placements: snapshotPlacements(input.placements) };
					return run(false, (control) => controlAdoptBatch(control, capture, request));
				},
				activate(input: { readonly idempotencyKey: string }): Promise<HierarchyControlResult> {
					const request = keyed(input);
					return run(false, (control) => controlActivate(control, capture, request));
				},
				releaseQuarantine(input: {
					readonly idempotencyKey: string;
				}): Promise<HierarchyControlResult> {
					const request = keyed(input);
					return run(false, (control) => controlRelease(control, capture, request));
				},
				repairHeights(): Promise<HierarchyControlResult> {
					return run(false, (control) =>
						controlHeightRepair(control, capture, { tenantId, actor: raw }),
					);
				},
				/** Ordinary structure: the existing authenticated command runner, unchanged. */
				structure: commands.forTenant({ tenantId, actor: raw }),
			});
		},
	});
	const operations: SqliteHierarchyControlOperations = Object.freeze({
		runInventoryBatch(tenantId: string, batchSize?: number) {
			const key = tenantKey(tenantId);
			return run(false, (control) => controlInventoryBatch(control, capture, key, batchSize));
		},
		rotateAuthorityEpoch(
			tenantId: string,
			provider?: import("@rolebook/sharing").HierarchyEpochProvider,
		) {
			const key = tenantKey(tenantId);
			return run(false, (control) => controlRotateAuthorityEpoch(control, capture, key, provider));
		},
		confirmCorruption(tenantId: string, detector: HierarchyConfirmationDetector) {
			const key = tenantKey(tenantId);
			const kind = detector?.kind;
			const start = detector?.start;
			if (
				(kind !== "walk" && kind !== "heights" && kind !== "chain") ||
				!validOpaqueId(start?.type) ||
				!validOpaqueId(start?.id)
			)
				throw new TypeError("Invalid hierarchy confirmation detector");
			const tag = Object.freeze({ kind, start: Object.freeze({ type: start.type, id: start.id }) });
			return run(false, (control) => controlConfirmCorruption(control, capture, key, tag));
		},
	});
	// C1 §E: the adapters' first-party inherited reads confirm a structural finding through THIS
	// facade's same capture (module-private; first registration per adapter identity wins).
	// RC1: the private read-origin predicate is confirmed by its own detector in a fresh
	// SAME-capture transaction; it is never an operator `walk`/`chain` detector.
	const confirmRead = (tenantId: string, predicate: HierarchyReadOriginPredicate) => {
		const key = tenantKey(tenantId);
		return run(false, (control) => controlConfirmReadCorruption(control, capture, key, predicate));
	};
	// C1 §E: the adapters' first-party inherited reads confirm through THIS facade's same capture
	// (module-private; first registration per adapter identity wins).
	for (const type of authority.configuration.types)
		registerInheritedCorruptionConfirmation(authority.contextOf(type).options, confirmRead);
	controlFacades.add(facade);
	controlOperations.set(facade, operations);
	controlAuthorities.set(facade, authority);
	controlCommands.set(facade, commands);
	controlReadConfirmers.set(facade, confirmRead);
	return facade;
}

export type SqliteHierarchyControl = ReturnType<typeof createSqliteHierarchyControl>;
