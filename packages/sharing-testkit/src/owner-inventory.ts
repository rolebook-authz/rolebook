import type { SharingAdapterContractCase, SharingAdapterContractFactory } from "./fixtures.js";
import { equal, ids, owner, tenantA, tenantB, truthy, viewer } from "./support.js";

/** Opt in only for adapters implementing the stored-owner read. */
export function sharingOwnerInventoryContract(
	factory: SharingAdapterContractFactory,
): readonly SharingAdapterContractCase[] {
	return Object.freeze([
		{
			name: "owner inventory isolates tenants and subjects after loss of eligibility",
			async run() {
				// Keep the optional capability out of the other suites' runtime imports.
				const { createOwnerInventory } = await import("@rolebook/sharing");
				const fixture = await factory.create();
				truthy(fixture.seedInTenant, "Owner inventory requires seedInTenant");
				const inventory = createOwnerInventory({
					resources: { project: { adapter: fixture.adapter } },
				});
				const input = { tenantId: tenantA, owner, type: "project", limit: 1 } as const;
				await fixture.seed("z", [{ subject: viewer, role: "viewer" }]);
				await fixture.seed("a");
				await fixture.seedInTenant(tenantB, "a");
				await fixture.seedInTenant(tenantB, "b");
				const snapshot = await fixture.adapter.readAccess({
					tenantId: tenantA,
					resourceId: "a",
					requiredEligibleSubjects: [owner],
				});
				truthy(snapshot?.incarnationId, "Missing stored incarnation");
				await fixture.revokeTenantEligibility(owner);
				const first = await inventory.list(input);
				equal(ids(first.items).join(","), "a", "first page");
				equal(first.items[0]?.incarnationId, snapshot.incarnationId, "stored incarnation");
				equal(first.items[0]?.sharingRevision, snapshot.sharingRevision, "stored revision");
				equal(first.exhausted, false, "first page exhaustion");
				truthy(first.nextCursor, "Missing inventory continuation");
				const next = await inventory.list({ ...input, cursor: first.nextCursor });
				equal(ids(next.items).join(","), "z", "continued page");
				equal(next.exhausted, true, "last page exhaustion");
				equal(next.nextCursor, undefined, "last page continuation");
				const other = await inventory.list({ ...input, tenantId: tenantB, limit: 2 });
				equal(ids(other.items).join(","), "a,b", "secondary tenant");
				truthy(
					other.items[0]?.incarnationId !== snapshot.incarnationId,
					"cross-tenant incarnation",
				);
				for (const subject of [viewer, { type: "service", id: owner.id }]) {
					const page = await inventory.list({ ...input, owner: subject });
					equal(page.items.length, 0, "non-owner resources");
					equal(page.exhausted, true, "non-owner exhaustion");
					equal(page.nextCursor, undefined, "non-owner continuation");
				}
				let refused = false;
				try {
					await inventory.list({ ...input, owner: { type: "team", id: owner.id } });
				} catch {
					refused = true;
				}
				truthy(refused, "Team owner must be rejected");
			},
		},
	]);
}
