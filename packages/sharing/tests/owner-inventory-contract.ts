import { expect } from "bun:test";
import { createOwnerInventory } from "@rolebook/sharing";
import {
	type SharingAdapterContractFactory,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../../sharing-testkit/src/fixtures.js";

/** Only adapters implementing the optional stored-owner read run this contract. */
export function ownerInventoryContract(factory: SharingAdapterContractFactory) {
	return async () => {
		const fixture = await factory.create();
		const { owner, viewer } = sharingAdapterContractSubjects;
		const { primary: tenantId, secondary } = sharingAdapterContractTenants;
		const inventory = createOwnerInventory({
			resources: { project: { adapter: fixture.adapter } },
		});
		const input = { tenantId, owner, type: "project", limit: 1 } as const;
		await fixture.seed("z", [{ subject: viewer, role: "viewer" }]);
		await fixture.seed("a");
		if (!fixture.seedInTenant) throw new Error("Missing tenant isolation fixture");
		await fixture.seedInTenant(secondary, "a");
		await fixture.seedInTenant(secondary, "b");
		const snapshot = await fixture.adapter.readAccess({
			tenantId,
			resourceId: "a",
			requiredEligibleSubjects: [owner],
		});
		if (!snapshot?.incarnationId) throw new Error("Missing stored incarnation");
		await fixture.revokeTenantEligibility(owner);
		const first = await inventory.list(input);
		expect(first.items).toEqual([
			{
				resource: { type: "project", id: "a" },
				incarnationId: snapshot.incarnationId,
				sharingRevision: snapshot.sharingRevision,
			},
		]);
		expect(first.exhausted).toBe(false);
		if (!first.nextCursor) throw new Error("Missing inventory continuation");
		const next = await inventory.list({ ...input, cursor: first.nextCursor });
		expect(next.items.map((item) => item.resource.id)).toEqual(["z"]);
		expect(next.exhausted).toBe(true);
		expect(next.nextCursor).toBeUndefined();
		const other = await inventory.list({ ...input, tenantId: secondary, limit: 2 });
		expect(other.items.map((item) => item.resource.id)).toEqual(["a", "b"]);
		expect(other.items[0]?.incarnationId).not.toBe(snapshot.incarnationId);
		for (const subject of [viewer, { type: "service", id: owner.id }]) {
			expect(await inventory.list({ ...input, owner: subject })).toEqual({
				items: [],
				exhausted: true,
			});
		}
		await expect(
			inventory.list({ ...input, owner: { type: "team", id: owner.id } }),
		).rejects.toThrow();
	};
}
