import { expect, test } from "bun:test";
import {
	customRolesContract,
	policyStoreContract,
	policyVersionsContract,
	type SharingAdapterContractFixture,
	sharingAdapterContract,
	sharingAdapterContractProject,
	sharingAdapterContractSubjects,
	sharingAdapterContractTenants,
} from "../src/index.js";

test("requires every fixture to supply the fact-revalidation hook", () => {
	// Checked by the test type-check: were the hook optional again, `Hook` would admit `undefined`
	// and this literal would no longer type-check. The contract runs its fact assertions through it
	// unconditionally; a fixture without it would let an adapter that discards facts pass.
	type Hook = SharingAdapterContractFixture["useNonBooleanFactRevalidation"];
	const required: undefined extends Hook ? false : true = true;
	expect(required).toBe(true);
});

test("exports an immutable, named sharing-adapter contract surface", () => {
	const contracts = sharingAdapterContract({
		async create() {
			throw new Error("This public-surface test does not run a storage adapter.");
		},
	});

	expect(Object.isFrozen(contracts)).toBe(true);
	expect(contracts.length).toBe(40);
	expect(
		contracts.every((contract) => typeof contract.name === "string" && contract.name.length > 0),
	).toBe(true);
	expect(contracts.every((contract) => typeof contract.run === "function")).toBe(true);
	expect(sharingAdapterContractTenants.primary).toBe("tenant_a");
	expect(sharingAdapterContractProject).toEqual({ type: "project", id: "project_1" });
	expect(sharingAdapterContractSubjects.owner.id).toBe("owner");
	expect(sharingAdapterContractSubjects.projectionUser.id).toBe(
		sharingAdapterContractSubjects.projectionService.id,
	);
});

test("exports immutable, named policy contracts", () => {
	const unused = {
		async create() {
			throw new Error("This public-surface test does not run a storage adapter.");
		},
	};
	const versions = policyVersionsContract(unused);
	const roles = customRolesContract(unused);
	const store = policyStoreContract(unused);
	expect(Object.isFrozen(versions)).toBe(true);
	expect(versions.length).toBe(13);
	expect(Object.isFrozen(roles)).toBe(true);
	expect(roles.length).toBe(23);
	expect(Object.isFrozen(store)).toBe(true);
	expect(store.length).toBe(21);
	expect(
		versions.every((contract) => contract.name.length > 0 && typeof contract.run === "function"),
	).toBe(true);
	expect(
		roles.every((contract) => contract.name.length > 0 && typeof contract.run === "function"),
	).toBe(true);
	expect(
		store.every((contract) => contract.name.length > 0 && typeof contract.run === "function"),
	).toBe(true);
});
