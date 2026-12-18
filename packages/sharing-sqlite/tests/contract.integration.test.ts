import { describe, expect, test } from "bun:test";
import { OwnerInventoryUnavailableError } from "@rolebook/sharing";
import {
	sharingAdapterContract,
	sharingOwnerInventoryContract,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
	sharingPreviewContract,
} from "@rolebook/sharing-testkit";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import { memoryExecutor, sqlExec, sqlRun } from "./support.js";

// An in-memory bun:sqlite database cannot hold a strict listing snapshot on a connection apart
// from its writers. Its listings run through the TEST-ONLY unfenced stub, so the adapter's own
// reads and the canonical scan stay exercised here; the same contract runs strictly on the worker
// executor (bun-query-compat.integration.test.ts), which is the strict-page evidence.
describe("SQLite reusable sharing adapter contract", () => {
	for (const encoding of ["UTF-16le", "UTF-16be"]) {
		test(`owner inventory refuses ${encoding} even for an empty tenant`, async () => {
			const db = memoryExecutor();
			try {
				await sqlRun(db, `PRAGMA encoding = '${encoding}'`);
				const fixture = await sqliteAdapterContractFactory(async () => db).create();
				await expect(
					fixture.adapter.readOwnerInventory?.({
						tenantId: sharingAdapterContractTenants.primary,
						type: "project",
						owner: sharingAdapterContractSubjects.owner,
						limit: 1,
					}),
				).rejects.toMatchObject({ code: "OWNER_INVENTORY_UNAVAILABLE", reason: "invalid_page" });
			} finally {
				await db.close();
			}
		});
	}
	test("with a Sharing peer that has owner inventory, the adapter offers it and throws Sharing's own error", async () => {
		const db = memoryExecutor();
		try {
			await sqlRun(db, "PRAGMA encoding = 'UTF-16le'");
			const fixture = await sqliteAdapterContractFactory(async () => db).create();
			const read = fixture.adapter.readOwnerInventory;
			expect(typeof read).toBe("function");
			const failure = await read
				?.call(fixture.adapter, {
					tenantId: sharingAdapterContractTenants.primary,
					type: "project",
					owner: sharingAdapterContractSubjects.owner,
					limit: 1,
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(failure).toBeInstanceOf(OwnerInventoryUnavailableError);
		} finally {
			await db.close();
		}
	});
	test("owner inventory refuses a missing application row even in the lookahead", async () => {
		const db = memoryExecutor();
		try {
			const fixture = await sqliteAdapterContractFactory(async () => db).create();
			await fixture.seed("a");
			await fixture.seed("b");
			await sqlRun(
				db,
				"UPDATE project_rolebook_owner SET incarnation_id='prefix' || char(0) || 'suffix' WHERE resource_id='b'",
			);
			await expect(
				fixture.adapter.readOwnerInventory?.({
					tenantId: sharingAdapterContractTenants.primary,
					type: "project",
					owner: sharingAdapterContractSubjects.owner,
					limit: 1,
				}),
			).rejects.toMatchObject({ reason: "invalid_page" });
			await sqlRun(
				db,
				"UPDATE project_rolebook_owner SET incarnation_id='ok' WHERE resource_id='b'",
			);
			await sqlExec(db, "PRAGMA foreign_keys=OFF");
			// Simulate an orphan without invoking the application's delete-cleanup trigger.
			await sqlRun(
				db,
				"UPDATE project_rolebook_owner SET resource_id='orphan' WHERE resource_id='b'",
			);
			await expect(
				fixture.adapter.readOwnerInventory?.({
					tenantId: sharingAdapterContractTenants.primary,
					type: "project",
					owner: sharingAdapterContractSubjects.owner,
					limit: 1,
				}),
			).rejects.toMatchObject({ reason: "invalid_page" });
		} finally {
			await db.close();
		}
	});
	test("a resource missing at the preview facts read is distinguishable from unavailable evidence", async () => {
		const db = memoryExecutor();
		try {
			const fixture = await sqliteAdapterContractFactory(async () => db).create();
			const facts = await fixture.adapter.readCommandPreviewFacts?.({
				tenantId: sharingAdapterContractTenants.primary,
				resourceId: "gone",
				resourceVersion: "1",
				sharingRevision: "0",
				mutationKind: "grantRole",
			});
			expect(facts).toBeNull();
		} finally {
			await db.close();
		}
	});
	for (const contract of sharingOwnerInventoryContract(
		sqliteAdapterContractFactory(async () => memoryExecutor()),
	)) {
		test(contract.name, contract.run, 30_000);
	}
	for (const contract of sharingAdapterContract(
		sqliteAdapterContractFactory(async () => memoryExecutor(), {
			unfencedListing: true,
		}),
	)) {
		test(contract.name, contract.run, 30_000);
	}
	for (const contract of sharingPreviewContract(
		sqliteAdapterContractFactory(async () => memoryExecutor(), {
			unfencedListing: true,
		}),
	)) {
		test(contract.name, contract.run, 30_000);
	}
});

describe("SQLite in-memory strict listing profile", () => {
	test("listAccess and listAccessible are capability_missing; authorize() is unaffected", async () => {
		const fixture = await sqliteAdapterContractFactory(async () => memoryExecutor()).create();
		await fixture.seed("project_1");
		const tenant = fixture.sharing.forTenant({
			tenantId: sharingAdapterContractTenants.primary,
			actor: sharingAdapterContractSubjects.owner,
		});
		for (const call of [
			() => tenant.listAccess({ type: "project", limit: 10 }),
			() => tenant.listAccessible({ type: "project", action: "read", limit: 10 }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "ACCESS_LISTING_UNAVAILABLE",
				reason: "capability_missing",
			});
		expect(
			(await tenant.authorize({ resource: { type: "project", id: "project_1" }, action: "read" }))
				.allowed,
		).toBe(true);
	});
});
