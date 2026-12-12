import { expect } from "bun:test";
import { createOwnerInventory, generateListingCursorKey } from "@rolebook/sharing";
import type { AnyBetterAuthSharingKit } from "../src/index.js";

/** Exercise the operator recipe against the kit's own adapters before either user leaves. */
export async function expectOwnedBeforeRemoval(
	kit: AnyBetterAuthSharingKit,
	organizationId: string,
	userId: string,
	otherOrganization: string,
) {
	const resources = Object.fromEntries(
		Object.entries(kit.adapters).map(([type, adapter]) => [type, { adapter }]),
	);
	const inventory = createOwnerInventory({
		resources,
		listingCursorKey: generateListingCursorKey(),
	});
	const input = {
		tenantId: organizationId,
		type: "project",
		owner: { type: "user", id: userId },
		limit: 1,
	};
	const first = await inventory.list(input);
	expect(first.items.map((item) => item.resource.id)).toEqual(["p1"]);
	if (!first.nextCursor) throw new Error("Missing inventory continuation");
	const second = await inventory.list({ ...input, cursor: first.nextCursor });
	expect(second.items.map((item) => item.resource.id)).toEqual(["p2"]);
	expect(second.exhausted).toBe(true);
	expect((await inventory.list({ ...input, tenantId: otherOrganization })).items).toEqual([]);
	expect(await inventory.list({ ...input, limit: 2 })).toEqual({
		items: [...first.items, ...second.items],
		exhausted: true,
	});
}
