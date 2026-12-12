/** Internal first-party adapter bridge. No cache reads, refresh, identity I/O or nested transactions. */
import type { CustomRoleView } from "./custom-roles.js";
import type { VersionedListing } from "./listing.js";
import type {
	ActivePolicyPointer,
	ExpectedPolicy,
	PolicyStore,
	StoredPolicyVersion,
	TenantCustomRoles,
} from "./policy-store.js";
import type { SharingRuntimeView } from "./sharing.js";
import type { SharingResourceConfigurations } from "./types.js";

export interface ReadmissionCandidate {
	readonly candidatePolicy: import("@rolebook/core").RolebookPolicy;
	readonly candidateCustomRoles?: TenantCustomRoles;
	readonly candidateConfig?: Readonly<
		Record<string, Omit<SharingResourceConfigurations[string], "adapter">>
	>;
}
export interface TransactionRuntimeBuild {
	readonly runtime: SharingRuntimeView;
	readonly policyVersion: string;
	readonly expectedPolicy: ExpectedPolicy;
	readonly previewCandidate?: (
		input: ReadmissionCandidate,
	) => Pick<TransactionRuntimeBuild, "runtime" | "customRoleViews">;
	readonly readmissionCursors?: import("./cursors.js").CursorSealers["readmission"];
	readonly customRoleViews: readonly CustomRoleView[];
}
export interface VersionedTransactionRuntime {
	readonly policyStore: PolicyStore;
	/** Use the instance's actual strict listing admission and observation floors. */
	listingRuntime(): {
		readonly access: SharingRuntimeView["access"];
		readonly versioned: VersionedListing;
	};
	/**
	 * The sharing definition's resource catalog, fixed at construction: which adapter and actions
	 * each resource type configures. Named queries validate their registry against it before
	 * serving any request.
	 */
	readonly definitionResources: SharingResourceConfigurations;
	buildFromStoredState(input: {
		readonly tenantId: string;
		readonly pointer: ActivePolicyPointer;
		readonly version: StoredPolicyVersion | undefined;
		readonly tenantRoles: TenantCustomRoles;
		readonly evaluatedAt: string;
	}): TransactionRuntimeBuild;
}
const bridges = new WeakMap<object, VersionedTransactionRuntime>();
/** Registration is package-internal; a structurally similar public object is not a binding. */
export function registerVersionedTransactionRuntime(
	instance: object,
	bridge: VersionedTransactionRuntime,
): void {
	if (bridges.has(instance)) throw new TypeError("Transaction runtime already registered");
	bridges.set(instance, bridge);
}
export function getVersionedTransactionRuntime(instance: object): VersionedTransactionRuntime {
	const bridge = bridges.get(instance);
	if (!bridge) throw new TypeError("Expected an original createVersionedSharing instance");
	return bridge;
}
