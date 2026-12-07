import { describe, test } from "bun:test";
import { customRolesContract, policyStoreContract, policyVersionsContract } from "../src/index.js";
import { policyStoreMemoryFactory, policyVersionsMemoryFactory } from "./policy-memory-factory.js";

/**
 * Runs the policy contracts against the built `@rolebook/sharing` memory adapter, as a consumer
 * would. Sharing's own suite runs the same contracts against its source.
 */
describe("reference memory adapter satisfies the policy contracts", () => {
	const versions = policyVersionsMemoryFactory();
	const store = policyStoreMemoryFactory();
	for (const contract of policyVersionsContract(versions)) {
		test(contract.name, contract.run);
	}
	for (const contract of customRolesContract(versions)) {
		test(contract.name, contract.run);
	}
	for (const contract of policyStoreContract(store)) {
		test(contract.name, contract.run);
	}
});
