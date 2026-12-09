import { describe, expect, test } from "bun:test";
import {
	sharingAdapterContract,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
	sharingPreviewContract,
} from "@rolebook/sharing-testkit";
import { sqliteAdapterContractFactory } from "./adapter-contract-fixture.js";
import { bunExecutor, memoryDatabase } from "./support.js";

// An in-memory bun:sqlite database cannot hold a strict listing snapshot on a connection apart
// from its writers. Its listings run through the TEST-ONLY unfenced stub, so the adapter's own
// reads and the canonical scan stay exercised here; the same contract runs strictly on the worker
// executor (bun-query-compat.integration.test.ts), which is the strict-page evidence.
describe("SQLite reusable sharing adapter contract", () => {
	test("a resource missing at the preview facts read is distinguishable from unavailable evidence", async () => {
		const db = memoryDatabase();
		try {
			const fixture = await sqliteAdapterContractFactory(async () => bunExecutor(db)).create();
			const facts = await fixture.adapter.readCommandPreviewFacts?.({
				tenantId: sharingAdapterContractTenants.primary,
				resourceId: "gone",
				resourceVersion: "1",
				sharingRevision: "0",
				mutationKind: "grantRole",
			});
			expect(facts).toBeNull();
		} finally {
			db.close();
		}
	});
	for (const contract of sharingAdapterContract(
		sqliteAdapterContractFactory(async () => bunExecutor(memoryDatabase()), {
			unfencedListing: true,
		}),
	)) {
		test(contract.name, contract.run, 30_000);
	}
	for (const contract of sharingPreviewContract(
		sqliteAdapterContractFactory(async () => bunExecutor(memoryDatabase()), {
			unfencedListing: true,
		}),
	)) {
		test(contract.name, contract.run, 30_000);
	}
});

describe("SQLite in-memory strict listing profile", () => {
	test("listAccess and listAccessible are capability_missing; authorize() is unaffected", async () => {
		const fixture = await sqliteAdapterContractFactory(async () =>
			bunExecutor(memoryDatabase()),
		).create();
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
