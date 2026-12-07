/**
 * ROLEBOOK-71: `decide()` throws only when approach A hands Core an input Core refuses, which is a
 * resolver defect, never an outcome. This test asks the public prototype operations (check through
 * resolve and decide, listing, move preflight) every request it can form over every corpus world,
 * including permissions that name another type than the resource and actions the policy does not
 * declare, and requires that none of them throws: each must answer with a decision or a typed
 * refusal.
 */
import { describe, expect, test } from "bun:test";
import type { RolebookPolicy } from "@rolebook/core";
import { type CorpusCase, readCorpus } from "../prototypes/relationship/corpus.js";
import { runApproachA } from "../prototypes/relationship/harness.js";
import type { Ref, RelationModel, World } from "../prototypes/relationship/model.js";
import { coreAncestrySupported } from "../prototypes/relationship/resolver.js";

const corpus = readCorpus();
const PREFLIGHT_WORLD_LIMIT = 12;
// Large cap worlds repeat one shape many times; their first resources of each type stand for them.
const LARGE_WORLD = 40;
// A safety margin for slow machines and coverage runs, not a performance expectation.
const GENEROUS_TIMEOUT_MS = 120_000;
const PER_TYPE_SAMPLE = 10;

function sampled(world: World): World["resources"] {
	if (world.resources.length <= LARGE_WORLD) return world.resources;
	const byType = new Map<string, World["resources"][number][]>();
	for (const resource of [...world.resources].sort((left, right) => (left.id < right.id ? -1 : 1)))
		byType.set(resource.type, [...(byType.get(resource.type) ?? []), resource]);
	return [...byType.values()].flatMap((entries) => entries.slice(0, PER_TYPE_SAMPLE));
}

/** Every permission the policy declares, plus a read and an undeclared action of every type seen. */
function permissionsOf(policy: RolebookPolicy, world: World): string[] {
	const declared = Object.entries(policy.resources).flatMap(([type, definition]) =>
		(definition as { readonly actions: readonly string[] }).actions.map(
			(action) => `${type}:${action}`,
		),
	);
	const seen = [...new Set(world.resources.map((resource) => resource.type))].flatMap((type) => [
		`${type}:read`,
		`${type}:undeclared`,
	]);
	return [...new Set([...declared, ...seen])];
}

function worldsOf(entry: CorpusCase): { world: World; policy: RolebookPolicy }[] {
	const out = [{ world: entry.world, policy: entry.policy }];
	if (entry.next !== undefined)
		out.push({ world: entry.next.world, policy: entry.next.policy ?? entry.policy });
	return out;
}

describe("no request a public operation accepts makes decide() throw", () => {
	for (const entry of corpus.cases) {
		test(
			entry.id,
			() => {
				const relations: RelationModel = entry.relations ?? {};
				for (const { world, policy } of worldsOf(entry)) {
					const permissions = permissionsOf(policy, world);
					const subjects: Ref[] = world.subjects.map((subject) => ({
						type: subject.type,
						id: subject.id,
					}));
					const tenant = "t1";
					const large = world.resources.length > LARGE_WORLD;
					for (const [position, subject] of subjects.entries()) {
						for (const resource of sampled(world))
							for (const permission of permissions)
								expect(() =>
									runApproachA(
										world,
										policy,
										{
											kind: "check",
											tenant,
											subject,
											permission,
											resource: { type: resource.type, id: resource.id },
										},
										relations,
									),
								).not.toThrow();
						// A listing of a large world resolves every resource already; one subject suffices there.
						if (large && position > 0) continue;
						for (const resourceType of new Set(world.resources.map((resource) => resource.type)))
							for (const permission of permissions)
								expect(() =>
									runApproachA(
										world,
										policy,
										{ kind: "list", tenant, subject, permission, resourceType },
										relations,
									),
								).not.toThrow();
					}
					if (world.resources.length > PREFLIGHT_WORLD_LIMIT || subjects.length === 0) continue;
					for (const moved of world.resources)
						for (const newParent of world.resources)
							for (const permission of permissions)
								expect(() =>
									runApproachA(
										world,
										policy,
										{
											kind: "move-preflight",
											tenant,
											resource: { type: moved.type, id: moved.id },
											newParent: { type: newParent.type, id: newParent.id },
											permission,
											subjects,
										},
										relations,
									),
								).not.toThrow();
				}
			},
			GENEROUS_TIMEOUT_MS,
		);
	}

	test("a permission Core would refuse for the target is unsupported_permission, not a throw", () => {
		const entry = corpus.cases.find(
			(candidate) => candidate.id === "q14-direct-membership-baseline",
		) as CorpusCase;
		const base = { kind: "check", tenant: "t1", subject: { type: "user", id: "alice" } } as const;
		const d1 = { type: "document", id: "d1" };
		const refused = { outcome: "unsupported", reason: "unsupported_permission" };
		for (const permission of ["folder:read", "document:undeclared", "document"])
			expect(
				runApproachA(entry.world, entry.policy, { ...base, permission, resource: d1 }).outcome,
			).toEqual(refused as never);
		expect(
			runApproachA(entry.world, entry.policy, {
				kind: "list",
				tenant: "t1",
				subject: base.subject,
				permission: "folder:read",
				resourceType: "document",
			}).outcome,
		).toEqual(refused as never);
		// An undeclared target type is the ancestry finding, which ranks first among unsupported shapes.
		const undeclared = corpus.cases.find(
			(candidate) => candidate.id === "q3-undeclared-target-type",
		) as CorpusCase;
		expect(runApproachA(undeclared.world, undeclared.policy, undeclared.request).outcome).toEqual({
			outcome: "unsupported",
			reason: "unsupported_core_ancestry",
		});
	});

	test("a chain entry of a type the policy does not declare is never Core's typed ancestry", () => {
		const policy = (
			corpus.cases.find((entry) => entry.id === "q3-undeclared-target-type") as CorpusCase
		).policy;
		expect(coreAncestrySupported(policy, [{ type: "vault" }])).toBe(false);
		expect(coreAncestrySupported(policy, [{ type: "document" }, { type: "vault" }])).toBe(false);
		expect(coreAncestrySupported(policy, [{ type: "organization" }])).toBe(true);
	});
});
