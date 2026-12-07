/**
 * Direct coverage for eligibility classification and physical governance table order.
 * Fence answers are only the boolean the adapter returns. Table slots follow identifier
 * code-unit order, not the caller's registration order.
 */
import { expect, test } from "bun:test";
import { planGovernanceTableAcquisition } from "../src/governance-lock-order.js";
import { classifyGovernanceEligibility } from "../src/governance.js";

test("classifyGovernanceEligibility keeps only an explicit boolean", () => {
	expect(classifyGovernanceEligibility(true)).toBe("eligible");
	expect(classifyGovernanceEligibility(false)).toBe("ineligible");
	expect(classifyGovernanceEligibility(undefined)).toBe("unavailable");
	expect(classifyGovernanceEligibility(null)).toBe("unavailable");
	expect(classifyGovernanceEligibility("true")).toBe("unavailable");
	expect(classifyGovernanceEligibility(1)).toBe("unavailable");
	expect(classifyGovernanceEligibility({})).toBe("unavailable");
});

test("planGovernanceTableAcquisition sorts physical slots and keeps relation metadata", () => {
	const zeta = {
		id: "zeta",
		ownerTable: "z_owner",
		memberTable: "a_member",
		note: "last-owner",
	};
	const mid = {
		id: "mid",
		ownerTable: "m_owner",
		memberTable: "m_member",
		note: "middle",
	};
	const alpha = {
		id: "alpha",
		ownerTable: "a_owner",
		memberTable: "z_member",
		note: "first-owner",
	};
	const planned = planGovernanceTableAcquisition([zeta, mid, alpha]);
	expect(planned.owners.map((relation) => relation.ownerTable)).toEqual([
		"a_owner",
		"m_owner",
		"z_owner",
	]);
	expect(planned.members.map((relation) => relation.memberTable)).toEqual([
		"a_member",
		"m_member",
		"z_member",
	]);
	expect(planned.owners).toEqual([alpha, mid, zeta]);
	expect(planned.members).toEqual([zeta, mid, alpha]);
	expect(planned.owners[0]).toBe(alpha);
	expect(planned.members[0]).toBe(zeta);
	expect(planned.owners.map((relation) => relation.note)).toEqual([
		"first-owner",
		"middle",
		"last-owner",
	]);
	expect(planned.members.map((relation) => relation.id)).toEqual(["zeta", "mid", "alpha"]);
});
