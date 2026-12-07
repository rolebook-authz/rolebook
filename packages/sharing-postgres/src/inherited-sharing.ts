import type { ResourceRef, RolebookPolicy } from "@rolebook/core";
import type { AdoptionPlacement } from "@rolebook/sharing";
import type { SharingDefinition } from "@rolebook/sharing";
import type {
	HierarchyCommandsInput,
	SharingResourceConfigurations,
	VersionedResourceSharing,
} from "@rolebook/sharing";
import {
	assertInheritanceMatchesCommands,
	bindHierarchyCommandConfiguration,
	getVersionedTransactionRuntime,
	type HierarchyControlJobResult,
	type ReadmissionPreviewInput,
	type ReadmissionPreviewResult,
	type HierarchyControlResult,
	inheritanceBindingOf,
	inheritingSharingTypes,
} from "@rolebook/sharing/internal/transaction-runtime";
import { getPostgresAdapterAuthority, type PostgresSharingAdapter } from "./adapter.js";
import { storageClaimable } from "./inherited-flat-refusal.js";
/**
 * The public, supported way to switch on inherited access (`sharing.inheritance/1`) for PostgreSQL.
 *
 * 1. `enablePostgresInheritedReads` binds every opted-in type's first-party adapter to the deployment's
 *    inherited-read configuration (replacing the internal readiness gate for applications).
 * 2. `createPostgresHierarchyControl` is the actor-authorized control facade: enroll, inventory,
 *    activate, release a quarantine, repair heights, and place/move/delete resources in the managed
 *    hierarchy. Every action is decided by Rolebook against the configured bootstrap authority or
 *    the resources involved; there is no unauthenticated structural write.
 *
 * Nothing here changes an application that does not opt in: a definition without
 * `inheritance: "ancestors"` is refused by both entry points. An opted-in type is never served on a
 * tenant that is not enrolled (`not_enrolled`): the Sharing instance claims its storage.
 */

/** The adapter's authority, or undefined for anything but an original first-party adapter. */
function tryAuthority(adapter: PostgresSharingAdapter | undefined) {
	if (adapter === undefined) return undefined;
	try {
		return getPostgresAdapterAuthority(adapter);
	} catch {
		return undefined;
	}
}
import {
	checkPostgresBootstrapRelations,
	type PostgresBootstrapIntegrity,
} from "./hierarchy-bootstrap.js";
import type { PostgresHierarchyAuthority } from "./hierarchy-commands.js";
import {
	createPostgresHierarchyControl as createHeldPostgresHierarchyControl,
	type PostgresHierarchyControl,
	postgresHierarchyControlAuthorityOf,
	postgresHierarchyControlOperations,
} from "./hierarchy-control.js";
import {
	configurePostgresAdapterHierarchyReads,
	postgresHierarchyReadConfiguration,
} from "./hierarchy-reads.js";
import {
	postgresLocalProjectionIssuer,
	postgresLocalProjectionRelation,
} from "./local-identity-projection.js";
import type { createPostgresLocalIdentityProjection } from "./local-identity-projection.js";
import type { SerializableRetryOptions } from "./sql.js";

export interface EnablePostgresInheritedReadsOptions {
	/** The Sharing definition; every type with `inheritance: "ancestors"` is enabled. */
	readonly definition: SharingDefinition;
	/** The hierarchy command map; it covers opted-in types and their managed ancestors. */
	readonly commands: HierarchyCommandsInput;
	/** From `hierarchyConfigurationGeneration({ label, definition, commands })`. */
	readonly configurationGeneration: string;
	/** The deployment's authority epoch; every tenant admission must carry it. */
	readonly authorityEpoch: string;
	/**
	 * The complete local identity projection (`createPostgresLocalIdentityProjection`). Inherited
	 * reads resolve the actor from it inside the read transaction; the generic identity adapter is
	 * never consulted for an enrolled tenant.
	 */
	readonly identity: ReturnType<typeof createPostgresLocalIdentityProjection>;
	/** The profile's one bootstrap integrity provider (`createPostgresBootstrapIntegrity`). */
	readonly bootstrap: PostgresBootstrapIntegrity;
}

function commandDigestSuffix(definition: SharingDefinition, commands: HierarchyCommandsInput) {
	return `#cmd-${bindHierarchyCommandConfiguration(definition.policy, definition.resources, commands).digest}`;
}

/**
 * Enable inherited reads on every opted-in type's adapter. Call once, after `defineSharing` and
 * before `createVersionedSharing`. Every option is read once, and every adapter is validated
 * (first-party PostgreSQL adapter with `pageIdentity`, not shared between types, not already enabled,
 * one control profile equal to the bootstrap provider's, relations distinct from the bootstrap
 * table) before any is changed. Throws when that fails, when `identity` is not a first-party local
 * identity projection, when the definition also holds a non-inheriting first-party PostgreSQL type,
 * when the command map omits a managed scope or includes an unrelated type, or when `configurationGeneration` does not
 * bind this definition and command map. The storage of an opted-in type refuses tenants that are not
 * enrolled (`not_enrolled`), by type, once a Sharing instance claims it.
 */
export function enablePostgresInheritedReads(options: EnablePostgresInheritedReadsOptions): void {
	const { definition, commands, configurationGeneration } = options;
	assertInheritanceMatchesCommands(definition.resources, commands, definition.policy);
	if (
		typeof configurationGeneration !== "string" ||
		!configurationGeneration.endsWith(commandDigestSuffix(definition, commands))
	)
		throw new TypeError("configurationGeneration does not bind this command map");
	// Every option is read once; the captured objects are what is checked and what is installed.
	const projection: unknown = options.identity;
	const identity = (projection as { readonly identity?: unknown } | null)?.identity;
	const issuer = postgresLocalProjectionIssuer(identity);
	if (issuer === undefined)
		throw new TypeError("Inherited reads need a first-party PostgreSQL local identity projection");
	const bootstrap = options.bootstrap;
	const authorityEpoch = options.authorityEpoch;
	const inheriting = new Set(inheritingSharingTypes(definition.resources));
	const adapters = new Set<PostgresSharingAdapter>();
	const profiles = new Set<string>();
	const managed = new Set(Object.keys(commands.types));
	for (const type of managed) {
		const adapter = definition.resources[type]?.adapter as PostgresSharingAdapter | undefined;
		const context = adapter === undefined ? undefined : tryAuthority(adapter);
		const profile = context?.writerBarrier?.profileId;
		if (!adapter || !context || profile === undefined)
			throw new TypeError(`Inherited type ${type} needs a first-party PostgreSQL adapter`);
		if (adapters.has(adapter))
			throw new TypeError(`Inherited type ${type} shares its adapter with another type`);
		if ((context.options as { readonly pageIdentity?: unknown }).pageIdentity === undefined)
			throw new TypeError(`Inherited type ${type} needs an adapter configured with pageIdentity`);
		if (postgresHierarchyReadConfiguration(context) !== undefined)
			throw new TypeError(`Inherited reads are already enabled for type ${type}`);
		if (!storageClaimable(context.options, inheriting.has(type) ? "inheriting" : "managed"))
			throw new TypeError(
				`Inherited type ${type} uses storage that already serves flat access in this process`,
			);
		profiles.add(profile);
		adapters.add(adapter);
	}
	// The hierarchy command and control facades serve one control profile, the bootstrap provider's.
	const [profile] = profiles;
	if (profiles.size !== 1 || bootstrap?.profileId !== profile)
		throw new TypeError(
			"Inherited types need one hierarchy control profile, the bootstrap provider's",
		);
	// A first-party type that does not inherit cannot share the definition: on the inheriting
	// profile enrolling a tenant would make it unreadable there, and the command facade serves one
	// profile. Put unrelated flat types in their own Sharing definition and instance.
	for (const [type, configuration] of Object.entries(definition.resources)) {
		if (managed.has(type)) continue;
		if (tryAuthority(configuration?.adapter as never) !== undefined)
			throw new TypeError(
				`Type ${type} does not inherit; put flat PostgreSQL types in their own Sharing definition`,
			);
	}
	// Every adapter's relations against the bootstrap provider, before any adapter is bound.
	for (const adapter of adapters) {
		const context = tryAuthority(adapter);
		if (!context) throw new TypeError("Inherited reads need first-party PostgreSQL adapters");
		const projectionRelation = postgresLocalProjectionRelation(identity);
		checkPostgresBootstrapRelations(bootstrap, profile as string, [
			context.resourceTable,
			context.ownerTable,
			context.memberTable,
			context.invitationTable,
			context.idempotencyTable,
			context.auditTable,
			context.lifecycleTable,
			context.revisionFloorTable,
			...(projectionRelation === undefined ? [] : [projectionRelation as string]),
		]);
	}
	const inheritance = inheritanceBindingOf(definition.resources);
	const fences = issuer.fences as unknown as {
		readonly lockEligibleSubjects: never;
		readonly revalidateAuthorizationFacts: never;
	};
	for (const adapter of adapters)
		configurePostgresAdapterHierarchyReads(adapter, {
			authorityEpoch,
			configurationGeneration,
			identity: identity as never,
			fences: {
				lockEligibleSubjects: fences.lockEligibleSubjects,
				revalidateAuthorizationFacts: fences.revalidateAuthorizationFacts,
			},
			bootstrap,
			inheritance,
		});
}

export interface CreatePostgresHierarchyControlOptions {
	/** The versioned Sharing instance whose inherited types were enabled. */
	readonly sharing: VersionedResourceSharing<SharingResourceConfigurations>;
	/** The definition policy; it validates the command map. */
	readonly policy: RolebookPolicy;
	/** The same command map `hierarchyConfigurationGeneration` bound. */
	readonly commands: HierarchyCommandsInput;
	/** The same bootstrap provider every inherited read configuration binds. */
	readonly bootstrap: PostgresBootstrapIntegrity;
	readonly authorityEpoch: string;
	readonly configurationGeneration: string;
	readonly serializableRetry?: SerializableRetryOptions;
}

/**
 * A control action's answer. Through this facade `enroll`, `activate` and `releaseQuarantine` may also answer
 * `unlinked_resources` (see `createPostgresHierarchyControl`).
 */
export type PostgresHierarchyControlResult = HierarchyControlResult;

/** The public, actor-authorized hierarchy control facade. */
export interface PostgresInheritanceControl {
	previewPublishReadmission(
		input: ReadmissionPreviewInput & { readonly tenantId: string; readonly actor: ResourceRef },
	): Promise<ReadmissionPreviewResult>;
	forTenant(scope: { readonly tenantId: string; readonly actor: ResourceRef }): {
		previewPublishReadmission(input: ReadmissionPreviewInput): Promise<ReadmissionPreviewResult>;
		enroll(input: { readonly idempotencyKey: string }): Promise<PostgresHierarchyControlResult>;
		enrollForAdoption(input: {
			readonly idempotencyKey: string;
		}): Promise<PostgresHierarchyControlResult>;
		adoptBatch(input: {
			readonly idempotencyKey: string;
			readonly placements: readonly AdoptionPlacement[];
		}): Promise<PostgresHierarchyControlResult>;
		activate(input: { readonly idempotencyKey: string }): Promise<PostgresHierarchyControlResult>;
		releaseQuarantine(input: { readonly idempotencyKey: string }): Promise<HierarchyControlResult>;
		repairHeights(): Promise<HierarchyControlResult>;
		readonly structure: ReturnType<PostgresHierarchyControl["forTenant"]>["structure"];
	};
}

const heldControls = new WeakMap<object, PostgresHierarchyControl>();

/**
 * The actor-authorized hierarchy control facade over a versioned Sharing instance whose inherited
 * types were enabled with `enablePostgresInheritedReads` under the same epoch, generation and
 * bootstrap provider. `forTenant({ tenantId, actor })` returns `enroll`, `enrollForAdoption`, `adoptBatch`, `activate`,
 * `releaseQuarantine`, `repairHeights` and `structure` (`create`, `move`, `delete`).
 *
 * Initialized flat resources may be enrolled for adoption and placed in bounded batches before activation.
 */
export function createPostgresHierarchyControl(
	options: CreatePostgresHierarchyControlOptions,
): PostgresInheritanceControl {
	const resources = getVersionedTransactionRuntime(options.sharing).definitionResources;
	assertInheritanceMatchesCommands(resources, options.commands, options.policy);
	// The held control checks placement before ordinary enrollment and activation.
	const held = createHeldPostgresHierarchyControl(options);
	const facade: PostgresInheritanceControl = Object.freeze({
		previewPublishReadmission({
			tenantId,
			actor,
			...candidate
		}: ReadmissionPreviewInput & { readonly tenantId: string; readonly actor: ResourceRef }) {
			return held.forTenant({ tenantId, actor }).previewPublishReadmission(candidate);
		},
		forTenant(scope: { readonly tenantId: string; readonly actor: ResourceRef }) {
			const actor = scope.actor;
			const captured = {
				tenantId: scope.tenantId,
				actor: { type: actor.type, id: actor.id },
			};
			const tenant = held.forTenant(captured);
			return Object.freeze({
				previewPublishReadmission: (input: ReadmissionPreviewInput) =>
					facade.previewPublishReadmission({ ...input, ...captured }),
				enrollForAdoption: tenant.enrollForAdoption,
				adoptBatch: tenant.adoptBatch,
				enroll: (input: { readonly idempotencyKey: string }) => tenant.enroll(input),
				activate: (input: { readonly idempotencyKey: string }) => tenant.activate(input),
				releaseQuarantine: (input: { readonly idempotencyKey: string }) =>
					tenant.releaseQuarantine(input),
				repairHeights: () => tenant.repairHeights(),
				structure: tenant.structure,
			});
		},
	});
	heldControls.set(facade, held);
	return facade;
}

/**
 * Internal (the protected writer): the one captured hierarchy authority of a public control facade
 * or of the held facade it wraps; `undefined` for anything else.
 */
export function postgresControlHierarchyAuthority(
	control: unknown,
): PostgresHierarchyAuthority | undefined {
	if (typeof control !== "object" || control === null) return undefined;
	return postgresHierarchyControlAuthorityOf(heldControls.get(control) ?? control);
}

/**
 * One bounded, resumable batch of the activation inventory (contract IN-7) for a tenant in
 * `building`: call until it answers `complete`, then `activate`. An operator job, not an actor
 * command: it changes no authority and only records what activation must refuse.
 */
export function runPostgresHierarchyInventory(
	control: PostgresInheritanceControl,
	tenantId: string,
	batchSize?: number,
): Promise<HierarchyControlJobResult> {
	const held = heldControls.get(control);
	const operations = held === undefined ? undefined : postgresHierarchyControlOperations(held);
	if (!operations) throw new TypeError("Expected a PostgreSQL hierarchy control facade");
	return operations.runInventoryBatch(tenantId, batchSize);
}

/** Rotate an enrolled tenant to this deployment's externally admitted recovery epoch. */
export function rotatePostgresHierarchyEpoch(
	control: PostgresInheritanceControl,
	tenantId: string,
	provider: import("@rolebook/sharing").HierarchyEpochProvider,
): Promise<HierarchyControlJobResult> {
	const held = heldControls.get(control);
	const operations = held === undefined ? undefined : postgresHierarchyControlOperations(held);
	if (!operations || typeof provider !== "function")
		throw new TypeError("Expected a PostgreSQL hierarchy control facade");
	return operations.rotateAuthorityEpoch(tenantId, provider);
}
