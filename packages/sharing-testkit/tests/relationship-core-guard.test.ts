/**
 * ROLEBOOK-71 guard (review P2-B): whenever approach A returns a resolved Core input, the real
 * Core accepts it, so its decision code is ALLOWED, NOT_GRANTED or EXPLICIT_DENY. Any INVALID_*,
 * UNKNOWN_ROLE or RESOURCE_MISMATCH means A handed Core an input Core refuses, which A must never
 * do. Every check, every resource a listing could resolve, and every resource and subject a
 * preflight could resolve before and after its move are covered for every corpus case and
 * transition; `decide()` enforces the same invariant for the worlds the other tests generate.
 */
import { describe, expect, test } from "bun:test";
import { createAuthorizer, type RolebookPolicy } from "@rolebook/core";
import { type CorpusCase, readCorpus } from "../prototypes/relationship/corpus.js";
import {
	type CheckRequestSpec,
	movedWorld,
	type Ref,
	type RelationModel,
	type World,
} from "../prototypes/relationship/model.js";
import { decide, resolve } from "../prototypes/relationship/resolver.js";

const ACCEPTED = new Set(["ALLOWED", "NOT_GRANTED", "EXPLICIT_DENY"]);
const corpus = readCorpus();

/** Every check request an operation of this case may resolve, with the world it runs in. */
function checksOf(
	entry: CorpusCase,
): { world: World; policy: RolebookPolicy; request: CheckRequestSpec }[] {
	const request = entry.request;
	if (request.kind === "check") {
		const out = [{ world: entry.world, policy: entry.policy, request }];
		if (entry.next !== undefined)
			out.push({
				world: entry.next.world,
				policy: entry.next.policy ?? entry.policy,
				request:
					entry.next.context === undefined ? request : { ...request, context: entry.next.context },
			});
		return out;
	}
	const type = request.permission.slice(0, request.permission.indexOf(":"));
	const subjects: readonly Ref[] = request.kind === "list" ? [request.subject] : request.subjects;
	const worlds =
		request.kind === "list"
			? [entry.world]
			: [entry.world, movedWorld(entry.world, request.resource, request.newParent)];
	return worlds.flatMap((world) =>
		world.resources
			.filter((resource) => resource.type === type && resource.tenant === request.tenant)
			.flatMap((resource) =>
				subjects.map((subject) => ({
					world,
					policy: entry.policy,
					request: {
						kind: "check" as const,
						tenant: request.tenant,
						subject,
						permission: request.permission,
						resource: { type: resource.type, id: resource.id },
						...(request.context === undefined ? {} : { context: request.context }),
					},
				})),
			),
	);
}

describe("Core accepts every input approach A resolves (P2-B guard)", () => {
	for (const entry of corpus.cases) {
		test(entry.id, () => {
			for (const { world, policy, request } of checksOf(entry)) {
				const relations: RelationModel = entry.relations ?? {};
				const resolution = resolve(world, request, policy, { relations });
				if (resolution.status !== "resolved") continue;
				const decision = createAuthorizer(policy).check({
					...resolution.bind,
					permission: request.permission,
					resource: resolution.resource,
				});
				expect(`${request.resource.id}: ${decision.code}`).toBe(
					`${request.resource.id}: ${ACCEPTED.has(decision.code) ? decision.code : "an accepted code"}`,
				);
			}
		});
	}

	test("decide() refuses to pass on an input Core refuses", () => {
		const entry = corpus.cases.find(
			(candidate) => candidate.id === "q14-direct-membership-baseline",
		) as CorpusCase;
		const resolution = resolve(entry.world, entry.request as CheckRequestSpec, entry.policy);
		if (resolution.status !== "resolved") throw new Error("expected a resolution");
		const broken = { ...resolution, resource: { ...resolution.resource, ancestors: [] } };
		expect(() => decide(entry.policy, broken, "document:read")).toThrow("RESOURCE_MISMATCH");
	});
});
