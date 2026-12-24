import { expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { refusesInvalidMutationDates } from "../../sharing-testkit/runner/mutation-dates.js";
import { createMemorySharingAdapter } from "../src/index.js";

const owner = { type: "user", id: "owner" };
const key = { tenantId: "tenant", resourceId: "p1" };

function seeded() {
	const adapter = createMemorySharingAdapter();
	adapter.seed({ ...key, resource: trustedResource({ type: "project", id: "p1" }), owner });
	return adapter;
}

test("the memory store refuses a mutation date that is not a valid Date", async () => {
	const adapter = seeded();
	const access = await adapter.readAccess({ ...key, requiredEligibleSubjects: [owner] });
	await refusesInvalidMutationDates({
		adapter,
		...key,
		resourceVersion: access?.resourceVersion ?? "",
		owner,
	});
});

test("the memory store refuses a deletion date that is not a valid Date", async () => {
	const adapter = seeded();
	const remove = (occurredAt: unknown) =>
		adapter.resourceDeleted({
			...key,
			actor: owner,
			idempotencyKey: "delete",
			occurredAt: occurredAt as Date,
		});
	for (const value of ["2026-01-01T00:00:00Z", 0, null, undefined, new Date(Number.NaN)])
		await expect(remove(value)).rejects.toThrow(new RangeError("Expected a valid Date"));
	expect(await remove(new Date())).toBe("applied");
});
