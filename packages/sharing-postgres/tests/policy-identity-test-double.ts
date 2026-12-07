import type { HierarchyEnrollmentPolicy } from "@rolebook/sharing/internal/transaction-runtime";
import type { HierarchyControlTableNames } from "../src/hierarchy-profile.js";
import type { ParameterizedSqlExecutor } from "../src/sql.js";
import { bindCodecHeader, requireTenantKey, resolveStoreCodec } from "../src/tenant-key-codec.js";

/**
 * TEST DOUBLE ONLY. Engine-level barrier/lifecycle suites that exercise B/A/H mechanics (not the
 * policy identity) call `enrollHierarchyTenant` directly with this fixed qualified identity. Every
 * owning store path (`createPostgresHierarchyStore`) always uses the real qualified provider; that
 * provider, the catalog and the issuer binding are covered by `policy-catalog.integration.test.ts`.
 * No production code can construct or receive this value.
 *
 * Codec v3: with `codec` (the enrolling transaction and its control tables) the double runs the
 * REAL header CAS at its rank (store codec from header/registry, canonical key required), so the
 * deferred admission guard holds at commit exactly as for the owning store. Without it the
 * enrollment cannot commit (the guard refuses an admission with an unbound header).
 */
export function testDoubleEnrollmentPolicy(
	controlProfileId: string,
	activeGeneration = "0",
	tenantRolesRevision = "0",
	codec?: { readonly tx: ParameterizedSqlExecutor; readonly tables: HierarchyControlTableNames },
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
		...(codec === undefined
			? {}
			: {
					async bindTenantCodec(tenantId: string) {
						const resolved = await resolveStoreCodec(codec.tx, codec.tables);
						await bindCodecHeader(
							codec.tx,
							codec.tables,
							resolved,
							requireTenantKey(tenantId, resolved),
						);
					},
				}),
	});
}
