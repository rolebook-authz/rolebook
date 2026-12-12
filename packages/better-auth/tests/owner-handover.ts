import { expect } from "bun:test";
import { createOwnerInventory, generateListingCursorKey } from "@rolebook/sharing";
import type { AnyBetterAuthSharingKit } from "../src/index.js";
import type { Agent } from "./harness.js";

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

/** Fresh single-project world. Deliberately remove the successor without a second handover. */
export async function expectOwnerHandover(
	kit: AnyBetterAuthSharingKit,
	{
		alice,
		aliceUser,
		bobUser,
		acme,
	}: {
		alice: Agent;
		aliceUser: { id: string };
		bobUser: { id: string };
		acme: { id: string };
	},
) {
	const adapter = kit.adapters.project;
	if (!adapter) throw new Error("Missing project adapter");
	const inventory = createOwnerInventory({ resources: { project: { adapter } } });
	const list = (id: string) =>
		inventory.list({
			tenantId: acme.id,
			type: "project",
			owner: { type: "user", id },
			limit: 1,
		});
	const before = (await list(aliceUser.id)).items[0];
	if (!before) throw new Error("Missing initial owner");
	const resource = before.resource;
	expect(resource).toEqual({ type: "project", id: "p1" });
	const to = { type: "user", id: bobUser.id };
	const transfer = async (expectedSharingRevision: string, idempotencyKey: string) =>
		(
			await alice.sharing("sharing.executeIfUnchanged", {
				command: { kind: "transferOwnership", resource, to, idempotencyKey },
				expectedSharingRevision,
			})
		).body;
	expect(
		(
			await alice.sharing("sharing.execute", {
				command: {
					kind: "grantRole",
					resource,
					subject: to,
					role: "viewer",
					idempotencyKey: "change-revision",
				},
			})
		).body,
	).toMatchObject({ ok: true, code: "APPLIED" });
	expect(await transfer(before.sharingRevision, "stale-transfer")).toMatchObject({
		ok: false,
		code: "SHARING_REVISION_CHANGED",
	});
	const fresh = (await list(aliceUser.id)).items[0];
	if (!fresh) throw new Error("Stale transfer changed ownership");
	expect(fresh.incarnationId).toBe(before.incarnationId);
	expect(fresh.sharingRevision).not.toBe(before.sharingRevision);
	expect(await transfer(fresh.sharingRevision, "fresh-transfer")).toMatchObject({
		ok: true,
		code: "APPLIED",
	});
	expect(await list(aliceUser.id)).toEqual({ items: [], exhausted: true });
	const successor = await list(bobUser.id);
	expect(successor).toMatchObject({
		items: [{ resource, incarnationId: before.incarnationId }],
		exhausted: true,
	});
	const removed = await alice.json("/organization/remove-member", {
		body: { memberIdOrEmail: "bob@example.test", organizationId: acme.id },
	});
	expect(removed.status).toBe(200);
	expect(await list(bobUser.id)).toEqual(successor);
}
