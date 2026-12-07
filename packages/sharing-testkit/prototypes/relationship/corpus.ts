/**
 * Loads and validates the ROLEBOOK-71 relationship corpus: first against its JSON Schema (unknown
 * fields are rejected there), then against the rules a schema cannot state. Test-only research code.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BindInput, DecisionCode, RolebookPolicy, TrustedResource } from "@rolebook/core";
import { type JsonSchema, validateJsonSchema } from "./json-schema.js";
import type {
	Dependencies,
	Ref,
	RelationModel,
	RequestContext,
	RequestSpec,
	UnavailableReason,
	UnsupportedReason,
	World,
} from "./model.js";
import { refKey, usesIntersectionOrExclusion } from "./model.js";
import schema from "./relationship-semantics-v1.schema.json";

export const CORPUS_SCHEMA: JsonSchema = schema as JsonSchema;
export const CORPUS_PATH = join(import.meta.dir, "../../fixtures/relationship-semantics-v1.json");

export interface Widening {
	readonly resource: Ref;
	readonly subjects: readonly Ref[];
}

export type Expected =
	| { readonly outcome: "decision"; readonly allowed: boolean; readonly code: DecisionCode }
	| { readonly outcome: "unavailable"; readonly reason: UnavailableReason }
	| { readonly outcome: "unsupported"; readonly reason: UnsupportedReason }
	| { readonly outcome: "listing"; readonly resources: readonly string[] }
	| { readonly outcome: "preflight"; readonly widened: readonly Widening[] };

export type ExpectedGraph =
	| { readonly outcome: "decision"; readonly allowed: boolean; readonly why: string }
	| { readonly outcome: "unavailable"; readonly reason: UnavailableReason; readonly why: string }
	| { readonly outcome: "listing"; readonly resources: readonly string[]; readonly why: string }
	| { readonly outcome: "preflight"; readonly widened: readonly Widening[]; readonly why: string };

/** The proof as the corpus states it: computed digests and the bounds are checked separately. */
export type ExpectedDependencies = Omit<Dependencies, "policyDigest" | "contextDigest" | "bounds">;

export interface Transition {
	readonly kind: "transition";
	readonly change: string;
	readonly world: World;
	readonly policy?: RolebookPolicy;
	/** Replaces the request context, for a change of context rather than of data. */
	readonly context?: RequestContext;
	readonly expected: Expected;
	readonly expectedDependencies?: ExpectedDependencies;
	readonly previousProof: "current" | "stale";
}

export interface CorpusCase {
	readonly id: string;
	readonly question: string;
	readonly item: `Q${number}`;
	readonly world: World;
	readonly policy: RolebookPolicy;
	readonly request: RequestSpec;
	readonly relations?: RelationModel;
	readonly expected: Expected;
	readonly expectedCoreInput?: { readonly bind: BindInput; readonly resource: TrustedResource };
	readonly expectedDependencies?: ExpectedDependencies;
	readonly expectedGraph?: ExpectedGraph;
	readonly next?: Transition;
}

export interface Corpus {
	readonly suite: "relationship-semantics";
	readonly version: 1;
	readonly cases: readonly CorpusCase[];
}

export class CorpusError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`The relationship corpus is invalid:\n${problems.join("\n")}`);
		this.problems = problems;
	}
}

const OUTCOMES: Readonly<Record<RequestSpec["kind"], readonly Expected["outcome"][]>> = {
	check: ["decision", "unavailable", "unsupported"],
	list: ["listing", "unavailable", "unsupported"],
	"move-preflight": ["preflight", "unavailable", "unsupported"],
};

/** Validate a parsed corpus document; throws `CorpusError` listing every problem. */
export function loadCorpus(document: unknown): Corpus {
	const problems = validateJsonSchema(CORPUS_SCHEMA, document);
	if (problems.length > 0) throw new CorpusError(problems);
	const corpus = document as Corpus;
	const ids = new Set<string>();
	for (const entry of corpus.cases) {
		const at = `case ${entry.id}`;
		if (ids.has(entry.id)) problems.push(`${at}: duplicate case id`);
		ids.add(entry.id);
		problems.push(...worldProblems(entry.world, at));
		const kind = entry.request.kind;
		// A request whose permission names another type than its resource is a malformed request Core
		// would refuse; the corpus never asks one, so every resolved input stays Core-valid.
		const requested =
			entry.request.kind === "check"
				? entry.request.resource.type
				: entry.request.kind === "list"
					? entry.request.resourceType
					: undefined;
		if (requested !== undefined && !entry.request.permission.startsWith(`${requested}:`))
			problems.push(`${at}: the permission does not name the requested resource type`);
		if (!OUTCOMES[kind].includes(entry.expected.outcome))
			problems.push(`${at}: outcome ${entry.expected.outcome} does not answer a ${kind}`);
		if (kind !== "check" && (entry.next !== undefined || entry.expectedCoreInput !== undefined))
			problems.push(`${at}: only a check carries a core input or a transition`);
		if (
			entry.expectedDependencies !== undefined &&
			(entry.expected.outcome !== "decision" || kind !== "check")
		)
			problems.push(`${at}: only a decided check carries dependencies`);
		if (entry.item === "Q14" && entry.expectedCoreInput === undefined)
			problems.push(`${at}: a Q14 case states its expected flat Core input`);
		if (entry.expected.outcome === "unsupported" && entry.expectedGraph === undefined)
			problems.push(`${at}: an A-only unsupported outcome needs B's answer in expectedGraph`);
		if (entry.expectedGraph !== undefined && sameOutcome(entry.expected, entry.expectedGraph))
			problems.push(`${at}: expectedGraph must record a difference, not repeat expected`);
		for (const [permission, relation] of Object.entries(entry.relations ?? {}))
			if (!usesIntersectionOrExclusion(relation))
				problems.push(`${at}: relation ${permission} adds nothing the policy does not express`);
		if (entry.next !== undefined) {
			problems.push(...worldProblems(entry.next.world, `${at} next`));
			if (!OUTCOMES.check.includes(entry.next.expected.outcome))
				problems.push(`${at} next: outcome ${entry.next.expected.outcome} does not answer a check`);
			if (
				entry.next.expectedDependencies !== undefined &&
				entry.next.expected.outcome !== "decision"
			)
				problems.push(`${at} next: only a decided check carries dependencies`);
		}
	}
	if (problems.length > 0) throw new CorpusError(problems);
	return corpus;
}

export function readCorpus(): Corpus {
	return loadCorpus(JSON.parse(readFileSync(CORPUS_PATH, "utf8")));
}

/** Does B's recorded answer say the same as A's expected outcome? */
export function sameOutcome(expected: Expected, graph: ExpectedGraph): boolean {
	if (expected.outcome === "decision" && graph.outcome === "decision")
		return expected.allowed === graph.allowed;
	if (expected.outcome === "unavailable" && graph.outcome === "unavailable")
		return expected.reason === graph.reason;
	if (expected.outcome === "listing" && graph.outcome === "listing")
		return JSON.stringify(expected.resources) === JSON.stringify(graph.resources);
	if (expected.outcome === "preflight" && graph.outcome === "preflight")
		return JSON.stringify(expected.widened) === JSON.stringify(graph.widened);
	return false;
}

function worldProblems(world: World, at: string): string[] {
	const problems: string[] = [];
	const tenants = new Set(world.tenants);
	const entities = new Set<string>();
	for (const [noun, entries] of [
		["subject", world.subjects],
		["group", world.groups],
		["resource", world.resources],
	] as const) {
		for (const entry of entries) {
			const key = `${noun} ${refKey(entry)}`;
			if (entities.has(key)) problems.push(`${at}: duplicate ${key}`);
			entities.add(key);
			if (!tenants.has(entry.tenant)) problems.push(`${at}: ${key} names an undeclared tenant`);
		}
	}
	const links = new Set<string>();
	for (const link of [...world.groupMemberships, ...world.groupParents, ...world.memberships]) {
		if (links.has(link.id)) problems.push(`${at}: duplicate link id ${link.id}`);
		links.add(link.id);
	}
	return problems;
}
