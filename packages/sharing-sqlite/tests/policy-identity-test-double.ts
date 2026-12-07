import type { HierarchyEnrollmentPolicy } from "@rolebook/sharing/internal/transaction-runtime";

/**
 * TEST DOUBLE ONLY. Engine-level barrier/lifecycle suites that exercise B/A/H mechanics (not the
 * policy identity) call `enrollHierarchyTenant` directly with this fixed qualified identity. Every
 * owning store path (`createSqliteHierarchyStore`) always uses the real qualified provider; that
 * provider, the catalog and the issuer binding are covered by `policy-catalog.integration.test.ts`.
 * No production code can construct or receive this value.
 */
export function testDoubleEnrollmentPolicy(
	controlProfileId: string,
	activeGeneration = "0",
	tenantRolesRevision = "0",
): HierarchyEnrollmentPolicy {
	return Object.freeze({
		controlProfileId,
		provider: Object.freeze({
			status: "resolved" as const,
			async readTenantIdentity(input: { readonly controlProfileId: string }) {
				return Object.freeze({
					policyStoreId: JSON.stringify(["test_double", "rolebook"]),
					activeGeneration,
					activeDigest: "none",
					catalogGeneration: "1",
					controlProfileId: input.controlProfileId,
					tenantRolesRevision,
				});
			},
		}),
	});
}
