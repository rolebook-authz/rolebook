/**
 * Runs a request through prototype A (with the real Core) and through prototype B, from fixture
 * data only (never a case id), and shuffles a world's link order for the permutation test.
 * Test-only research code.
 */
import type { RolebookPolicy } from "@rolebook/core";
import type { Widening } from "./corpus.js";
import { graphCheck, graphList, graphPreflight } from "./graph.js";
import { list, previewMove } from "./listing.js";
import type {
	Dependencies,
	RelationModel,
	RequestSpec,
	UnavailableReason,
	UnsupportedReason,
	World,
} from "./model.js";
import { decide, resolve } from "./resolver.js";

export type Outcome =
	| { readonly outcome: "decision"; readonly allowed: boolean; readonly code?: string }
	| { readonly outcome: "unavailable"; readonly reason: UnavailableReason }
	| { readonly outcome: "unsupported"; readonly reason: UnsupportedReason }
	| { readonly outcome: "listing"; readonly resources: readonly string[] }
	| { readonly outcome: "preflight"; readonly widened: readonly Widening[] };

export interface ApproachAResult {
	readonly outcome: Outcome;
	readonly dependencies?: Dependencies;
}

type Refusal =
	| { readonly status: "unavailable"; readonly reason: UnavailableReason }
	| { readonly status: "unsupported"; readonly reason: UnsupportedReason };

function refusal(result: Refusal): Outcome {
	return result.status === "unavailable"
		? { outcome: "unavailable", reason: result.reason }
		: { outcome: "unsupported", reason: result.reason };
}

/** Approach A: resolve, then let Core decide. */
export function runApproachA(
	world: World,
	policy: RolebookPolicy,
	request: RequestSpec,
	relations: RelationModel = {},
): ApproachAResult {
	if (request.kind === "list") {
		const listing = list(world, request, policy, { relations });
		return {
			outcome:
				listing.status === "listed"
					? { outcome: "listing", resources: listing.resources }
					: refusal(listing),
		};
	}
	if (request.kind === "move-preflight") {
		const preflight = previewMove(world, request, policy, { relations });
		return {
			outcome:
				preflight.status === "preflight"
					? { outcome: "preflight", widened: preflight.widened }
					: refusal(preflight),
		};
	}
	const resolution = resolve(world, request, policy, { relations });
	if (resolution.status !== "resolved") return { outcome: refusal(resolution) };
	const decision = decide(policy, resolution, request.permission);
	return {
		outcome: { outcome: "decision", allowed: decision.allowed, code: decision.code },
		dependencies: resolution.dependencies,
	};
}

/** Approach B: the graph evaluator. Decisions carry no Core code, and B is never unsupported. */
export function runApproachB(
	world: World,
	policy: RolebookPolicy,
	request: RequestSpec,
	relations: RelationModel = {},
): Outcome {
	if (request.kind === "list") {
		const listing = graphList(world, request, policy, relations);
		return listing.status === "listed"
			? { outcome: "listing", resources: listing.resources }
			: { outcome: "unavailable", reason: listing.reason };
	}
	if (request.kind === "move-preflight") {
		const preflight = graphPreflight(world, request, policy, relations);
		return preflight.status === "preflight"
			? { outcome: "preflight", widened: preflight.widened }
			: { outcome: "unavailable", reason: preflight.reason };
	}
	const decision = graphCheck(world, request, policy, relations);
	return decision.status === "decided"
		? { outcome: "decision", allowed: decision.allowed }
		: { outcome: "unavailable", reason: decision.reason };
}

/** A small seeded generator (mulberry32), so every shuffle is reproducible from its seed. */
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
	};
}

function shuffled<T>(entries: readonly T[], random: () => number): T[] {
	const copy = [...entries];
	for (let position = copy.length - 1; position > 0; position--) {
		const other = Math.floor(random() * (position + 1));
		[copy[position], copy[other]] = [copy[other] as T, copy[position] as T];
	}
	return copy;
}

/** The same world with every entity and link list in a seeded random order. */
export function shuffleWorld(world: World, seed: number): World {
	const random = seededRandom(seed);
	return {
		...world,
		subjects: shuffled(world.subjects, random),
		groups: shuffled(world.groups, random),
		groupMemberships: shuffled(world.groupMemberships, random),
		groupParents: shuffled(world.groupParents, random),
		resources: shuffled(world.resources, random),
		memberships: shuffled(world.memberships, random),
	};
}
