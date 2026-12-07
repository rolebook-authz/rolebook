/**
 * ROLEBOOK-71 acceptance: the capability manifest. A capability is a named piece of production
 * behaviour the relationship contract (`docs/SECURITY_MODEL.md`)
 * requires. This file is the only place that changes when a capability lands. The fixture states
 * desired outcomes and does not change. Test-only: outside every `src/`, not exported, not published.
 *
 * `local` — this runner proves it, on the real Core or the memory adapter.
 * `delegated` — owner tests prove the named cases on the public adapter, resolver, and Core.
 *   This runner does not execute those cases and does not treat a Core check of the fixture's
 *   stated principals as that proof.
 * `pending` — no production package produces the outcome yet.
 */

interface CapabilityBase {
	readonly id: string;
	/** The ticket or contract section that owns delivery. */
	readonly owner: string;
	readonly provides: string;
}

export type Capability =
	| (CapabilityBase & { readonly status: "local" })
	| (CapabilityBase & { readonly status: "pending" })
	| (CapabilityBase & {
			readonly status: "delegated";
			/** Group-only acceptance cases the owner tests prove. */
			readonly cases: readonly string[];
			/** Repo-relative tests. Each one calls the public adapter, resolver, and Core. */
			readonly ownerTests: readonly string[];
	  });

export type CapabilityStatus = Capability["status"];

export const CAPABILITIES: readonly Capability[] = Object.freeze([
	{
		id: "core.recursive-ancestry/1",
		// Live: RA-1 to RA-11, RA-14 to RA-19 and CS-1 to CS-6 are implemented in Core
		// (src/internal/policy.ts, src/internal/runtime.ts, src/diff.ts, src/types.ts) and covered
		// by the versioned Core suite tests/v4-recursive-ancestry-v1.test.ts.
		status: "local",
		owner: "ROLEBOOK-71 N71-R2 (Core)",
		provides:
			"Core accepts `recursive: true` on a resource type and validates same-type ancestor runs.",
	},
	{
		id: "sharing.inheritance/1",
		status: "pending",
		owner: "ROLEBOOK-3",
		provides:
			"Sharing reads a complete parent chain and emits ancestor memberships as `descendants` assignments.",
	},
	{
		id: "sharing.group-lineage/1",
		status: "delegated",
		cases: ["a71-lineage-four-hops-reach-subject", "a71-lineage-five-hops-refused"],
		ownerTests: [
			"packages/teams/tests/lineage-hops.integration.test.ts",
			"packages/teams/tests/lineage-hops.postgres.integration.test.ts",
		],
		owner: "ROLEBOOK-15",
		provides:
			"Bounded parent-group expansion (four hops) into Core's flat, canonically ordered principals.",
	},
	{
		id: "sharing.dependency-validity/1",
		status: "pending",
		owner: "ROLEBOOK-71 Q10, relevant ROLEBOOK-67/68 capabilities",
		provides: "Dependency evidence that carries `validUntil` for time-only changes.",
	},
	{
		id: "sharing.move-preflight/1",
		status: "pending",
		owner: "ROLEBOOK-71 Q13",
		provides: "The advisory finite-universe move preflight report.",
	},
	{
		id: "sharing.hierarchy-writes/1",
		status: "pending",
		owner: "ROLEBOOK-71 Q7, N71-A3 (store tests)",
		provides: "Serialized cycle, depth and height checks for hierarchy and group-graph writes.",
	},
	{
		id: "sharing.inherited-delegation/1",
		status: "pending",
		owner: "ROLEBOOK-71 N71-R3 (first slice proposed, not accepted)",
		provides: "The delegation ceiling for roles handed out at an inheriting scope.",
	},
	{
		id: "sharing.page-consistency/1",
		status: "pending",
		owner: "ROLEBOOK-33",
		provides: "Complete-or-unavailable listing pages over one read point.",
	},
]);

export function capabilityStatus(
	id: string,
	capabilities: readonly Capability[] = CAPABILITIES,
): CapabilityStatus {
	return capabilities.find((capability) => capability.id === id)?.status ?? "pending";
}

/** True only when this runner itself proves the capability. Delegated owner tests are not local. */
export function isLive(id: string, capabilities: readonly Capability[] = CAPABILITIES): boolean {
	return capabilityStatus(id, capabilities) === "local";
}

/**
 * Local when every requirement is local (including none). Delegated when at least one requirement
 * is delegated and none is pending. Pending when any requirement is unimplemented.
 */
export function caseDisposition(
	requires: readonly string[],
	capabilities: readonly Capability[] = CAPABILITIES,
): CapabilityStatus {
	const statuses = requires.map((id) => capabilityStatus(id, capabilities));
	if (statuses.every((status) => status === "local")) return "local";
	if (statuses.every((status) => status === "local" || status === "delegated")) return "delegated";
	return "pending";
}

/** Unimplemented capabilities, in the order the case lists them. Delegated ones are not missing. */
export function unimplementedCapabilities(
	requires: readonly string[],
	capabilities: readonly Capability[] = CAPABILITIES,
): string[] {
	return requires.filter((id) => capabilityStatus(id, capabilities) === "pending");
}
