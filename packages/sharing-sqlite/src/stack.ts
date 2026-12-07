import { applyPolicyCatalogRegistration } from "./policy-catalog.js";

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
	createSqliteSharingAdapter,
	type CreateSqliteSharingAdapterOptions,
	type SqliteSharingAdapter,
} from "./adapter.js";
import { isBunSqliteQueryExecutor } from "./bun-query-executor.js";
import {
	enableSqliteInheritedReads,
	createSqliteHierarchyControl,
	type EnableSqliteInheritedReadsOptions,
} from "./inherited-sharing.js";
import { createSqliteLocalIdentityProjection } from "./local-identity-projection.js";
import { applyResourceSharingMigrations } from "./migrate.js";
import {
	createSqlitePolicyStore,
	createSqlitePolicyFence,
	createPolicyStoreMigrations,
	createPolicyStoreRollbackMigrations,
} from "./policy-store.js";
import { applyPolicyStoreMigrations } from "./policy-store.js";
import {
	createSqliteProtectedWriteAdapter,
	type CreateSqliteProtectedWriteAdapterOptions,
} from "./protected-authority.js";
import { createProtectedWriteMigrations } from "./protected-write-migrations.js";
import { applyProtectedWriteMigrations } from "./protected-write-migrations.js";
import {
	createResourceSharingMigrations,
	createResourceSharingRollbackMigrations,
	type SqliteResourceDescriptor,
} from "./schema.js";
type AdapterOptions = CreateSqliteSharingAdapterOptions;
type WriterOptions = Pick<
	CreateSqliteProtectedWriteAdapterOptions,
	"environmentId" | "authorityEpoch" | "managed" | "managedMove" | "journalPrefix" | "maxLifetimeMs"
>;
export interface SqliteSharingStackOptions {
	readonly storage: {
		readonly executor: AdapterOptions["executor"];
		readonly policyStore?: Parameters<typeof createSqlitePolicyFence>[0];
	};
	readonly definition: {
		readonly policy: RolebookPolicy;
		readonly resources: Readonly<Record<string, Omit<SharingResourceConfiguration, "adapter">>>;
	};
	readonly descriptors: Readonly<Record<string, SqliteResourceDescriptor>>;
	readonly identity: {
		readonly source: CreateSharingOptions["identity"];
		readonly lockInvitationRecipient?: AdapterOptions["lockInvitationRecipient"];
	} & (
		| { readonly projection: Parameters<typeof createSqliteLocalIdentityProjection>[0] }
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
			EnableSqliteInheritedReadsOptions,
			"identity" | "definition" | "configurationGeneration"
		> &
			({ readonly configurationGeneration: string } | { readonly label: string });
	};
	readonly requireCapabilities?: readonly StackCapability[];
}

export interface SqliteSharingStack {
	readonly sharing:
		| ReturnType<typeof createSharing>
		| Awaited<ReturnType<typeof createVersionedSharing>>;
	readonly adapters: Readonly<Record<string, SqliteSharingAdapter>>;
	readonly policyStore: ReturnType<typeof createSqlitePolicyStore> | undefined;
	readonly hierarchy: ReturnType<typeof createSqliteHierarchyControl> | undefined;
	readonly protectedWrites:
		| Readonly<Record<string, ReturnType<typeof createSqliteProtectedWriteAdapter>>>
		| undefined;
	readonly migrations: ReturnType<typeof buildMigrations>;
}
export async function createSqliteSharingStack(
	options: SqliteSharingStackOptions,
): Promise<SqliteSharingStack> {
	const { executor } = options.storage;
	const require = new Set(options.requireCapabilities);
	const { invitationTokens, listingCursorKey } = options;
	if (!isBunSqliteQueryExecutor(executor))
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
	const fencePolicy = versioned ? createSqlitePolicyFence(policyOptions) : undefined;
	const identity = options.identity;
	const { source, lockInvitationRecipient } = identity;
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
		createSqliteLocalIdentityProjection({ ...projectionOptions, groupSubjectTypes });
	if (!projection && (hierarchyInput || writes))
		missingStackBinding(hierarchyInput ? "hierarchy" : "protectedWrites", "identity.projection");
	const fences =
		projection ?? ("fences" in identity ? Object.freeze({ ...identity.fences }) : undefined);
	if (typeof fences?.lockEligibleSubjects !== "function")
		throw new TypeError("Sharing stacks require a tenant eligibility fence");
	const resolver =
		projection?.identity ?? ("pageResolver" in identity ? identity.pageResolver : undefined);
	const descriptors = captureStackDescriptor(options.descriptors);
	const adapters: Record<string, SqliteSharingAdapter> = Object.create(null);
	const resources: Record<string, SharingResourceConfiguration> = Object.create(null);
	if (Object.keys(descriptors).length !== Object.keys(options.definition.resources).length)
		throw new TypeError("Expected one descriptor per resource");
	for (const [type, config] of Object.entries(options.definition.resources)) {
		const resource = descriptors[type];
		if (!Object.hasOwn(descriptors, type) || resource?.resourceType !== type)
			throw new TypeError("Resource descriptor type mismatch");
		const adapter = createSqliteSharingAdapter({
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
		enableSqliteInheritedReads({ ...hierarchy, definition, identity: projection });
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
	const store = versioned ? createSqlitePolicyStore({ ...policyOptions, executor }) : undefined;
	const live = store && (await createVersionedSharing({ ...shared, policyStore: store }));
	const control =
		live &&
		hierarchy &&
		createSqliteHierarchyControl({ ...hierarchy, sharing: live, policy: definition.policy });
	const protectedWrites =
		live &&
		writes &&
		projection &&
		Object.freeze(
			Object.fromEntries(
				Object.entries(writes).map(([type, config]) => [
					type,
					createSqliteProtectedWriteAdapter({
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
	descriptors: SqliteSharingStackOptions["descriptors"],
	policyOptions: NonNullable<Parameters<typeof createSqlitePolicyFence>[0]>,
	versioned: boolean,
	writes: Readonly<Record<string, WriterOptions>> | undefined,
	hierarchy: boolean,
) {
	const journals = [...new Set(Object.values(writes ?? {}).map((w) => w.journalPrefix))];
	const entries = Object.values(descriptors);
	const steps = [
		...(versioned ? createPolicyStoreMigrations(policyOptions) : []),
		...entries.flatMap((d) => createResourceSharingMigrations(d)),
		...journals.flatMap((tablePrefix) => createProtectedWriteMigrations({ tablePrefix })),
	];
	return stackMigrationPlan(
		steps,
		async () => {
			if (versioned) await applyPolicyStoreMigrations(executor, policyOptions);
			for (const d of entries) await applyResourceSharingMigrations(executor, d);
			if (writes || hierarchy)
				await applyPolicyCatalogRegistration(executor, {
					policyStore: { tablePrefix: policyOptions.tablePrefix ?? "rolebook" },
					controlPrefixes: [
						...new Set(entries.map((d) => d.hierarchyControl?.prefix ?? "rolebook_control")),
					],
				});
			for (const tablePrefix of journals)
				await applyProtectedWriteMigrations(executor, { tablePrefix });
		},
		(dropAudit) => [
			...entries.flatMap((d) => createResourceSharingRollbackMigrations(d, { dropAudit })),
			// The policy family owns audit history and can only be rolled back as a whole.
			...(versioned && dropAudit ? createPolicyStoreRollbackMigrations(policyOptions) : []),
		],
	);
}

/** Prepare the same explicit migration plan before starting a versioned deployment. */
export function planSqliteSharingStackMigrations(
	options: Pick<SqliteSharingStackOptions, "storage" | "descriptors" | "features">,
) {
	const { executor } = options.storage;
	if (!isBunSqliteQueryExecutor(executor)) missingStackBinding("listing", "checkedQueryExecutor");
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
