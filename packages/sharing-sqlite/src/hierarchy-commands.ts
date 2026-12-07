import { createHash, randomUUID } from "node:crypto";
import type { ResourceRef, RolebookPolicy } from "@rolebook/core";
import {
	type SharingResourceConfigurations,
	type VersionedResourceSharing,
	validOpaqueId,
} from "@rolebook/sharing";
import {
	authorizationFactsForMutation,
	bindHierarchyCommandConfiguration,
	type CommandLocalProjectionIssuer,
	type BoundHierarchyCommandConfiguration,
	confirmHierarchyQuarantine,
	hierarchyCommandConfirmationCheck,
	DelegationUnavailableError,
	decodeStoreId,
	getVersionedTransactionRuntime,
	HierarchyCommandOutcome,
	type HierarchyCommandBackend,
	type HierarchyCommandFamily,
	type HierarchyCommandResult,
	type HierarchyCommandsInput,
	type HierarchyRef,
	HierarchyUnavailableError,
	isHierarchyUnavailableError,
	qualifiedPolicyIssuer,
	requireTenantPolicyIdentity,
	runHierarchyCommand,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getSqliteAdapterAuthority } from "./adapter.js";
import { readSqliteAuthorizationClock, sealSqliteAuthorization } from "./authorization-clock.js";
import {
	bindSqliteBootstrapRelations,
	isSqliteBootstrapIntegrity,
	lockSqliteBootstrapRow,
	type SqliteBootstrapIntegrity,
} from "./hierarchy-bootstrap.js";
import {
	resolveSqliteLocalIdentity,
	type SqliteHierarchyReadConfiguration,
	type SqliteProjectionFences,
	sqliteHierarchyReadBinding,
	sqliteHierarchyReadConfiguration,
} from "./hierarchy-reads.js";
import { lockPrincipalGenerations } from "./hierarchy-store.js";
import {
	assertSqliteProfileBinding,
	type HierarchyControlTableNames,
	sqliteActivationSession,
	sqliteExpiryMilliseconds,
	sqliteHierarchySession,
} from "./hierarchy-store.js";
import {
	abortLifecycle,
	lifecycleEventId,
	lifecycleIdempotency,
	recordLifecycle,
	uninitializedLaterGeneration,
} from "./lifecycle.js";
import { resourceKeyGuardState } from "./migrate.js";
import { sqliteQualifiedPolicyProvider } from "./policy-catalog.js";
import { getSqlitePolicyAuthority } from "./policy-store.js";
/**
 * HELD SQLite hierarchy command facade (`hierarchy-command-api-v3.md`; see the PostgreSQL twin).
 * Not exported from the package entry. Each command is one adapter-owned registered BEGIN
 * IMMEDIATE transaction (`withImmediateRetry`): writer exclusion from the first statement, the R6
 * prefix and every decision, then the application callback on that same transaction, the Sharing
 * lifecycle rows, the link/HW-4 effects, the commit fences and the lease-clock seal.
 */
import {
	exactCellsSql,
	exactResourceRow,
	readSqliteTextEncoding,
	requireExactSqliteText,
} from "./protected-snapshot.js";
import { readAccessInTransaction } from "./reads.js";
import { asString } from "./rows.js";
import { quoteIdentifier } from "./schema.js";
import type {
	ImmediateRetryOptions,
	ImmediateSqliteTransaction,
	ParameterizedSqliteExecutor,
	SqlRow,
} from "./sql.js";
import { isRetryableBusyError, withImmediateRetry } from "./sql.js";
import {
	appendAudit,
	lockExpectedResource,
	ownerIncarnation,
	recordRevisionFloor,
	resourceRow,
	type SqliteAdapterContext,
	seedSharingRevision,
	sharingRowsExist,
} from "./statements.js";

export type { SqliteBootstrapRowDescriptor } from "./hierarchy-bootstrap.js";

export interface CreateSqliteHierarchyCommandsOptions {
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	readonly policy: RolebookPolicy;
	readonly commands: HierarchyCommandsInput;
	/** The profile's first-party bootstrap provider; the SAME object every read configuration binds. */
	readonly bootstrap: SqliteBootstrapIntegrity;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly maxLifetimeMs?: number;
	readonly immediateRetry?: ImmediateRetryOptions;
}

type Callback = (transaction: ImmediateSqliteTransaction) => Promise<"applied">;

const main = (table: string) => quoteIdentifier(["main", table]);
/** The Sharing identity a move must preserve: revision, owner (incarnation) and member rows. */
async function sharingFingerprint(
	context: SqliteAdapterContext,
	tx: ParameterizedSqliteExecutor,
	tenantId: string,
	resourceId: string,
): Promise<string | undefined> {
	const row = await resourceRow(context, tx, tenantId, resourceId);
	if (!row) return undefined;
	const owners = await tx.query<SqlRow>(
		`SELECT * FROM ${context.ownerTable} WHERE tenant_id = ? AND resource_id = ? ORDER BY subject_type, subject_id`,
		[tenantId, resourceId],
	);
	if (owners.rows.length === 0) return undefined;
	const members = await tx.query<SqlRow>(
		`SELECT * FROM ${context.memberTable} WHERE tenant_id = ? AND resource_id = ? ORDER BY subject_type, subject_id`,
		[tenantId, resourceId],
	);
	const revision = row[context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision"];
	return JSON.stringify([String(revision), owners.rows, members.rows], (_key, value) =>
		typeof value === "bigint" ? value.toString() : value,
	);
}

/**
 * PostgreSQL twin: the ONE private, frozen authority capture shared by the command
 * facade and the C1 control facade; never a package export nor on the sharing bridge.
 */
export interface SqliteHierarchyAuthority {
	readonly executor: ParameterizedSqliteExecutor;
	readonly configuration: BoundHierarchyCommandConfiguration;
	readonly bootstrap: SqliteBootstrapIntegrity;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly controlTables: HierarchyControlTableNames;
	readonly commandIssuer: CommandLocalProjectionIssuer;
	readonly families: readonly HierarchyCommandFamily[];
	readonly policyStoreId: string;
	readonly immediateRetry: ImmediateRetryOptions | undefined;
	/** The versioned Sharing instance's runtime this authority was captured from. */
	readonly runtime: object;
	contextOf(type: string): SqliteAdapterContext;
	backendFor(tx: ImmediateSqliteTransaction): HierarchyCommandBackend;
	/** C0-4: every bound family's immutable profile binding, first statements of an attempt. */
	assertBindings(tx: ImmediateSqliteTransaction): Promise<void>;
}

const capturedAuthorities = new WeakSet<SqliteHierarchyAuthority>();
const facadeAuthorities = new WeakMap<object, SqliteHierarchyAuthority>();

/** Internal (adapter twin + owning tests only): the capture a facade was built from. */
export function sqliteHierarchyAuthorityOf(facade: object): SqliteHierarchyAuthority | undefined {
	return facadeAuthorities.get(facade);
}

export function isSqliteHierarchyAuthority(value: unknown): value is SqliteHierarchyAuthority {
	return typeof value === "object" && value !== null && capturedAuthorities.has(value as never);
}

export function captureSqliteHierarchyAuthority(
	options: CreateSqliteHierarchyCommandsOptions,
): SqliteHierarchyAuthority {
	const bridge = getVersionedTransactionRuntime(options.sharing);
	const policyAuthority = getSqlitePolicyAuthority(bridge.policyStore);
	if (!policyAuthority) throw new TypeError("Hierarchy commands need the SQLite policy store");
	const issuer = qualifiedPolicyIssuer(bridge.policyStore);
	const store = issuer === undefined ? undefined : decodeStoreId(issuer);
	if (store === undefined || store.schema !== "main")
		throw new TypeError("Hierarchy commands need a qualified policy store");
	const executor = policyAuthority.executor;
	const resources = bridge.definitionResources;
	const configuration: BoundHierarchyCommandConfiguration = bindHierarchyCommandConfiguration(
		options.policy,
		resources as never,
		options.commands,
	);
	const bootstrap = options.bootstrap;
	if (
		!isSqliteBootstrapIntegrity(bootstrap) ||
		bootstrap.policyStoreId !== issuer ||
		configuration.commands.bootstrap.type !== bootstrap.resourceType
	)
		throw new TypeError("Hierarchy commands need the configured first-party bootstrap provider");
	const { authorityEpoch, configurationGeneration } = options;
	if (!validOpaqueId(authorityEpoch) || typeof configurationGeneration !== "string")
		throw new TypeError("Invalid hierarchy command options");
	if (!configurationGeneration.endsWith(`#cmd-${configuration.digest}`))
		throw new TypeError("configurationGeneration does not bind this command map");
	const maxLifetimeMs = options.maxLifetimeMs ?? 5_000;
	if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs < 1 || maxLifetimeMs > 60_000)
		throw new TypeError("Invalid hierarchy command lifetime");
	const contexts = new Map<string, SqliteAdapterContext>();
	let tables: HierarchyControlTableNames | undefined;
	for (const [type, resource] of Object.entries(resources)) {
		const context = getSqliteAdapterAuthority(resource.adapter as never);
		if (!context) {
			if (configuration.types.includes(type))
				throw new TypeError(`Hierarchy type ${type} needs a first-party SQLite adapter`);
			continue;
		}
		if (context.sql !== executor) throw new TypeError("Hierarchy commands need one executor");
		if (tables && tables.profileId !== context.writerBarrier.profileId)
			throw new TypeError("Hierarchy commands need one control profile");
		tables = context.writerBarrier;
		contexts.set(type, context);
		bindSqliteBootstrapRelations(bootstrap, context.writerBarrier.profileId, [
			context.resourceTable,
			context.ownerTable,
			context.memberTable,
			context.invitationTable,
			context.idempotencyTable,
			context.auditTable,
			context.lifecycleTable,
			context.revisionFloorTable,
		]);
	}
	if (!tables) throw new TypeError("No first-party adapters");
	const controlTables = tables;
	// Protocol-1 capability (see the PostgreSQL twin): one registered first-party issuer object
	// across every command type; its own fences are the only E/I fences.
	let readConfiguration: SqliteHierarchyReadConfiguration | undefined;
	let projectionIssuer: CommandLocalProjectionIssuer | undefined;
	for (const type of configuration.types) {
		const context = contexts.get(type);
		const configured = context && sqliteHierarchyReadConfiguration(context);
		const binding = configured && sqliteHierarchyReadBinding(configured);
		if (!configured || !binding?.commandIssuer)
			throw new TypeError(
				`Hierarchy type ${type} needs a registered first-party local projection issuer`,
			);
		const own = binding.commandIssuer;
		if (
			binding.fences !== undefined &&
			(binding.fences.lockEligibleSubjects !== (own.fences.lockEligibleSubjects as unknown) ||
				binding.fences.revalidateAuthorizationFacts !==
					(own.fences.revalidateAuthorizationFacts as unknown))
		)
			throw new TypeError("Hierarchy command fences must be the issuer's own fences");
		if (
			own.engine !== "sqlite" ||
			configured.bootstrap !== bootstrap ||
			configured.authorityEpoch !== authorityEpoch ||
			configured.configurationGeneration !== configurationGeneration ||
			(projectionIssuer !== undefined && own !== projectionIssuer)
		)
			throw new TypeError("Hierarchy read configurations must agree with the command facade");
		projectionIssuer = own;
		readConfiguration ??= configured;
	}
	if (!readConfiguration || !projectionIssuer) throw new TypeError("No hierarchy command types");
	const localConfiguration = readConfiguration;
	const commandIssuer = projectionIssuer;
	const fences = commandIssuer.fences as unknown as SqliteProjectionFences;
	const families: readonly HierarchyCommandFamily[] = Object.freeze(
		[...contexts.values()].map((context) =>
			Object.freeze({
				sharingTablePrefix: context.profileClaim.sharingTablePrefix,
				resourceType: context.profileClaim.resourceType,
				descriptorBinding: context.profileClaim.descriptorBinding,
			}),
		),
	);
	const contextOf = (type: string): SqliteAdapterContext => {
		const context = contexts.get(type);
		if (!context) throw new HierarchyUnavailableError("profile_unbound");
		return context;
	};
	const liveSharing = (
		context: SqliteAdapterContext,
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
		id: string,
	) =>
		sharingRowsExist(
			tx,
			[context.ownerTable, context.memberTable, context.invitationTable, context.idempotencyTable],
			tenantId,
			id,
		);

	const backendFor = (tx: ImmediateSqliteTransaction): HierarchyCommandBackend => {
		// ONE command instant: evaluation time and the seal's lifetime anchor (startedAtMs).
		let clock: Promise<{ milliseconds: number; evaluatedAt: string }> | undefined;
		const instant = () => {
			clock ??= readSqliteAuthorizationClock(tx);
			return clock;
		};
		return {
			session: sqliteHierarchySession(tx, controlTables),
			controlProfileId: controlTables.profileId,
			issuer: commandIssuer,
			async lockResource(tenantId, ref) {
				// BEGIN IMMEDIATE already excludes every other writer: presence is the R evidence.
				return (await resourceRow(contextOf(ref.type), tx, tenantId, ref.id)) !== undefined;
			},
			async lockExpected(tenantId, ref, expected) {
				const context = contextOf(ref.type);
				const locked = await lockExpectedResource(context, tx, {
					tenantId,
					resourceId: ref.id,
					expectedResourceVersion: expected.resourceVersion,
					expectedSharingRevision: expected.sharingRevision,
				});
				if (locked !== "ok") return locked;
				return (await uninitializedLaterGeneration(context, tx, tenantId, ref.id))
					? "conflict"
					: "ok";
			},
			async probeFresh(tenantId, ref) {
				const context = contextOf(ref.type);
				if (await resourceRow(context, tx, tenantId, ref.id)) return false;
				return !(await liveSharing(context, tx, tenantId, ref.id));
			},
			bootstrap: {
				descriptorDigest: bootstrap.descriptorDigest,
				resourceType: bootstrap.resourceType,
			},
			readBootstrapRow: (tenantId, authority) =>
				lockSqliteBootstrapRow(bootstrap, tx, tenantId, authority),
			async readPolicyIdentity(tenantId) {
				return requireTenantPolicyIdentity(
					await sqliteQualifiedPolicyProvider(
						tx,
						controlTables,
						{ tablePrefix: store.prefix },
						"locking",
					).readTenantIdentity({ tenantId, controlProfileId: controlTables.profileId }),
					controlTables.profileId,
				);
			},
			async readPolicyIdentitySnapshot(tenantId) {
				// C0-3: the pre-walk/confirmation proof, lock-free snapshot provider mode.
				return requireTenantPolicyIdentity(
					await sqliteQualifiedPolicyProvider(
						tx,
						controlTables,
						{ tablePrefix: store.prefix },
						"snapshot",
					).readTenantIdentity({ tenantId, controlProfileId: controlTables.profileId }),
					controlTables.profileId,
				);
			},
			async buildRuntime(tenantId, evaluatedAt) {
				const stored = await policyAuthority.readInTransaction(tx, tenantId);
				return bridge.buildFromStoredState({ ...stored, tenantId, evaluatedAt });
			},
			async listRegisteredFamilies() {
				const registered = await sqliteActivationSession(
					tx,
					controlTables,
				).listRegisteredRelations();
				if (registered === "malformed") return "malformed";
				return registered.map((relation) => ({
					sharingTablePrefix: relation.sharingTablePrefix,
					resourceType: relation.resourceType,
					descriptorBinding: relation.descriptorBinding,
				}));
			},
			async readInstant() {
				return (await instant()).evaluatedAt;
			},
			resolveIdentity: (tenantId, actor, evaluatedAt) =>
				resolveSqliteLocalIdentity(localConfiguration, tx, tenantId, actor, evaluatedAt),
			async fenceIdentities(tenantId, principals, ownerCandidates) {
				if (
					(await fences.lockEligibleSubjects({
						executor: tx,
						tenantId,
						subjects: principals.map((principal) => principal.subject),
						...(ownerCandidates.length > 0 ? { ownerCandidates } : {}),
					})) !== true
				)
					return false;
				const facts = [];
				for (const principal of principals) {
					const required = authorizationFactsForMutation(
						principal,
						tenantId,
						principal.groups ?? [],
					);
					if (!required) return false;
					facts.push(...required);
				}
				return (
					(await fences.revalidateAuthorizationFacts({ executor: tx, tenantId, facts })) === true
				);
			},
			async readDecisionState(tenantId, ref, actor, hierarchy) {
				// A decision never relies on text the driver decoded differently from the stored bytes.
				if ((await exactResourceRow(contextOf(ref.type), tx, tenantId, ref.id)) === "inexact")
					return undefined;
				return readAccessInTransaction(
					contextOf(ref.type),
					tx,
					{ tenantId, resourceId: ref.id, requiredEligibleSubjects: [actor], hierarchy },
					(await instant()).milliseconds,
				);
			},
			async readActorRows(input) {
				const pairs = JSON.stringify(
					input.principals.map((principal) => [principal.type, principal.id]),
				);
				const at = Date.parse(input.evaluatedAt);
				const memberships: {
					type: string;
					scope: HierarchyRef;
					subject: ResourceRef;
					role: string;
					expiresAt?: string;
				}[] = [];
				const ownedTypes: string[] = [];
				for (const family of input.families) {
					const type = family.resourceType;
					const member = main(`${family.sharingTablePrefix}_rolebook_member`);
					const owner = main(`${family.sharingTablePrefix}_rolebook_owner`);
					const remaining = input.limit - memberships.length;
					if (remaining > 0) {
						const rows = await tx.query<SqlRow>(
							`SELECT resource_id, subject_type, subject_id, role, expires_at, ${exactCellsSql(EXACT_MEMBER_COLUMNS)} AS __rolebook_exact_cells FROM ${member}
WHERE tenant_id = ?
  AND EXISTS (SELECT 1 FROM json_each(?) AS pair
    WHERE json_extract(pair.value, '$[0]') = subject_type AND json_extract(pair.value, '$[1]') = subject_id)
  AND (expires_at IS NULL OR expires_at > ?)
ORDER BY resource_id, subject_type, subject_id LIMIT ?`,
							[input.tenantId, pairs, at, remaining],
						);
						const encoding = rows.rows.length > 0 ? await readSqliteTextEncoding(tx) : "";
						for (const row of rows.rows) {
							// The move proof relies on these labels: decoded text must be the stored bytes.
							try {
								requireExactSqliteText(
									EXACT_MEMBER_COLUMNS,
									row,
									JSON.parse(String(row.__rolebook_exact_cells)) as unknown[][],
									encoding,
								);
							} catch {
								throw new DelegationUnavailableError("evidence_incomplete");
							}
							const id = asString(row.resource_id);
							const subjectType = asString(row.subject_type);
							const subjectId = asString(row.subject_id);
							const role = asString(row.role);
							// C0-4: the SAME safe integer decoder as the mutation scan (number or bigint).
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
						`SELECT 1 AS owned FROM ${owner} WHERE tenant_id = ? AND subject_type = ? AND subject_id = ? LIMIT 1`,
						[input.tenantId, input.actor.type, input.actor.id],
					);
					if (owned.rows.length > 0 && !ownedTypes.includes(type)) ownedTypes.push(type);
				}
				return { memberships, ownedTypes, complete: memberships.length < input.limit };
			},
			lockPrincipalGenerations: (tenantId, principals) =>
				lockPrincipalGenerations(tx, controlTables, tenantId, principals),
			async seal(expiries) {
				const started = (await instant()).milliseconds;
				// The millisecond prefix of an exact instant: only ever earlier (conservative).
				const millis = expiries.map((at) =>
					Date.parse(at.length === 27 ? `${at.slice(0, 23)}Z` : at),
				);
				await sealSqliteAuthorization(tx, started, maxLifetimeMs, millis);
			},
		};
	};

	/**
	 * C0-4 (PostgreSQL parity): the immutable profile binding of EVERY bound family, as the first
	 * statements of each attempt, before B/A/H or any command work; an unbound/mismatched family is
	 * the exact closed `profile_unbound` / `profile_mismatch` refusal.
	 */
	const proveProfiles = async (tx: ImmediateSqliteTransaction) => {
		for (const context of contexts.values())
			await assertSqliteProfileBinding(tx, context.writerBarrier, context.profileClaim);
	};
	const authority: SqliteHierarchyAuthority = Object.freeze({
		executor,
		configuration,
		bootstrap,
		authorityEpoch,
		configurationGeneration,
		controlTables,
		commandIssuer,
		families,
		policyStoreId: issuer as string,
		immediateRetry: options.immediateRetry,
		runtime: bridge,
		contextOf,
		backendFor,
		assertBindings: proveProfiles,
	});
	capturedAuthorities.add(authority);
	return authority;
}

export function createSqliteHierarchyCommands(options: CreateSqliteHierarchyCommandsOptions) {
	return sqliteHierarchyCommandsFor(captureSqliteHierarchyAuthority(options));
}

/** The membership columns the move-proof scan decodes; adapter-owned, so the alias cannot clash. */
const EXACT_MEMBER_COLUMNS = ["resource_id", "subject_type", "subject_id", "role"] as const;

/**
 * R6 §7 in a separate transaction. C0-3: the confirmation repeats the profile and current-policy/
 * graph proof before it walks or changes lifecycle; failure makes no quarantine claim. Internal:
 * the command facade and the protected writer.
 */
export async function confirmSqliteHierarchyCorruption(
	authority: SqliteHierarchyAuthority,
	tenantId: string,
	start: HierarchyRef,
): Promise<void> {
	const { configuration, authorityEpoch, configurationGeneration, controlTables } = authority;
	await withImmediateRetry(
		authority.executor,
		async (tx) => {
			await authority.assertBindings(tx);
			return confirmHierarchyQuarantine(
				sqliteHierarchySession(tx, controlTables),
				configuration.graph,
				tenantId,
				authorityEpoch,
				start,
				hierarchyCommandConfirmationCheck(authority.backendFor(tx), {
					tenantId,
					configuration,
					authorityEpoch,
					configurationGeneration,
				}),
			);
		},
		authority.immediateRetry,
	).catch(() => undefined);
}

/**
 * The enrolled deletion effects: the key guard, the application callback, proof that the row and
 * every live Sharing row are gone, the revision floor, the lifecycle record and the audit event.
 * Shared by `structure.delete` and the protected managed delete; the engine removes the link after.
 */
export async function applySqliteHierarchyDelete(
	context: SqliteAdapterContext,
	tx: ImmediateSqliteTransaction,
	input: {
		readonly tenantId: string;
		readonly target: HierarchyRef;
		readonly actor: ResourceRef;
		readonly lifecycle: Omit<Parameters<typeof recordLifecycle>[2], "occurredAt">;
		readonly occurredAt: Date;
		readonly deleteResource: Callback;
	},
): Promise<void> {
	const { tenantId, target } = input;
	const incarnationId = await ownerIncarnation(context, tx, tenantId, target.id);
	if ((await resourceKeyGuardState(tx, context.keyGuard)) !== "exact")
		abortLifecycle(tx, "Resource key guard trigger is missing or altered");
	if ((await input.deleteResource(tx)) !== "applied")
		abortLifecycle(tx, "Resource deletion callback did not report a completed delete");
	if (await resourceRow(context, tx, tenantId, target.id))
		abortLifecycle(tx, "Resource deletion callback left the resource row live");
	if (
		await sharingRowsExist(
			tx,
			[context.ownerTable, context.memberTable, context.invitationTable, context.idempotencyTable],
			tenantId,
			target.id,
		)
	)
		abortLifecycle(tx, "Resource deletion callback left Sharing state live");
	await recordRevisionFloor(
		context,
		tx,
		tenantId,
		target.id,
		input.lifecycle.expectedSharingRevision,
	);
	await recordLifecycle(context, tx, { ...input.lifecycle, occurredAt: input.occurredAt });
	await appendAudit(
		context,
		tx,
		{
			id: lifecycleEventId("resource.deleted", input.lifecycle.idempotencyKey),
			tenantId,
			resourceType: target.type,
			resourceId: target.id,
			actor: input.actor,
			action: "resource.deleted",
			occurredAt: input.occurredAt,
			idempotencyKey: input.lifecycle.idempotencyKey,
		},
		incarnationId,
	);
}

/** The command facade over one captured authority (the control facade delegates to it). */
export function sqliteHierarchyCommandsFor(authority: SqliteHierarchyAuthority) {
	if (!isSqliteHierarchyAuthority(authority))
		throw new TypeError("Hierarchy commands need a captured first-party authority");
	const {
		executor,
		configuration,
		authorityEpoch,
		configurationGeneration,
		families,
		contextOf,
		backendFor,
		immediateRetry,
		assertBindings: proveProfiles,
	} = authority;
	const liveSharing = (
		context: SqliteAdapterContext,
		tx: ParameterizedSqliteExecutor,
		tenantId: string,
		id: string,
	) =>
		sharingRowsExist(
			tx,
			[context.ownerTable, context.memberTable, context.invitationTable, context.idempotencyTable],
			tenantId,
			id,
		);
	const execute = async (
		tenantId: string,
		work: (tx: ImmediateSqliteTransaction) => Parameters<typeof runHierarchyCommand>[1],
	): Promise<HierarchyCommandResult> => {
		try {
			return await withImmediateRetry(
				executor,
				async (tx) => {
					await proveProfiles(tx);
					return runHierarchyCommand(backendFor(tx), work(tx));
				},
				immediateRetry,
			);
		} catch (error) {
			if (error instanceof HierarchyCommandOutcome) {
				const result = error.result;
				if (result.status !== "corrupt") return result;
				await confirmSqliteHierarchyCorruption(authority, tenantId, result.start);
				throw new HierarchyUnavailableError("corrupt");
			}
			if (isHierarchyUnavailableError(error)) throw error;
			// Exhausted SQLITE_BUSY retries: the closed single-attempt-path refusal (as PG 40001).
			if (isRetryableBusyError(error))
				throw new HierarchyUnavailableError("serialization_conflict", { cause: error });
			throw error;
		}
	};

	const facade = Object.freeze({
		configuration,
		forTenant(scope: { readonly tenantId: string; readonly actor: ResourceRef }) {
			const tenantId = scope?.tenantId;
			const actor = scope?.actor;
			if (!validOpaqueId(tenantId) || !validOpaqueId(actor?.type) || !validOpaqueId(actor?.id))
				throw new TypeError("Invalid hierarchy command scope");
			const raw = Object.freeze({ type: actor.type, id: actor.id });
			const base = {
				tenantId,
				actor: raw,
				configuration,
				authorityEpoch,
				configurationGeneration,
				families,
			};
			const ref = (value: HierarchyRef | null | undefined): HierarchyRef | null => {
				if (value === null) return null;
				if (!value || !validOpaqueId(value.type) || !validOpaqueId(value.id))
					throw new TypeError("Invalid hierarchy reference");
				return Object.freeze({ type: value.type, id: value.id });
			};
			return Object.freeze({
				create(input: {
					readonly resource: HierarchyRef;
					readonly parent: HierarchyRef | null;
					readonly occurredAt: Date;
					readonly createResource: Callback;
				}): Promise<HierarchyCommandResult> {
					const target = ref(input.resource) as HierarchyRef;
					const parent = ref(input.parent);
					if (typeof input.createResource !== "function" || !(input.occurredAt instanceof Date))
						throw new TypeError("Invalid hierarchy create input");
					const command = { kind: "create" as const, target, parent };
					return execute(tenantId, (tx) => ({
						...base,
						command,
						async effects({ principal }) {
							const context = contextOf(target.type);
							if ((await input.createResource(tx)) !== "applied")
								abortLifecycle(tx, "Resource creation callback did not report an applied insert");
							if (!(await resourceRow(context, tx, tenantId, target.id)))
								abortLifecycle(tx, "Resource creation callback did not insert the resource row");
							if (await liveSharing(context, tx, tenantId, target.id))
								abortLifecycle(
									tx,
									"Resource creation callback wrote Sharing state for the new key",
								);
							if (!(await seedSharingRevision(context, tx, tenantId, target.id)))
								abortLifecycle(tx, "Resource creation cannot seed a sharing revision");
							const incarnationId = randomUUID();
							const owner = await tx.query(
								`INSERT INTO ${context.ownerTable} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING 1`,
								[
									tenantId,
									target.id,
									principal.subject.type,
									principal.subject.id,
									input.occurredAt.getTime(),
									principal.subject.type,
									principal.subject.id,
									incarnationId,
								],
							);
							if (owner.rows.length !== 1)
								abortLifecycle(tx, "Resource creation could not insert exactly one owner row");
							await appendAudit(
								context,
								tx,
								{
									id: `resource.initialized:${randomUUID()}`,
									tenantId,
									resourceType: target.type,
									resourceId: target.id,
									actor: raw,
									action: "resource.initialized",
									subject: { type: principal.subject.type, id: principal.subject.id },
									occurredAt: input.occurredAt,
									idempotencyKey: "resource.initialized",
								},
								incarnationId,
							);
						},
					}));
				},
				delete(input: {
					readonly resource: HierarchyRef;
					readonly expectedResourceVersion: string;
					readonly expectedSharingRevision: string;
					readonly idempotencyKey: string;
					readonly idempotencyFingerprint: string;
					readonly occurredAt: Date;
					readonly deleteResource: Callback;
				}): Promise<HierarchyCommandResult> {
					const target = ref(input.resource) as HierarchyRef;
					if (
						typeof input.deleteResource !== "function" ||
						!(input.occurredAt instanceof Date) ||
						!validOpaqueId(input.idempotencyKey) ||
						typeof input.idempotencyFingerprint !== "string" ||
						!validOpaqueId(input.expectedResourceVersion) ||
						!validOpaqueId(input.expectedSharingRevision)
					)
						throw new TypeError("Invalid hierarchy delete input");
					const command = { kind: "delete" as const, target };
					const lifecycle = {
						tenantId,
						resourceId: target.id,
						operation: "delete" as const,
						idempotencyKey: input.idempotencyKey,
						idempotencyFingerprint: `hierarchy-delete:v1:${createHash("sha256")
							.update(JSON.stringify([raw.type, raw.id, input.idempotencyFingerprint]), "utf8")
							.digest("hex")}`,
						expectedSharingRevision: input.expectedSharingRevision,
					};
					return execute(tenantId, (tx) => ({
						...base,
						command,
						expected: {
							resourceVersion: input.expectedResourceVersion,
							sharingRevision: input.expectedSharingRevision,
						},
						replay: () => lifecycleIdempotency(contextOf(target.type), tx, lifecycle),
						effects: () =>
							applySqliteHierarchyDelete(contextOf(target.type), tx, {
								tenantId,
								target,
								actor: raw,
								lifecycle,
								occurredAt: input.occurredAt,
								deleteResource: input.deleteResource,
							}),
					}));
				},
				move(input: {
					readonly resource: HierarchyRef;
					readonly parent: HierarchyRef | null;
					readonly expectedResourceVersion: string;
					readonly expectedSharingRevision: string;
					readonly moveResource?: Callback;
				}): Promise<HierarchyCommandResult> {
					const target = ref(input.resource) as HierarchyRef;
					const parent = ref(input.parent);
					if (
						(input.moveResource !== undefined && typeof input.moveResource !== "function") ||
						!validOpaqueId(input.expectedResourceVersion) ||
						!validOpaqueId(input.expectedSharingRevision)
					)
						throw new TypeError("Invalid hierarchy move input");
					const command = { kind: "move" as const, target, parent };
					return execute(tenantId, (tx) => ({
						...base,
						command,
						expected: {
							resourceVersion: input.expectedResourceVersion,
							sharingRevision: input.expectedSharingRevision,
						},
						async effects() {
							if (!input.moveResource) return;
							const context = contextOf(target.type);
							const before = await sharingFingerprint(context, tx, tenantId, target.id);
							if ((await input.moveResource(tx)) !== "applied")
								abortLifecycle(tx, "Resource move callback did not report an applied update");
							const after = await sharingFingerprint(context, tx, tenantId, target.id);
							if (before === undefined || after !== before)
								abortLifecycle(
									tx,
									"Resource move callback changed the resource's Sharing identity",
								);
						},
					}));
				},
			});
		},
	});
	facadeAuthorities.set(facade, authority);
	return facade;
}

export { isHierarchyUnavailableError };
