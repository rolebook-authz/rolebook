import type { PolicyStore } from "./policy-store.js";
import type { CreateSharingOptions } from "./sharing.js";
import type { SharingResourceConfigurations } from "./types.js";

export type SharingCoreCapability = "listing" | "versioned" | "emailInvitations";
export type StackCapability = SharingCoreCapability | "protectedWrites" | "hierarchy";

export class RolebookConfigurationError<Code extends string = string> extends Error {
	constructor(
		readonly code: Code,
		message: string,
		readonly capability?: StackCapability,
		readonly missing: readonly string[] = [],
		readonly remedy: string = message,
	) {
		super(`${code}: ${message}`);
		this.name = "RolebookConfigurationError";
		this.missing = Object.freeze([...missing]);
	}
}

export interface AdapterCapabilityAttestation {
	readonly checkedQueryExecutor: boolean;
	readonly pageIdentitySource: object | undefined;
	readonly readEligibleSubjectsCallable: boolean;
	readonly invitationRecipientFence: boolean;
	/** Application-owned accounts admit invitations only to eligible individual users. */
	readonly requiresEligibleUserInvitation?: boolean;
	readonly policyFence: boolean;
	readonly listingKeyColumns: boolean;
	/** Earlier Sharing versions inspect this field for the original text profile. */
	readonly textKeyColumns?: boolean;
	readonly matchesPolicyStoreExecutor: (store: PolicyStore) => boolean;
}

const attestations = new WeakMap<object, AdapterCapabilityAttestation>();

export function registerAdapterCapabilities(
	adapter: object,
	evidence:
		| AdapterCapabilityAttestation
		| (Omit<AdapterCapabilityAttestation, "listingKeyColumns"> & {
				readonly textKeyColumns: boolean;
		  }),
): void {
	if (attestations.has(adapter)) throw new TypeError("Adapter capabilities already registered");
	// Older adapters only attested their original text profile.
	const listingKeyColumns =
		"listingKeyColumns" in evidence ? evidence.listingKeyColumns : evidence.textKeyColumns;
	attestations.set(adapter, Object.freeze({ ...evidence, listingKeyColumns }));
}

export function readAdapterCapabilities(adapter: object) {
	return attestations.get(adapter);
}

export function preflightCapabilities(
	options: {
		readonly requireCapabilities: CreateSharingOptions["requireCapabilities"];
		readonly listingCursorKey: CreateSharingOptions["listingCursorKey"];
		readonly identity: CreateSharingOptions["identity"];
		readonly invitationTokens: CreateSharingOptions["invitationTokens"];
	},
	resources: SharingResourceConfigurations,
	versioned?: { store: PolicyStore },
): void {
	for (const capability of options.requireCapabilities ?? []) {
		const missing = [];
		if (capability === "listing" && !options.listingCursorKey) missing.push("listingCursorKey");
		if (capability === "versioned" && !versioned) missing.push("createVersionedSharing");
		if (
			capability === "emailInvitations" &&
			(typeof options.invitationTokens?.issue !== "function" ||
				typeof options.invitationTokens?.digest !== "function")
		)
			missing.push("invitationTokens");
		for (const [type, config] of Object.entries(resources)) {
			const evidence = readAdapterCapabilities(config.adapter);
			const need = (condition: boolean, name: string) => {
				if (!condition) missing.push(`${type}.${name}`);
			};
			if (!evidence) missing.push(`${type}.adapterAttestation`);
			else if (capability === "listing") {
				need(evidence.checkedQueryExecutor, "checkedQueryExecutor");
				need(
					evidence.pageIdentitySource !== undefined &&
						evidence.pageIdentitySource === options.identity,
					"pageIdentity",
				);
				need(evidence.readEligibleSubjectsCallable, "readEligibleSubjects");
				need(evidence.listingKeyColumns, "listingKeyColumns");
			} else if (capability === "emailInvitations")
				need(evidence.invitationRecipientFence, "lockInvitationRecipient");
			else if (capability !== "versioned") missing.push("unknown capability");
			if (evidence && versioned && (capability === "listing" || capability === "versioned")) {
				need(evidence.policyFence, "fencePolicy");
				need(evidence.matchesPolicyStoreExecutor(versioned.store), "policyStore.executor");
			}
		}
		if (missing.length)
			throw new RolebookConfigurationError(
				"CAPABILITY_UNAVAILABLE",
				`${capability} requires ${missing.join(", ")}`,
				capability,
				missing,
				"Configure the listed bindings on every resource before constructing Sharing.",
			);
	}
}
