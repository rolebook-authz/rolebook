import { expect, test } from "bun:test";
import {
	MAX_GOVERNED_ENROLLED_PRINCIPALS,
	MAX_GOVERNED_ENROLLED_SEEDS,
	governedEnrolledEffectSeeds,
} from "../src/governance-effect.js";
import { GOVERNANCE_FOUNDATION_LIMITS } from "../src/governance-foundation-types.js";
import { HierarchyUnavailableError } from "../src/hierarchy-structure.js";
import type { ApplyMutationRequest } from "../src/types.js";

function person(id: string) {
	return { type: "user", id };
}

function counted(count: number) {
	return Array.from({ length: count }, (_, index) => person(`approver-${index + 1}`));
}

function effect(
	approvers: readonly { type: string; id: string }[],
	kind: "grantRole" | "transferOwnership" = "grantRole",
): Pick<ApplyMutationRequest, "actor" | "mutation" | "requiredEligibleSubjects"> {
	const actor = person("applier");
	const target = person("target");
	return {
		actor,
		mutation:
			kind === "grantRole" ? { kind, subject: target, role: "member" } : { kind, to: target },
		requiredEligibleSubjects: [actor, target, ...approvers],
	};
}

test("threshold 3 fences three counted approvers plus the applier and target", () => {
	const seeds = governedEnrolledEffectSeeds(effect(counted(3)), undefined);
	expect(seeds.map((seed) => seed.subject.id)).toEqual([
		"applier",
		"target",
		"approver-1",
		"approver-2",
		"approver-3",
	]);
	expect(seeds.some((seed) => seed.subject.id === "revoked-requester")).toBe(false);
});

test("more than the threshold of 16 counted approvers stays inside the decision budget", () => {
	expect(governedEnrolledEffectSeeds(effect(counted(17)), undefined)).toHaveLength(19);
});

test("maxDecisions counted approvers plus a distinct transfer owner fit, and one more is corrupt", () => {
	const owner = person("owner");
	const maximum = governedEnrolledEffectSeeds(
		effect(counted(GOVERNANCE_FOUNDATION_LIMITS.maxDecisions), "transferOwnership"),
		owner,
	);
	expect(maximum).toHaveLength(MAX_GOVERNED_ENROLLED_SEEDS);
	expect(maximum.some((seed) => seed.subject.id === "owner" && seed.role === "target")).toBe(true);
	expect(MAX_GOVERNED_ENROLLED_SEEDS).toBe(GOVERNANCE_FOUNDATION_LIMITS.maxDecisions + 3);
	expect(MAX_GOVERNED_ENROLLED_PRINCIPALS).toBe(
		MAX_GOVERNED_ENROLLED_SEEDS * GOVERNANCE_FOUNDATION_LIMITS.maxClosure,
	);
	expect(() =>
		governedEnrolledEffectSeeds(
			effect(counted(GOVERNANCE_FOUNDATION_LIMITS.maxDecisions + 1), "transferOwnership"),
			owner,
		),
	).toThrow(HierarchyUnavailableError);
});
