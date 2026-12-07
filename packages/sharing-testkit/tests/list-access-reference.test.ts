import { describe, expect, test } from "bun:test";
import { trustedResource } from "@rolebook/core";
import { createMemorySharingAdapter } from "@rolebook/sharing";
import { sharingListAccessContract, sharingListAccessScopeContract } from "../src/index.js";
import { referenceFactory } from "./reference-fixture.js";

describe("reference memory adapter satisfies the listAccess scope contract", () => {
	for (const contract of sharingListAccessScopeContract({
		create({ clock }) {
			const adapter = createMemorySharingAdapter({ clock });
			return {
				adapter,
				seed({ tenantId, id, owner, memberships = [] }) {
					adapter.seed({
						tenantId,
						resourceId: id,
						resource: trustedResource(
							{ type: "project", id },
							[{ type: "workspace", id: tenantId }],
							{ archived: false },
						),
						owner,
						memberships,
					});
				},
				archive({ tenantId, id }) {
					adapter.advanceResourceVersion({
						tenantId,
						resourceId: id,
						resource: trustedResource(
							{ type: "project", id },
							[{ type: "workspace", id: tenantId }],
							{ archived: true },
						),
					});
				},
			};
		},
	})) {
		test(contract.name, contract.run);
	}
});

/** Runs the listAccess contract against the reference memory adapter from the built package. */
describe("reference memory adapter satisfies the listAccess contract", () => {
	// The expiry case waits out real time so database-clock backends pass its expiry too.
	for (const contract of sharingListAccessContract(referenceFactory())) {
		test(contract.name, contract.run, 30_000);
	}
});

test("exports an immutable, named listAccess contract", () => {
	const contracts = sharingListAccessContract({
		async create() {
			throw new Error("This public-surface test does not run a storage adapter.");
		},
	});
	expect(Object.isFrozen(contracts)).toBe(true);
	expect(contracts.length).toBe(2);
	expect(contracts.every((contract) => contract.name.startsWith("listAccess "))).toBe(true);
});
