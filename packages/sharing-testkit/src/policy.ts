import { customRoleSetCases } from "./cases/custom-role-sets.js";
import { customRolesCases } from "./cases/custom-roles.js";
import { policyStoreRoleSetCases } from "./cases/policy-store-role-sets.js";
import { policyStoreCases } from "./cases/policy-store.js";
import { policyVersionsCases } from "./cases/policy-versions.js";
import type {
	PolicyContractCase,
	PolicyStoreContractFactory,
	PolicyVersionsContractFactory,
} from "./policy-fixtures.js";

/** Portable policy-version contract. Each case creates fresh storage. */
export function policyVersionsContract(
	factory: PolicyVersionsContractFactory,
): readonly PolicyContractCase[] {
	return Object.freeze(
		policyVersionsCases.map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}

/** Portable custom-role contract. Each case creates fresh storage. */
export function customRolesContract(
	factory: PolicyVersionsContractFactory,
): readonly PolicyContractCase[] {
	return Object.freeze(
		[...customRolesCases, ...customRoleSetCases].map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}

/** Portable policy-store invariants. Each case creates fresh storage. */
export function policyStoreContract(
	factory: PolicyStoreContractFactory,
): readonly PolicyContractCase[] {
	return Object.freeze(
		[...policyStoreCases, ...policyStoreRoleSetCases].map((contractCase) => ({
			name: contractCase.name,
			run: () => contractCase.run(factory),
		})),
	);
}
