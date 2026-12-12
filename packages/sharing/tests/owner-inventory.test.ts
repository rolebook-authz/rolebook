import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { createCursorSealers } from "../src/cursors.js";
import {
	createMemorySharingAdapter,
	createOwnerInventory,
	generateListingCursorKey,
	type OwnerInventoryRow,
	type SharingAdapter,
} from "../src/index.js";
import { storedOwnerRows } from "../src/owner-inventory.js";

const owner = { type: "user", id: "u" };
const query = { tenantId: "workspace", type: "project", owner, limit: 1 } as const;
const row: OwnerInventoryRow = {
	tenantId: query.tenantId,
	owner,
	resource: { type: "project", id: "a" },
	incarnationId: "i",
	sharingRevision: "1",
};
const second = { ...row, resource: { ...row.resource, id: "b" } };

function reader(adapter: SharingAdapter, listingCursorKey = generateListingCursorKey()) {
	return createOwnerInventory({
		resources: { project: { adapter }, folder: { adapter } },
		listingCursorKey,
	});
}

test("owner inventory binds each cursor to the operation, tenant, type and exact owner before storage", async () => {
	const key = generateListingCursorKey();
	const adapter = createMemorySharingAdapter();
	for (const id of ["𐀀", "\uE000"])
		adapter.seed({
			tenantId: query.tenantId,
			owner,
			resourceId: id,
			resource: trustedResource({ type: "project", id }, []),
		});
	const first = await reader(adapter, key).list(query);
	expect(first.items[0]?.resource.id).toBe("\uE000");
	const cursor = first.nextCursor;
	if (!cursor) throw new Error("Missing cursor");
	const next = await reader(adapter, key).list({ ...query, cursor });
	expect(next.items[0]?.resource.id).toBe("𐀀");
	const other = createCursorSealers(key).access.seal("a", {
		tenantId: query.tenantId,
		type: query.type,
		subject: owner,
	});
	let calls = 0;
	const inventory = reader(
		{
			...adapter,
			async readOwnerInventory() {
				calls++;
				throw new Error("unexpected storage read");
			},
		},
		key,
	);
	for (const change of [
		{ tenantId: "elsewhere" },
		{ type: "folder" } as const,
		{ owner: { ...owner, id: "v" } },
		{ owner: { ...owner, type: "service" } },
		{ cursor: other },
		{ cursor: "tampered" },
	])
		await expect(inventory.list({ ...query, cursor, ...change })).rejects.toMatchObject({
			code: "INVALID_CURSOR",
		});
	expect(calls).toBe(0);
});

test("owner inventory refuses invalid inputs, unavailable routes and adapters without a capability", async () => {
	const adapter = createMemorySharingAdapter();
	const { readOwnerInventory: omitted, ...legacy } = adapter;
	expect(omitted).toBeFunction();
	await expect(reader(legacy).list(query)).rejects.toMatchObject({ reason: "capability_missing" });
	const inherited = createOwnerInventory({
		resources: { project: { adapter, inheritance: "ancestors" } },
	});
	await expect(inherited.list(query)).rejects.toMatchObject({ reason: "unsupported_hierarchy" });
	const inventory = reader(adapter);
	for (const limit of [0, 1.1, 101])
		await expect(inventory.list({ ...query, limit })).rejects.toMatchObject({
			code: "INVALID_LIMIT",
		});
	await expect(inventory.list({ ...query, type: "unknown" as "project" })).rejects.toMatchObject({
		code: "UNKNOWN_RESOURCE_TYPE",
	});
	for (const id of ["", "\0", "\ud800"])
		await expect(inventory.list({ ...query, owner: { type: "user", id } })).rejects.toThrow(
			TypeError,
		);
});

test("owner inventory rejects incomplete, foreign and out-of-order evidence including the lookahead", async () => {
	const adapter = createMemorySharingAdapter();
	for (const rows of [
		[row, row],
		[second, row],
		[row, second, second],
		[{ ...row, tenantId: "elsewhere" }],
		[{ ...row, owner: { ...owner, type: "service" } }],
		[{ ...row, resource: { type: "folder", id: "a" } }],
		[{ ...row, sharingRevision: "1.2" }],
		[row, { ...second, incarnationId: "" }],
	]) {
		await expect(
			reader({
				...adapter,
				async readOwnerInventory() {
					return { rows, exhausted: rows.length === 1 };
				},
			}).list(query),
		).rejects.toMatchObject({ reason: "invalid_page" });
	}
	for (const result of [
		{ rows: [], exhausted: false },
		{ rows: [row, second], exhausted: true },
	])
		await expect(
			reader({
				...adapter,
				async readOwnerInventory() {
					return result;
				},
			}).list(query),
		).rejects.toMatchObject({ reason: "invalid_page" });
	const stuck = reader({
		...adapter,
		async readOwnerInventory() {
			return { rows: [row, second], exhausted: false };
		},
	});
	const first = await stuck.list(query);
	if (!first.nextCursor) throw new Error("Missing cursor");
	await expect(stuck.list({ ...query, cursor: first.nextCursor })).rejects.toMatchObject({
		reason: "invalid_page",
	});
});

test("owner inventory SQL decoder refuses dropped rows and unavailable revisions", () => {
	const stored = {
		tenant_id: query.tenantId,
		resource_id: "a",
		subject_type: owner.type,
		subject_id: owner.id,
		incarnation_id: "i",
		sharing_revision: "1",
	};
	expect(storedOwnerRows("project", { rows: [stored], rowCount: 1 })).toEqual([row]);
	expect(() => storedOwnerRows("project", { rows: [], rowCount: 1 })).toThrow();
	for (const key of Object.keys(stored))
		expect(() =>
			storedOwnerRows("project", { rows: [{ ...stored, [key]: null }], rowCount: 1 }),
		).toThrow();
});
