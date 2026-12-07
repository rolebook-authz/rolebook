/** ROLEBOOK-95: the one acquisition plan the governed seal's facts, locks and reader share. */
import { expect, test } from "bun:test";
import type { GovernanceFoundationRequest } from "../src/governance-foundation-types.js";
import {
	createGovernanceProjectionBudget,
	GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT,
	GOVERNANCE_PRINCIPAL_ROW_LIMIT,
	GOVERNANCE_PROJECTION_ROW_CAP,
	governanceProjectionPlan,
	governanceProjectionPlanCovers,
	governanceProjectionPlanUnion,
	governanceProjectionScopeIds,
	governanceRequestParties,
} from "../src/governance-projection-plan.js";
import { MAX_BINDING_ASSIGNMENTS } from "../src/hierarchy-inheritance.js";

const p1 = { type: "project", id: "p1" };
const folder = { type: "folder", id: "f1" };
const ada = { type: "user", id: "ada" };
const bob = { type: "user", id: "bob" };
const team = { type: "team", id: "eng" };

test("a plan is the chain and every closure, sorted and distinct", () => {
	const plan = governanceProjectionPlan({
		resource: p1,
		parents: [folder, p1],
		closures: [[bob, team], [ada], [bob]],
	});
	expect(plan).toEqual({ scopes: [folder, p1], subjects: [team, ada, bob] });
	// The same inputs in another order are the same plan: acquisition order is deterministic.
	expect(
		governanceProjectionPlan({ resource: p1, parents: [folder], closures: [[ada], [team, bob]] }),
	).toEqual(plan);
	// Ties on type sort by id, in code-unit order.
	expect(
		governanceProjectionPlan({
			resource: p1,
			parents: [],
			closures: [
				[
					{ type: "user", id: "B" },
					{ type: "user", id: "a" },
				],
			],
		}),
	).toEqual({
		scopes: [p1],
		subjects: [
			{ type: "user", id: "B" },
			{ type: "user", id: "a" },
		],
	});
	expect(Object.isFrozen(plan)).toBe(true);
	// An empty reference is never a narrower read.
	expect(
		governanceProjectionPlan({ resource: { type: "project", id: "" }, parents: [], closures: [] }),
	).toBe("unavailable");
	expect(
		governanceProjectionPlan({ resource: p1, parents: [], closures: [[{ type: "", id: "x" }]] }),
	).toBe("unavailable");
});

test("a held plan covers what a seal needs only when it names every scope and subject", () => {
	const held = governanceProjectionPlan({
		resource: p1,
		parents: [folder],
		closures: [[ada, team]],
	});
	const sameSmaller = governanceProjectionPlan({ resource: p1, parents: [], closures: [[ada]] });
	const newParent = governanceProjectionPlan({
		resource: p1,
		parents: [{ type: "folder", id: "f2" }],
		closures: [[ada]],
	});
	const newParty = governanceProjectionPlan({ resource: p1, parents: [], closures: [[bob]] });
	if (
		held === "unavailable" ||
		sameSmaller === "unavailable" ||
		newParent === "unavailable" ||
		newParty === "unavailable"
	)
		throw new Error("plan");
	expect(governanceProjectionPlanCovers(held, held)).toBe(true);
	expect(governanceProjectionPlanCovers(held, sameSmaller)).toBe(true);
	expect(governanceProjectionPlanCovers(held, newParent)).toBe(false);
	expect(governanceProjectionPlanCovers(held, newParty)).toBe(false);
	// A grown plan is the union, locked first on the next attempt.
	const grown = governanceProjectionPlanUnion(
		held,
		governanceProjectionPlanUnion(newParent, newParty),
	);
	expect(grown).toEqual({
		scopes: [folder, { type: "folder", id: "f2" }, p1],
		subjects: [team, ada, bob],
	});
	for (const needed of [held, newParent, newParty])
		expect(governanceProjectionPlanCovers(grown, needed)).toBe(true);
	expect(governanceProjectionScopeIds(grown, "folder")).toEqual(["f1", "f2"]);
	expect(governanceProjectionScopeIds(grown, "project")).toEqual(["p1"]);
	expect(governanceProjectionScopeIds(grown, "document")).toEqual([]);
});

test("a stored request names every party its seal relies on", () => {
	const decisions = [{ approver: ada }, { approver: bob }];
	const grant = {
		requester: bob,
		payload: { command: "grantRole", target: team },
		ownerConsent: null,
		decisions,
	} as unknown as GovernanceFoundationRequest;
	expect(governanceRequestParties(grant)).toEqual([bob, team, ada, bob]);
	const prior = { type: "user", id: "owner" };
	const transfer = {
		requester: bob,
		payload: {
			command: "transferOwnership",
			target: ada,
			prior: { kind: "ownership", owner: prior },
		},
		ownerConsent: { owner: prior },
		decisions: [],
	} as unknown as GovernanceFoundationRequest;
	expect(governanceRequestParties(transfer)).toEqual([bob, ada, prior, prior]);
});

test("the chain-row budget answers past the cap; off-chain rows stop just past the bound", () => {
	expect(GOVERNANCE_PROJECTION_ROW_CAP).toBeGreaterThanOrEqual(16 * MAX_BINDING_ASSIGNMENTS);
	expect(GOVERNANCE_GROUP_IDENTITY_PROBE_LIMIT).toBe(MAX_BINDING_ASSIGNMENTS + 1);
	// One row past the binding bound proves a principal over it; more never changes an answer.
	expect(GOVERNANCE_PRINCIPAL_ROW_LIMIT).toBe(MAX_BINDING_ASSIGNMENTS + 1);
	const budget = createGovernanceProjectionBudget(5);
	expect(budget.limit()).toBe(6);
	expect(budget.take(3)).toBe(true);
	expect(budget.limit()).toBe(3);
	expect(budget.take(2)).toBe(true);
	expect(budget.limit()).toBe(1);
	expect(budget.take(1)).toBe(false);
	expect(budget.limit()).toBe(1);
	const standard = createGovernanceProjectionBudget();
	expect(standard.limit()).toBe(GOVERNANCE_PROJECTION_ROW_CAP + 1);
	expect(standard.take(GOVERNANCE_PROJECTION_ROW_CAP)).toBe(true);
	expect(standard.take(1)).toBe(false);
});
