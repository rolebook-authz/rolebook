import { expect, test } from "bun:test";
import {
	isTenantAdminOperation,
	TENANT_ADMIN_OPERATION_KEYS,
	TENANT_ADMIN_OPERATIONS,
	TENANT_ADMIN_REFUSED_PREFIXES,
} from "../src/index.js";

test("the tenant-admin table is closed and never names an operator operation", () => {
	for (const operation of TENANT_ADMIN_OPERATIONS) {
		expect(isTenantAdminOperation(operation)).toBe(true);
		expect(Object.hasOwn(TENANT_ADMIN_OPERATION_KEYS, operation)).toBe(true);
		for (const prefix of TENANT_ADMIN_REFUSED_PREFIXES)
			expect(operation.startsWith(prefix)).toBe(false);
	}
	for (const operation of [
		"policies.publish",
		"customRoles.set",
		"guardrails.activate",
		"guardrails.approvals.request",
		"sharing.execute",
		"toString",
		"",
	])
		expect(isTenantAdminOperation(operation)).toBe(false);
	expect(Object.isFrozen(TENANT_ADMIN_OPERATIONS)).toBe(true);
	expect(Object.isFrozen(TENANT_ADMIN_REFUSED_PREFIXES)).toBe(true);
});
