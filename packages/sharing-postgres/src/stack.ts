import { assertAccountStack } from "./account-identity.js";
import { descriptorHierarchyProfile } from "./hierarchy-profile.js";
import { createPolicyCatalogRegistrationMigrations } from "./policy-catalog.js";

import type { RolebookPolicy } from "@rolebook/core";
import {
	hierarchyConfigurationGeneration,
	createSharing,
	createVersionedSharing,
	defineSharing,
	type SharingResourceConfiguration,
	type CreateSharingOptions,
	type StackCapability,
} from "@rolebook/sharing";
import {
	captureStackDescriptor,
	missingStackBinding,
	disabledStackTokens,
	stackMigrationPlan,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	createPostgresSharingAdapter,
	type CreatePostgresSharingAdapterOptions,
	type PostgresSharingAdapter,
} from "./adapter.js";
import {
	enablePostgresInheritedReads,
	createPostgresHierarchyControl,
	type EnablePostgresInheritedReadsOptions,
} from "./inherited-sharing.js";
import { createPostgresLocalIdentityProjection } from "./local-identity-projection.js";
import { applyPostgresMigrations } from "./migrate.js";
import { isCheckedPgExecutor } from "./pg-executor.js";
import {
	createPostgresPolicyStore,
	createPostgresPolicyFence,
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
} from "./policy-store.js";
import {
	createPostgresProtectedWriteAdapter,
	type CreatePostgresProtectedWriteAdapterOptions,
} from "./protected-authority.js";
import { createProtectedWriteMigrations } from "./protected-write-migrations.js";
import {
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	type PostgresResourceDescriptor,
} from "./schema.js";
type AdapterOptions = CreatePostgresSharingAdapterOptions;
type WriterOptions = Pick<
	CreatePostgresProtectedWriteAdapterOptions,
	"environmentId" | "authorityEpoch" | "managed" | "managedMove" | "journalPrefix" | "maxLifetimeMs"
>;
export interface PostgresSharingStackOptions {
	readonly storage: {
		readonly executor: AdapterOptions["executor"];
		readonly policyStore?: Parameters<typeof createPostgresPolicyFence>[0];
	};
	readonly definition: {
		readonly policy: RolebookPolicy;
		readonly resources: Readonly<Record<string, Omit<SharingResourceConfiguration, "adapter">>>;
	};
	readonly descriptors: Readonly<Record<string, PostgresResourceDescriptor>>;
	readonly identity: {
		readonly source: CreateSharingOptions["identity"];
		readonly lockInvitationRecipient?: AdapterOptions["lockInvitationRecipient"];
	} & (
		| { readonly projection: Parameters<typeof createPostgresLocalIdentityProjection>[0] }
		| {
				readonly fences: Pick<
					AdapterOptions,
					"lockEligibleSubjects" | "readEligibleSubjects" | "revalidateAuthorizationFacts"
				>;
				readonly pageResolver?: NonNullable<AdapterOptions["pageIdentity"]>["resolver"];
		  }
	);
	readonly invitationTokens?: CreateSharingOptions["invitationTokens"];
	readonly listingCursorKey?: CreateSharingOptions["listingCursorKey"];
	readonly features?: {
		readonly listing?: boolean;
		readonly versioned?: boolean;
		readonly protectedWrites?: Readonly<Record<string, WriterOptions>>;
		readonly teams?: AdapterOptions["groupGraph"];
		readonly hierarchy?: Omit<
			EnablePostgresInheritedReadsOptions,
			"identity" | "definition" | "configurationGeneration"
		> &
			({ readonly configurationGeneration: string } | { readonly label: string });
	};
	readonly requireCapabilities?: readonly StackCapability[];
}

export interface PostgresSharingStack {
	readonly sharing:
		| ReturnType<typeof createSharing>
		| Awaited<ReturnType<typeof createVersionedSharing>>;
	readonly adapters: Readonly<Record<string, PostgresSharingAdapter>>;
	readonly policyStore: ReturnType<typeof createPostgresPolicyStore> | undefined;
	readonly hierarchy: ReturnType<typeof createPostgresHierarchyControl> | undefined;
	readonly protectedWrites:
		| Readonly<Record<string, ReturnType<typeof createPostgresProtectedWriteAdapter>>>
		| undefined;
	readonly migrations: ReturnType<typeof buildMigrations>;
}
export async function createPostgresSharingStack(
	options: PostgresSharingStackOptions,
): Promise<PostgresSharingStack> {
	const { executor } = options.storage;
	const require = new Set(options.requireCapabilities);
	const { invitationTokens, listingCursorKey } = options;
	if (!isCheckedPgExecutor(executor))
		missingStackBinding(require.values().next().value ?? "listing", "checkedQueryExecutor");
	const features = options.features;
	if (features?.listing) require.add("listing");
	const writes = captureStackDescriptor(features?.protectedWrites);
	const h = features?.hierarchy;
	const hierarchyInput = h && Object.freeze({ ...h, commands: captureStackDescriptor(h.commands) });
	if (writes) require.add("protectedWrites");
	if (hierarchyInput) require.add("hierarchy");
	if (require.has("hierarchy") && !hierarchyInput)
		missingStackBinding("hierarchy", "features.hierarchy");
	if (require.has("protectedWrites") && !writes)
		missingStackBinding("protectedWrites", "features.protectedWrites");
	if (require.has("emailInvitations") && !invitationTokens)
		missingStackBinding("emailInvitations", "invitationTokens");
	const versioned = Boolean(features?.versioned || hierarchyInput || writes);
	if (versioned) require.add("versioned");
	const policyOptions = captureStackDescriptor(options.storage.policyStore ?? {});
	const fencePolicy = versioned ? createPostgresPolicyFence(policyOptions) : undefined;
	const identity = options.identity;
	const { source, lockInvitationRecipient } = identity;
	assertAccountStack(identity, source, executor);
	const projectionOptions =
		"projection" in identity ? captureStackDescriptor(identity.projection) : undefined;
	const teamGraph = features?.teams && Object.freeze({ ...features.teams });
	const groupSubjectTypes = Object.freeze([
		...new Set([
			...(projectionOptions?.groupSubjectTypes ?? ["team"]),
			...(teamGraph ? [teamGraph.teamType] : []),
		]),
	]);
	const projection =
		projectionOptions &&
		createPostgresLocalIdentityProjection({ ...projectionOptions, groupSubjectTypes });
	if (!projection && (hierarchyInput || writes))
		missingStackBinding(hierarchyInput ? "hierarchy" : "protectedWrites", "identity.projection");
	const fences =
		projection ?? ("fences" in identity ? Object.freeze({ ...identity.fences }) : undefined);
	if (typeof fences?.lockEligibleSubjects !== "function")
		throw new TypeError("Sharing stacks require a tenant eligibility fence");
	const resolver =
		projection?.identity ?? ("pageResolver" in identity ? identity.pageResolver : undefined);
	const descriptors = captureStackDescriptor(options.descriptors);
	const adapters: Record<string, PostgresSharingAdapter> = Object.create(null);
	const resources: Record<string, SharingResourceConfiguration> = Object.create(null);
	if (Object.keys(descriptors).length !== Object.keys(options.definition.resources).length)
		throw new TypeError("Expected one descriptor per resource");
	for (const [type, config] of Object.entries(options.definition.resources)) {
		const resource = descriptors[type];
		if (!Object.hasOwn(descriptors, type) || resource?.resourceType !== type)
			throw new TypeError("Resource descriptor type mismatch");
		const adapter = createPostgresSharingAdapter({
			executor,
			resource,
			lockEligibleSubjects: fences.lockEligibleSubjects,
			...(fences.readEligibleSubjects && { readEligibleSubjects: fences.readEligibleSubjects }),
			...(fences.revalidateAuthorizationFacts && {
				revalidateAuthorizationFacts: fences.revalidateAuthorizationFacts,
			}),
			...(resolver && { pageIdentity: { source, resolver } }),
			...(lockInvitationRecipient && { lockInvitationRecipient }),
			...(fencePolicy && { fencePolicy }),
			groupSubjectTypes,
			...(teamGraph && { groupGraph: teamGraph }),
		});
		adapters[type] = adapter;
		resources[type] = { ...config, adapter };
	}
	Object.freeze(adapters);
	const definition = defineSharing({ policy: options.definition.policy, resources });
	const hierarchy =
		hierarchyInput &&
		Object.freeze({
			...hierarchyInput,
			configurationGeneration:
				"label" in hierarchyInput
					? hierarchyConfigurationGeneration({
							label: hierarchyInput.label,
							definition,
							commands: hierarchyInput.commands,
						})
					: hierarchyInput.configurationGeneration,
		});
	if (hierarchy && projection)
		enablePostgresInheritedReads({ ...hierarchy, definition, identity: projection });
	if (
		writes &&
		(!Object.keys(writes).length ||
			Object.entries(writes).some(([type, config]) => !adapters[type] || !config.managed))
	)
		missingStackBinding("protectedWrites", "managed resource descriptor");
	const migrations = buildMigrations(
		executor,
		descriptors,
		policyOptions,
		versioned,
		writes,
		Boolean(hierarchy),
	);
	const shared = {
		definition,
		identity: source,
		invitationTokens: invitationTokens ?? disabledStackTokens,
		...(listingCursorKey !== undefined && { listingCursorKey }),
		requireCapabilities: [...require].filter((c) => c !== "hierarchy" && c !== "protectedWrites"),
	};
	const store = versioned ? createPostgresPolicyStore({ ...policyOptions, executor }) : undefined;
	const live = store && (await createVersionedSharing({ ...shared, policyStore: store }));
	const control =
		live &&
		hierarchy &&
		createPostgresHierarchyControl({ ...hierarchy, sharing: live, policy: definition.policy });
	const protectedWrites =
		live &&
		writes &&
		projection &&
		Object.freeze(
			Object.fromEntries(
				Object.entries(writes).map(([type, config]) => [
					type,
					createPostgresProtectedWriteAdapter({
						...config,
						adapter: adapters[type] ?? missingStackBinding("protectedWrites", type),
						identity: projection.identity,
						sharing: live,
						...(control && { hierarchy: { control } }),
					}),
				]),
			),
		);
	return Object.freeze({
		sharing: live ?? createSharing(shared),
		adapters,
		migrations,
		policyStore: store,
		hierarchy: control,
		protectedWrites,
	});
}

function buildMigrations(
	executor: AdapterOptions["executor"],
	descriptors: PostgresSharingStackOptions["descriptors"],
	policyOptions: NonNullable<Parameters<typeof createPostgresPolicyFence>[0]>,
	versioned: boolean,
	writes: Readonly<Record<string, WriterOptions>> | undefined,
	hierarchy: boolean,
) {
	const journals = [...new Set(Object.values(writes ?? {}).map((w) => w.journalPrefix))];
	const entries = Object.values(descriptors);
	const register =
		writes || hierarchy
			? createPolicyCatalogRegistrationMigrations({
					policyStore: {
						schema:
							policyOptions.schema ??
							missingStackBinding(
								hierarchy ? "hierarchy" : "protectedWrites",
								"storage.policyStore.schema",
							),
						tablePrefix: policyOptions.tablePrefix ?? "rolebook",
					},
					profiles: entries.map(
						(d) =>
							descriptorHierarchyProfile(d) ??
							missingStackBinding(
								hierarchy ? "hierarchy" : "protectedWrites",
								"resource control profile",
							),
					),
				})
			: [];
	// The policy-store DDL names the store's own schema when it has one, as the runtime store and
	// fence do: apply and rollback never resolve the family through the migrating session's
	// search_path to a same-prefix family elsewhere.
	const policyMigrationOptions = {
		...(policyOptions.tablePrefix === undefined ? {} : { tablePrefix: policyOptions.tablePrefix }),
		...(policyOptions.schema === undefined ? {} : { schema: policyOptions.schema }),
	};
	const steps = [
		...(versioned ? createPolicyStoreMigrations(policyMigrationOptions) : []),
		...entries.flatMap((d) => createResourceSharingMigrations(d)),
		...register,
		...journals.flatMap((tablePrefix) => createProtectedWriteMigrations({ tablePrefix })),
	];
	return stackMigrationPlan(
		steps,
		() => applyPostgresMigrations(executor, steps),
		(dropAudit) => [
			...entries.flatMap((d) => createResourceSharingRollbackMigrations(d, { dropAudit })),
			// The policy family owns audit history and can only be rolled back as a whole.
			...(versioned && dropAudit
				? createPolicyStoreRollbackMigrations(policyMigrationOptions)
				: []),
		],
	);
}

/** Prepare the same explicit migration plan before starting a versioned deployment. */
export function planPostgresSharingStackMigrations(
	options: Pick<PostgresSharingStackOptions, "storage" | "descriptors" | "features">,
) {
	const { executor } = options.storage;
	if (!isCheckedPgExecutor(executor)) missingStackBinding("listing", "checkedQueryExecutor");
	const { protectedWrites: writes, hierarchy, versioned } = options.features ?? {};
	return buildMigrations(
		executor,
		captureStackDescriptor(options.descriptors),
		captureStackDescriptor(options.storage.policyStore ?? {}),
		Boolean(versioned || writes || hierarchy),
		captureStackDescriptor(writes),
		Boolean(hierarchy),
	);
}
