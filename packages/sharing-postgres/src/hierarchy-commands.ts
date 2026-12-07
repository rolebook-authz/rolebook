/**
 * HELD PostgreSQL hierarchy command facade (`hierarchy-command-api-v3.md`). Not exported from the
 * package entry: no capability is promoted until the whole B+C boundary is reviewed and D lands.
 *
 * `forTenant({ tenantId, actor }).create/delete/move` are the ONLY enrolled versions of resource
 * initialization, resource deletion and resource relocation. Each is one adapter-owned registered
 * SERIALIZABLE transaction (`withSerializableRetry`, whole-command bounded retry): the R6 prefix
 * (B, A, H, R, G, T, E, I, P) and every decision come first; only then does the application callback
 * run on that same transaction, followed by the Sharing lifecycle rows and the link/HW-4 effects,
 * the commit fences and the advancing-clock seal. Every other outcome rolls the transaction back.
 */
import { createHash } from "node:crypto";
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
	decodeStoreId,
	getVersionedTransactionRuntime,
	HierarchyCommandOutcome,
	type HierarchyCommandBackend,
	hierarchyCommandConfirmationCheck,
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
import { getPostgresAdapterAuthority } from "./adapter.js";
import {
	bindPostgresBootstrapRelations,
	isPostgresBootstrapIntegrity,
	lockPostgresBootstrapRow,
	type PostgresBootstrapIntegrity,
} from "./hierarchy-bootstrap.js";
import {
	type PostgresHierarchyReadConfiguration,
	type PostgresProjectionFences,
	postgresHierarchyReadBinding,
	postgresHierarchyReadConfiguration,
	resolvePostgresLocalIdentity,
} from "./hierarchy-reads.js";
import { lockPrincipalGenerations } from "./hierarchy-store.js";
import {
	assertPostgresProfileBinding,
	type HierarchyControlTableNames,
	postgresActivationSession,
	postgresHierarchySession,
	postgresInheritedReadSession,
} from "./hierarchy-store.js";
import { postgresActorRows, postgresSeal } from "./hierarchy-writer-support.js";
import {
	abortLifecycle,
	deletedSharingSurvives,
	keyChangesCascade,
	lifecycleEventId,
	lifecycleIdempotency,
	liveSharingSql,
	otherTenantsSharingId,
	recordLifecycle,
} from "./lifecycle.js";
import { isCheckedPgExecutor } from "./pg-executor.js";
import { postgresQualifiedPolicyProvider } from "./policy-catalog.js";
import { getPostgresPolicyAuthority } from "./policy-store.js";
import { readAccessInTransaction } from "./reads.js";
import { asString, first } from "./rows.js";
import {
	isRetryableSerializationError,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SerializableRetryOptions,
	type SqlRow,
	withSerializableRetry,
} from "./sql.js";
import {
	appendAudit,
	lockExpectedResource,
	lockOwnerRows,
	lockResourceRow,
	ownerIncarnation,
	type PostgresAdapterContext,
	recordRevisionFloor,
	resourceRow,
	revisionFloorExists,
	seedSharingRevision,
	validResourceKey,
	canonicalPostgresId,
	validPostgresId,
} from "./statements.js";
import { isCanonicalTenantKey, unanimousContextCodec } from "./tenant-key-codec.js";

export type { PostgresBootstrapRowDescriptor } from "./hierarchy-bootstrap.js";

export interface CreatePostgresHierarchyCommandsOptions {
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	/** The definition policy: validates the command map and supplies the structural walk graph. */
	readonly policy: RolebookPolicy;
	readonly commands: HierarchyCommandsInput;
	/**
	 * The profile's first-party bootstrap integrity provider (supplement §1). It must be the SAME
	 * object every command-type adapter's hierarchy read configuration binds.
	 */
	readonly bootstrap: PostgresBootstrapIntegrity;
	readonly authorityEpoch: string;
	/** Must be `hierarchyCommandConfigurationGeneration(label, configuration)` of this command map. */
	readonly configurationGeneration: string;
	readonly maxLifetimeMs?: number;
	readonly serializableRetry?: SerializableRetryOptions;
}

export interface HierarchyCreateInput {
	readonly resource: HierarchyRef;
	readonly parent: HierarchyRef | null;
	readonly occurredAt: Date;
	/** Inserts the application row on the command transaction; must answer `"applied"`. */
	readonly createResource: (transaction: SerializablePostgresTransaction) => Promise<"applied">;
}

export interface HierarchyDeleteInput {
	readonly resource: HierarchyRef;
	readonly expectedResourceVersion: string;
	readonly expectedSharingRevision: string;
	readonly idempotencyKey: string;
	readonly idempotencyFingerprint: string;
	readonly occurredAt: Date;
	/** Deletes the application row (and with it every Sharing row); must answer `"applied"`. */
	readonly deleteResource: (transaction: SerializablePostgresTransaction) => Promise<"applied">;
}

export interface HierarchyMoveInput {
	readonly resource: HierarchyRef;
	readonly parent: HierarchyRef | null;
	readonly expectedResourceVersion: string;
	readonly expectedSharingRevision: string;
	/** Optional application-row update on the command transaction (incarnation must survive). */
	readonly moveResource?: (transaction: SerializablePostgresTransaction) => Promise<"applied">;
}

/**
 * A move's preserved Sharing identity: the resource's sharing revision and its complete owner
 * (incarnation included) and member rows. `undefined` when the row or owner is gone.
 */
async function sharingFingerprint(
	context: PostgresAdapterContext,
	tx: ParameterizedSqlExecutor,
	tenantId: string,
	resourceId: string,
): Promise<string | undefined> {
	const row = await resourceRow(context, tx, tenantId, resourceId);
	if (!row) return undefined;
	const revision = row[context.descriptor.sharingRevisionColumn ?? "rolebook_sharing_revision"];
	const result = await tx.query<SqlRow>(
		`SELECT jsonb_build_array(
  (SELECT COALESCE(jsonb_agg(to_jsonb(o) ORDER BY o.subject_type, o.subject_id), '[]'::jsonb) FROM ${context.ownerTable} o WHERE o.tenant_id = $1 AND o.resource_id = $2),
  (SELECT COALESCE(jsonb_agg(to_jsonb(m) ORDER BY m.subject_type, m.subject_id), '[]'::jsonb) FROM ${context.memberTable} m WHERE m.tenant_id = $1 AND m.resource_id = $2)
)::text AS fingerprint`,
		[tenantId, resourceId],
	);
	const fingerprint = asString(first(result)?.fingerprint);
	if (!fingerprint || fingerprint.startsWith("[[]")) return undefined;
	return JSON.stringify([String(revision), fingerprint]);
}

function unavailable(reason: ConstructorParameters<typeof HierarchyUnavailableError>[0]): never {
	throw new HierarchyUnavailableError(reason);
}

/**
 * The ONE private, frozen authority capture shared by the command facade and the C1
 * control facade (never a package export, never on the sharing bridge). Construction validates and
 * captures, once: the versioned bridge/policy store and checked executor, the bound command
 * configuration and qualified profile, the object-identity protocol-1 issuer with its own E/I
 * fences, the bootstrap provider object, the epoch, configuration generation and the unanimous
 * tenant codec. `backendFor(tx)` derives every per-transaction method (clock, runtime, resolve,
 * fences, seal) from exactly these objects.
 */
export interface PostgresHierarchyAuthority {
	readonly executor: ParameterizedSqlExecutor;
	readonly configuration: BoundHierarchyCommandConfiguration;
	readonly bootstrap: PostgresBootstrapIntegrity;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly controlTables: HierarchyControlTableNames;
	readonly codec: ReturnType<typeof unanimousContextCodec>;
	readonly commandIssuer: CommandLocalProjectionIssuer;
	readonly families: readonly HierarchyCommandFamily[];
	/** The canonical qualified policy store id of the captured issuer. */
	readonly policyStoreId: string;
	readonly serializableRetry: SerializableRetryOptions | undefined;
	/** The versioned Sharing instance's runtime this authority was captured from. */
	readonly runtime: object;
	contextOf(type: string): PostgresAdapterContext;
	backendFor(tx: SerializablePostgresTransaction): HierarchyCommandBackend;
	/** Every bound family's immutable profile binding, checked as the first statements of an attempt. */
	assertBindings(tx: SerializablePostgresTransaction): Promise<void>;
}

const capturedAuthorities = new WeakSet<PostgresHierarchyAuthority>();
const facadeAuthorities = new WeakMap<object, PostgresHierarchyAuthority>();

/** Internal (adapter twin + owning tests only): the capture a facade was built from. */
export function postgresHierarchyAuthorityOf(
	facade: object,
): PostgresHierarchyAuthority | undefined {
	return facadeAuthorities.get(facade);
}

/** Internal: whether `value` is a capture made by `capturePostgresHierarchyAuthority`. */
export function isPostgresHierarchyAuthority(value: unknown): value is PostgresHierarchyAuthority {
	return typeof value === "object" && value !== null && capturedAuthorities.has(value as never);
}

/** Construction: one checked executor, one control profile, one projection, one configuration. */
export function capturePostgresHierarchyAuthority(
	options: CreatePostgresHierarchyCommandsOptions,
): PostgresHierarchyAuthority {
	const bridge = getVersionedTransactionRuntime(options.sharing);
	const policyAuthority = getPostgresPolicyAuthority(bridge.policyStore);
	const issuer = qualifiedPolicyIssuer(bridge.policyStore);
	const store = issuer === undefined ? undefined : decodeStoreId(issuer);
	if (store === undefined) throw new TypeError("Hierarchy commands need a qualified policy store");
	const executor = policyAuthority.executor;
	if (!isCheckedPgExecutor(executor))
		throw new TypeError("Hierarchy commands need the checked PostgreSQL executor");
	const resources = bridge.definitionResources;
	const configuration: BoundHierarchyCommandConfiguration = bindHierarchyCommandConfiguration(
		options.policy,
		resources as never,
		options.commands,
	);
	const bootstrap = options.bootstrap;
	if (
		!isPostgresBootstrapIntegrity(bootstrap) ||
		bootstrap.policyStoreId !== issuer ||
		configuration.commands.bootstrap.type !== bootstrap.resourceType
	)
		throw new TypeError("Hierarchy commands need the configured first-party bootstrap provider");
	const authorityEpoch = options.authorityEpoch;
	const configurationGeneration = options.configurationGeneration;
	if (!validOpaqueId(authorityEpoch) || typeof configurationGeneration !== "string")
		throw new TypeError("Invalid hierarchy command options");
	if (!configurationGeneration.endsWith(`#cmd-${configuration.digest}`))
		throw new TypeError("configurationGeneration does not bind this command map");
	const maxLifetimeMs = options.maxLifetimeMs ?? 5_000;
	if (!Number.isSafeInteger(maxLifetimeMs) || maxLifetimeMs < 1 || maxLifetimeMs > 60_000)
		throw new TypeError("Invalid hierarchy command lifetime");
	// Every first-party adapter of the definition: same executor, same control profile.
	const contexts = new Map<string, PostgresAdapterContext>();
	let tables: HierarchyControlTableNames | undefined;
	for (const [type, resource] of Object.entries(resources)) {
		let context: PostgresAdapterContext;
		try {
			context = getPostgresAdapterAuthority(resource.adapter as never);
		} catch {
			if (configuration.types.includes(type))
				throw new TypeError(`Hierarchy type ${type} needs a first-party PostgreSQL adapter`);
			continue;
		}
		if (context.sql !== executor) throw new TypeError("Hierarchy commands need one executor");
		if (!context.writerBarrier) throw new TypeError("Adapter has no hierarchy control profile");
		if (tables && tables.profileId !== context.writerBarrier.profileId)
			throw new TypeError("Hierarchy commands need one control profile");
		tables = context.writerBarrier;
		contexts.set(type, context);
		// Every first-party relation of the definition is outside the bootstrap's identity.
		bindPostgresBootstrapRelations(bootstrap, context.writerBarrier.profileId, [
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
	// Codec v3: the facade's prospective codec is the unanimous captured tenant SQL type of its
	// contexts (mixed ⇒ construction TypeError); never a caller- or bootstrap-supplied codec.
	const codec = unanimousContextCodec(
		[...contexts.values()].map((context) => context.tenantSqlType),
	);
	// Protocol-1 capability: every command type's read configuration carries the SAME registered
	// first-party local projection issuer (object identity); its own fences are the only E/I fences.
	// A custom/wrapped resolver or independently supplied (lookalike) fences fail construction.
	let readConfiguration: PostgresHierarchyReadConfiguration | undefined;
	let projectionIssuer: CommandLocalProjectionIssuer | undefined;
	for (const type of configuration.types) {
		const context = contexts.get(type);
		const configured = context && postgresHierarchyReadConfiguration(context);
		const binding = configured && postgresHierarchyReadBinding(configured);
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
			own.engine !== "postgres" ||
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
	const fences = commandIssuer.fences as unknown as PostgresProjectionFences;
	// Every bound adapter family, compared one-to-one with the registry on every command.
	const families: readonly HierarchyCommandFamily[] = Object.freeze(
		[...contexts.values()].map((context) =>
			Object.freeze({
				sharingTablePrefix: context.profileClaim.sharingTablePrefix,
				resourceType: context.profileClaim.resourceType,
				descriptorBinding: context.profileClaim.descriptorBinding,
			}),
		),
	);
	const contextOf = (type: string): PostgresAdapterContext => {
		const context = contexts.get(type);
		if (!context) return unavailable("profile_unbound");
		return context;
	};

	const backendFor = (tx: SerializablePostgresTransaction): HierarchyCommandBackend => ({
		session: postgresHierarchySession(tx, controlTables, codec),
		controlProfileId: controlTables.profileId,
		issuer: commandIssuer,
		async lockResource(tenantId, ref) {
			const context = contextOf(ref.type);
			if (!validResourceKey(context, tenantId, ref.id)) return false;
			return (await lockResourceRow(context, tx, tenantId, ref.id)) !== undefined;
		},
		async lockExpected(tenantId, ref, expected) {
			const context = contextOf(ref.type);
			if (!validResourceKey(context, tenantId, ref.id)) return "not_found";
			const locked = await lockExpectedResource(context, tx, {
				tenantId,
				resourceId: ref.id,
				expectedResourceVersion: expected.resourceVersion,
				expectedSharingRevision: expected.sharingRevision,
			});
			if (locked !== "ok") return locked;
			// An uninitialized later generation under a reused key is never the one expected.
			if (
				!first(await lockOwnerRows(context, tx, tenantId, ref.id)) &&
				(await revisionFloorExists(context, tx, tenantId, ref.id))
			)
				return "conflict";
			return "ok";
		},
		async probeFresh(tenantId, ref) {
			const context = contextOf(ref.type);
			if (!validResourceKey(context, tenantId, ref.id)) return false;
			if (await resourceRow(context, tx, tenantId, ref.id)) return false;
			const live = await tx.query<SqlRow>(
				`${liveSharingSql(context, "tenant_id = $1 AND resource_id = $2")}\nLIMIT 1`,
				[tenantId, ref.id],
			);
			return live.rows.length === 0;
		},
		bootstrap: {
			descriptorDigest: bootstrap.descriptorDigest,
			resourceType: bootstrap.resourceType,
		},
		readBootstrapRow: (tenantId, authority) =>
			lockPostgresBootstrapRow(bootstrap, tx, tenantId, authority),
		async readPolicyIdentity(tenantId) {
			return requireTenantPolicyIdentity(
				await postgresQualifiedPolicyProvider(
					tx,
					controlTables,
					{ schema: store.schema, tablePrefix: store.prefix },
					"locking",
				).readTenantIdentity({ tenantId, controlProfileId: controlTables.profileId }),
				controlTables.profileId,
			);
		},
		async readPolicyIdentitySnapshot(tenantId) {
			// C0-3: the pre-walk/confirmation proof, lock-free (no G/T lock before R).
			return requireTenantPolicyIdentity(
				await postgresQualifiedPolicyProvider(
					tx,
					controlTables,
					{ schema: store.schema, tablePrefix: store.prefix },
					"snapshot",
				).readTenantIdentity({ tenantId, controlProfileId: controlTables.profileId }),
				controlTables.profileId,
			);
		},
		async buildRuntime(tenantId, evaluatedAt) {
			const stored = await policyAuthority.readInTransaction(tx, tenantId);
			return bridge.buildFromStoredState({ ...stored, tenantId, evaluatedAt });
		},
		readInstant: () => postgresInheritedReadSession(tx, controlTables).readInstant(),
		resolveIdentity: (tenantId, actor, evaluatedAt) =>
			resolvePostgresLocalIdentity(localConfiguration, tx, tenantId, actor, evaluatedAt),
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
				const required = authorizationFactsForMutation(principal, tenantId, principal.groups ?? []);
				if (!required) return false;
				facts.push(...required);
			}
			return (
				(await fences.revalidateAuthorizationFacts({ executor: tx, tenantId, facts })) === true
			);
		},
		readDecisionState(tenantId, ref, actor, hierarchy) {
			const context = contextOf(ref.type);
			return readAccessInTransaction(context, tx, {
				tenantId,
				resourceId: ref.id,
				requiredEligibleSubjects: [actor],
				hierarchy,
			});
		},
		async listRegisteredFamilies() {
			const registered = await postgresActivationSession(
				tx,
				controlTables,
			).listRegisteredRelations();
			// Rows of another profile make the registry malformed (listRegisteredRelations).
			if (registered === "malformed") return "malformed";
			return registered.map((relation) => ({
				sharingTablePrefix: relation.sharingTablePrefix,
				resourceType: relation.resourceType,
				descriptorBinding: relation.descriptorBinding,
			}));
		},
		readActorRows: (input) =>
			// The shared registry-wide DS-5 scan (also used by the enrolled membership writers).
			postgresActorRows(tx, controlTables, {
				tenantId: input.tenantId,
				actor: input.actor,
				principals: input.principals,
				evaluatedAt: input.evaluatedAt,
				limit: input.limit,
				families: input.families,
			}),
		lockPrincipalGenerations: (tenantId, principals) =>
			lockPrincipalGenerations(tx, controlTables, tenantId, principals),
		seal: (expiries) => postgresSeal(tx, expiries, maxLifetimeMs),
	});
	const authority: PostgresHierarchyAuthority = Object.freeze({
		executor,
		configuration,
		bootstrap,
		authorityEpoch,
		configurationGeneration,
		controlTables,
		codec,
		commandIssuer,
		families,
		policyStoreId: issuer as string,
		serializableRetry: options.serializableRetry,
		runtime: bridge,
		contextOf,
		backendFor,
		async assertBindings(tx: SerializablePostgresTransaction) {
			// Immutable profile binding of EVERY bound family, checked as the first statements
			// of each attempt (before B): an unqualified Sharing relation that resolves outside its
			// registered schema (search_path) is `profile_mismatch` with no effect.
			for (const context of contexts.values())
				await assertPostgresProfileBinding(
					tx,
					context.writerBarrier as HierarchyControlTableNames,
					context.profileClaim,
				);
		},
	});
	capturedAuthorities.add(authority);
	return authority;
}

export function createPostgresHierarchyCommands(options: CreatePostgresHierarchyCommandsOptions) {
	return postgresHierarchyCommandsFor(capturePostgresHierarchyAuthority(options));
}

/**
 * R6 §7: confirm a corrupt structural finding in a SEPARATE adapter-owned transaction, never from
 * the aborted one. C0-3: the confirmation repeats the current-policy/graph proof before it walks or
 * changes lifecycle; a stale facade cannot quarantine. A failed confirmation makes no quarantine
 * claim and a later operation re-detects. Internal: the command facade and the protected writer.
 */
export async function confirmPostgresHierarchyCorruption(
	authority: PostgresHierarchyAuthority,
	tenantId: string,
	start: HierarchyRef,
): Promise<void> {
	const { configuration, authorityEpoch, configurationGeneration, controlTables, codec } =
		authority;
	await withSerializableRetry(
		authority.executor,
		async (tx) => {
			await authority.assertBindings(tx);
			return confirmHierarchyQuarantine(
				postgresHierarchySession(tx, controlTables, codec),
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
		authority.serializableRetry,
	).catch(() => undefined);
}

/**
 * The enrolled deletion effects: the application callback, then proof that the row and every live
 * Sharing row of the key are gone, the revision floor, the lifecycle record and the audit event.
 * Shared by `structure.delete` and the protected managed delete; the engine removes the link after.
 */
export async function applyPostgresHierarchyDelete(
	context: PostgresAdapterContext,
	tx: SerializablePostgresTransaction,
	input: {
		readonly tenantId: string;
		readonly target: HierarchyRef;
		readonly actor: ResourceRef;
		readonly lifecycle: Omit<Parameters<typeof recordLifecycle>[2], "occurredAt">;
		readonly occurredAt: Date;
		readonly deleteResource: (transaction: SerializablePostgresTransaction) => Promise<"applied">;
	},
): Promise<void> {
	const { tenantId, target } = input;
	const key = { tenantId, resourceId: target.id } as never;
	const otherTenants = (await keyChangesCascade(context, tx))
		? await otherTenantsSharingId(context, tx, key)
		: undefined;
	const incarnationId = await ownerIncarnation(context, tx, tenantId, target.id);
	if ((await input.deleteResource(tx)) !== "applied")
		abortLifecycle(tx, "Resource deletion callback did not report a completed delete");
	if (await resourceRow(context, tx, tenantId, target.id))
		abortLifecycle(tx, "Resource deletion callback left the resource row live");
	if (await deletedSharingSurvives(context, tx, key, otherTenants))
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
		{ incarnationId },
	);
}

/** The command facade over one captured authority (the control facade delegates to it). */
export function postgresHierarchyCommandsFor(authority: PostgresHierarchyAuthority) {
	if (!isPostgresHierarchyAuthority(authority))
		throw new TypeError("Hierarchy commands need a captured first-party authority");
	const {
		executor,
		configuration,
		authorityEpoch,
		configurationGeneration,
		codec,
		families,
		contextOf,
		backendFor,
		serializableRetry,
	} = authority;

	/** One command: a registered transaction; every non-applied outcome was rolled back. */
	const execute = async (
		tenantId: string,
		work: (tx: SerializablePostgresTransaction) => Parameters<typeof runHierarchyCommand>[1],
	): Promise<HierarchyCommandResult> => {
		try {
			return await withSerializableRetry(
				executor,
				async (tx) => {
					await authority.assertBindings(tx);
					return runHierarchyCommand(backendFor(tx), work(tx));
				},
				serializableRetry,
			);
		} catch (error) {
			if (error instanceof HierarchyCommandOutcome) {
				const result = error.result;
				if (result.status !== "corrupt") return result;
				await confirmPostgresHierarchyCorruption(authority, tenantId, result.start);
				throw new HierarchyUnavailableError("corrupt");
			}
			if (isHierarchyUnavailableError(error)) throw error;
			if (isRetryableSerializationError(error))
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
			// Codec v3: the command/control facade accepts ONLY the canonical TenantKey (a uuid alias or
			// malformed uuid is refused here, before any SQL and before B); it never normalizes, so
			// every policy, identity, bootstrap and control call of the command uses this one key.
			if (!isCanonicalTenantKey(tenantId, codec))
				throw new TypeError("Hierarchy command tenant is not its canonical tenant key");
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
				// The link stores the id as given and every read compares the column's canonical form:
				// a uuid spelled any other way (case, braces, hyphens) would never be placed.
				// (An unregistered type keeps its existing refusal inside the command.)
				let sqlType: PostgresAdapterContext["resourceSqlType"] | undefined;
				try {
					sqlType = contextOf(value.type).resourceSqlType;
				} catch {
					sqlType = undefined;
				}
				if (
					sqlType !== undefined &&
					(!validPostgresId(value.id, sqlType) ||
						canonicalPostgresId(value.id, sqlType) !== value.id)
				)
					throw new TypeError("Hierarchy reference id is not its column's canonical form");
				return Object.freeze({ type: value.type, id: value.id });
			};
			return Object.freeze({
				create(input: HierarchyCreateInput): Promise<HierarchyCommandResult> {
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
							// Fresh incarnation proof: absent at R on this transaction, present now, and the
							// callback wrote no Sharing row (owner/member/invitation/idempotency) for the key.
							if (!(await lockResourceRow(context, tx, tenantId, target.id)))
								abortLifecycle(tx, "Resource creation callback did not insert the resource row");
							const prewritten = await tx.query<SqlRow>(
								`${liveSharingSql(context, "tenant_id = $1 AND resource_id = $2")}\nLIMIT 1`,
								[tenantId, target.id],
							);
							if (prewritten.rows.length !== 0)
								abortLifecycle(
									tx,
									"Resource creation callback wrote Sharing state for the new key",
								);
							if (!(await seedSharingRevision(context, tx, tenantId, target.id)))
								abortLifecycle(tx, "Resource creation cannot seed a sharing revision");
							// A plain INSERT affecting exactly one row; the adapter mints the incarnation.
							const owner = await tx.query(
								`INSERT INTO ${context.ownerTable} (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id, incarnation_id)
VALUES ($1, $2, $3, $4, $5, $3, $4, gen_random_uuid()::text)`,
								[
									tenantId,
									target.id,
									principal.subject.type,
									principal.subject.id,
									input.occurredAt,
								],
							);
							if (owner.rowCount !== 1)
								abortLifecycle(tx, "Resource creation found Sharing state for the new key");
							await appendAudit(
								context,
								tx,
								{
									id: `resource.initialized:${crypto.randomUUID()}`,
									tenantId,
									resourceType: target.type,
									resourceId: target.id,
									actor: raw,
									action: "resource.initialized",
									subject: { type: principal.subject.type, id: principal.subject.id },
									occurredAt: input.occurredAt,
									idempotencyKey: "resource.initialized",
								},
								"live owner",
							);
						},
					}));
				},
				delete(input: HierarchyDeleteInput): Promise<HierarchyCommandResult> {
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
					// Actor-bound: another actor's (or another fingerprint's) record never replays.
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
							applyPostgresHierarchyDelete(contextOf(target.type), tx, {
								tenantId,
								target,
								actor: raw,
								lifecycle,
								occurredAt: input.occurredAt,
								deleteResource: input.deleteResource,
							}),
					}));
				},
				move(input: HierarchyMoveInput): Promise<HierarchyCommandResult> {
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
							// A relocation keeps the resource: same key, incarnation, sharing revision and
							// owner/member rows (application columns such as the version may change).
							const after = await sharingFingerprint(context, tx, tenantId, target.id);
							if (
								before === undefined ||
								after !== before ||
								!(await lockResourceRow(context, tx, tenantId, target.id))
							)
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

export type PostgresHierarchyCommands = ReturnType<typeof createPostgresHierarchyCommands>;
export { isHierarchyUnavailableError };
