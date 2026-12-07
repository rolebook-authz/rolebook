/**
 * The memory adapter serves no inherited read, so it runs the refusal half of the inherited-access
 * contract: `defineSharing` refuses `inheritance: "ancestors"` on it (fail closed), and refuses the
 * recursive contract policy without the opt-in, exactly as before.
 */
import { describe, expect, test } from "bun:test";
import { createMemorySharingAdapter } from "@rolebook/sharing";
import { sharingInheritanceContract, sharingInheritanceRefusalContract } from "../src/index.js";

describe("inherited-access refusal contract on the memory adapter", () => {
	for (const contractCase of sharingInheritanceRefusalContract(() => createMemorySharingAdapter()))
		test(contractCase.name, () => contractCase.run());
});

test("exports an immutable, named inherited-access contract surface", () => {
	const cases = sharingInheritanceContract({
		async create() {
			throw new Error("This public-surface test does not run a storage adapter.");
		},
	});
	expect(Object.isFrozen(cases)).toBe(true);
	expect(cases.map((contractCase) => contractCase.name)).toEqual([
		"inherits a role granted on the parent folder",
		"inherits from a deeper ancestor through the whole chain",
		"revoking the parent membership removes the inherited access",
		"an explicit deny on the child wins over an inherited allow",
		"moving a resource to another parent changes its inherited access",
		"an expired parent membership grants nothing",
		"an ancestor in another tenant never grants",
		"a cyclic chain fails closed",
		"a chain deeper than 16 ancestors fails closed",
		"listings include inherited access exactly as single checks decide it",
		"ownership never inherits",
		"a deny on an ancestor reaches every descendant",
		"owner recovery keeps an ancestor's deny (only rows on the resource itself are left out)",
		"a definition that does not match the enabled one is refused on every path, never served",
		"enrollment refuses a tenant with resources the hierarchy does not place",
		"only an authorized actor runs a control action",
		"a deleted resource grants nothing and its siblings keep access",
		"an ancestor whose resource is gone fails closed even when its link survives",
		"a stored subtree height that cannot hold the chain fails closed",
		"describeAccess decides inspection before reading other members' rows",
		"a tenant's custom role on an inheriting type inherits like a configured one",
		"a tenant that is not enrolled is refused by type on every path, with no existence signal",
	]);
});
