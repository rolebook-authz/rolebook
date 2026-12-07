/**
 * Runs ROLEBOOK-76 corpus cases through the prototype from fixture data only (never a case id),
 * and shuffles a world's lists for the permutation test. Test-only research code.
 */
import { seededRandom } from "../relationship/harness.js";
import type { Corpus, CorpusCase, Expected } from "./corpus.js";
import type { Resolution, Witness, World } from "./model.js";
import { resolveDelegation, witnessState } from "./resolver.js";
import { writeGrant } from "./writes.js";

/** The resolution without its witness, in the corpus's expected shape. */
export function outcomeOf(resolution: Resolution): Expected {
	if (resolution.kind === "decision" && resolution.allowed) {
		const { witness: _witness, ...rest } = resolution;
		return rest;
	}
	return resolution;
}

export interface CaseRun {
	readonly outcome: Expected | { readonly result: string; readonly reason?: string };
	readonly witness?: Witness;
	readonly next?: {
		readonly outcome: Expected;
		readonly previousWitness: "current" | "stale";
		readonly inWindow: boolean;
	};
	readonly after?: Expected;
}

export function runCase(
	corpus: Corpus,
	entry: CorpusCase,
	world: World = corpus.world(entry),
): CaseRun {
	if (entry.kind === "write") {
		const written = writeGrant(world, entry.write);
		if (!written.ok) return { outcome: { result: "rejected", reason: written.reason } };
		return {
			outcome: { result: "accepted" },
			...(entry.after === undefined
				? {}
				: { after: outcomeOf(resolveDelegation(written.world, entry.after.request)) }),
		};
	}
	const resolution = resolveDelegation(world, entry.request);
	const witness =
		resolution.kind === "decision" && resolution.allowed ? resolution.witness : undefined;
	if (entry.next === undefined || witness === undefined)
		return { outcome: outcomeOf(resolution), ...(witness === undefined ? {} : { witness }) };
	const nextWorld = corpus.patched(world, entry.next.patch);
	const request =
		entry.next.clock === undefined ? entry.request : { ...entry.request, clock: entry.next.clock };
	const state = witnessState(nextWorld, request, witness, request.clock as number);
	return {
		outcome: outcomeOf(resolution),
		witness,
		next: {
			outcome: outcomeOf(resolveDelegation(nextWorld, request)),
			previousWitness: state.current ? "current" : "stale",
			inWindow: state.inWindow,
		},
	};
}

function shuffled<T>(entries: readonly T[], random: () => number): T[] {
	const copy = [...entries];
	for (let index = copy.length - 1; index > 0; index -= 1) {
		const other = Math.floor(random() * (index + 1));
		[copy[index], copy[other]] = [copy[other] as T, copy[index] as T];
	}
	return copy;
}

/** The same world with every list (subjects, resources, grants) in a seeded random order. */
export function shuffleWorld(world: World, seed: number): World {
	const random = seededRandom(seed);
	return {
		policy: world.policy,
		subjects: shuffled(world.subjects, random),
		resources: shuffled(world.resources, random),
		grants: shuffled(world.grants, random),
	};
}
