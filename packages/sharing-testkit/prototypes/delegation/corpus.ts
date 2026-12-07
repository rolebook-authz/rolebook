/**
 * Loads and validates the ROLEBOOK-76 delegated authority corpus: first against its closed JSON
 * Schema (unknown members are rejected there), then against the rules a schema cannot state.
 * Policies are compiled by the real Core. Test-only research code.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { definePolicy, type RoleAssignment, type RolebookPolicy } from "@rolebook/core";
import { type JsonSchema, validateJsonSchema } from "../relationship/json-schema.js";
import schema from "./delegation-semantics-v1.schema.json";
import type {
	DelegationRequest,
	Grant,
	Party,
	Ref,
	World,
	WorldResource,
	WorldSubject,
} from "./model.js";
import { refKey } from "./model.js";
import type { WriteRejection, WriteRequest } from "./writes.js";

export const CORPUS_SCHEMA: JsonSchema = schema as JsonSchema;
export const CORPUS_PATH = join(import.meta.dir, "../../fixtures/delegation-semantics-v1.json");

/** The vectors the ticket requires; each must tag at least one case. */
export const REQUIRED_VECTORS = Object.freeze([
	"baseline",
	"confused_deputy",
	"forged",
	"replayed",
	"cross_scope",
	"expiry",
	"revocation",
	"revoke_between_check_and_use",
	"outlived_delegator",
	"cross_tenant",
	"nested",
	"chain_cycle",
	"amplification",
	"fail_closed",
	"untrusted_input",
	"precedence",
	"issuance",
	"revoke_flow",
] as const);
export type Vector = (typeof REQUIRED_VECTORS)[number];

export type Expected =
	| {
			readonly kind: "decision";
			readonly allowed: boolean;
			readonly code: string;
			readonly delegated: boolean;
			readonly blockedBy?: Party;
	  }
	| { readonly kind: "delegation_denied"; readonly reason: string }
	| { readonly kind: "unavailable"; readonly reason: string; readonly party?: Party };

export interface Patch {
	readonly grants?: readonly {
		readonly tenant: string;
		readonly id: string;
		readonly set: Partial<
			Pick<
				Grant,
				| "parentId"
				| "audience"
				| "permissions"
				| "modes"
				| "anchors"
				| "notBefore"
				| "expiresAt"
				| "revision"
				| "revoked"
			>
		>;
	}[];
	readonly subjects?: readonly (Ref & {
		readonly set: { readonly eligible?: boolean; readonly assignments?: readonly RoleAssignment[] };
	})[];
	readonly resources?: readonly (Ref & { readonly set: { readonly ancestors?: readonly Ref[] } })[];
}

export interface CheckCase {
	readonly id: string;
	readonly kind: "check";
	readonly vectors: readonly Vector[];
	readonly description: string;
	readonly world: string;
	readonly patch?: Patch;
	readonly request: DelegationRequest;
	readonly expected: Expected;
	readonly expectedWitness?: {
		readonly chain: readonly { readonly id: string; readonly revision: number }[];
		readonly window: { readonly notBefore: number; readonly expiresAt: number };
	};
	readonly next?: {
		readonly change: string;
		readonly patch?: Patch;
		readonly clock?: number;
		readonly expected: Expected;
		readonly previousWitness: "current" | "stale";
		readonly inWindow: boolean;
	};
}

export interface WriteCase {
	readonly id: string;
	readonly kind: "write";
	readonly vectors: readonly Vector[];
	readonly description: string;
	readonly world: string;
	readonly patch?: Patch;
	readonly write: WriteRequest;
	readonly expected:
		| { readonly result: "accepted" }
		| { readonly result: "rejected"; readonly reason: WriteRejection };
	readonly after?: { readonly request: DelegationRequest; readonly expected: Expected };
}

export type CorpusCase = CheckCase | WriteCase;

interface WorldSpec {
	readonly policy: string;
	readonly subjects: readonly WorldSubject[];
	readonly resources: readonly WorldResource[];
	readonly grants: readonly Grant[];
}

export interface CorpusDocument {
	readonly suite: "delegation-semantics";
	readonly version: 1;
	readonly policies: Readonly<Record<string, unknown>>;
	readonly worlds: Readonly<Record<string, WorldSpec>>;
	readonly cases: readonly CorpusCase[];
}

export interface Corpus {
	readonly document: CorpusDocument;
	readonly cases: readonly CorpusCase[];
	/** The case's world with its patch applied. */
	world(entry: CorpusCase): World;
	/** Applies a patch on top of a world. */
	patched(world: World, patch: Patch | undefined): World;
}

export class CorpusError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`The delegation corpus is invalid:\n${problems.join("\n")}`);
		this.problems = problems;
	}
}

function same(a: Ref, b: Ref): boolean {
	return a.type === b.type && a.id === b.id;
}

export function applyPatch(world: World, patch: Patch | undefined): World {
	if (patch === undefined) return world;
	const grants = world.grants.map((grant) => {
		const change = patch.grants?.find(
			(entry) => entry.tenant === grant.tenant && entry.id === grant.id,
		);
		return change === undefined ? grant : { ...grant, ...change.set };
	});
	const subjects = world.subjects.map((subject) => {
		const change = patch.subjects?.find((entry) => same(entry, subject));
		return change === undefined ? subject : { ...subject, ...change.set };
	});
	const resources = world.resources.map((resource) => {
		const change = patch.resources?.find((entry) => same(entry, resource));
		return change === undefined ? resource : { ...resource, ...change.set };
	});
	return { ...world, subjects, resources, grants };
}

function patchProblems(world: World, patch: Patch | undefined, at: string): string[] {
	if (patch === undefined) return [];
	const problems: string[] = [];
	const targets = [
		...(patch.grants ?? []).map((entry) => `grant ${entry.tenant}/${entry.id}`),
		...(patch.subjects ?? []).map((entry) => `subject ${refKey(entry)}`),
		...(patch.resources ?? []).map((entry) => `resource ${refKey(entry)}`),
	];
	for (const [index, target] of targets.entries())
		if (targets.indexOf(target) !== index) problems.push(`${at}: patch repeats ${target}`);
	for (const entry of patch.grants ?? [])
		if (!world.grants.some((grant) => grant.tenant === entry.tenant && grant.id === entry.id))
			problems.push(`${at}: patch names unknown grant ${entry.tenant}/${entry.id}`);
	for (const entry of patch.subjects ?? [])
		if (!world.subjects.some((subject) => same(subject, entry)))
			problems.push(`${at}: patch names unknown subject ${refKey(entry)}`);
	for (const entry of patch.resources ?? [])
		if (!world.resources.some((resource) => same(resource, entry)))
			problems.push(`${at}: patch names unknown resource ${refKey(entry)}`);
	problems.push(...worldProblems(applyPatch(world, patch), at));
	return problems;
}

function worldProblems(world: World, at: string): string[] {
	const problems: string[] = [];
	const seen = new Set<string>();
	for (const [noun, entries] of [
		["subject", world.subjects],
		["resource", world.resources],
	] as const)
		for (const entry of entries) {
			const key = `${noun} ${refKey(entry)}`;
			if (seen.has(key)) problems.push(`${at}: duplicate ${key}`);
			seen.add(key);
		}
	for (const grant of world.grants) {
		const key = `grant ${grant.tenant}/${grant.id}`;
		if (seen.has(key)) problems.push(`${at}: duplicate ${key}`);
		seen.add(key);
	}
	return problems;
}

/** Validates a parsed corpus document; throws `CorpusError` listing every problem. */
export function loadCorpus(document: unknown): Corpus {
	const problems = validateJsonSchema(CORPUS_SCHEMA, document);
	if (problems.length > 0) throw new CorpusError(problems);
	const raw = document as CorpusDocument;
	const policies = new Map<string, RolebookPolicy>();
	for (const [name, policy] of Object.entries(raw.policies)) {
		try {
			policies.set(name, definePolicy(policy as never) as RolebookPolicy);
		} catch (error) {
			problems.push(`policy ${name}: ${(error as Error).message}`);
		}
	}
	const worlds = new Map<string, World>();
	for (const [name, spec] of Object.entries(raw.worlds)) {
		const policy = policies.get(spec.policy);
		if (policy === undefined) {
			problems.push(`world ${name}: unknown policy ${spec.policy}`);
			continue;
		}
		const world: World = {
			policy,
			subjects: spec.subjects,
			resources: spec.resources,
			grants: spec.grants,
		};
		problems.push(...worldProblems(world, `world ${name}`));
		worlds.set(name, world);
	}
	const ids = new Set<string>();
	const tagged = new Set<string>();
	for (const entry of raw.cases) {
		const at = `case ${entry.id}`;
		if (ids.has(entry.id)) problems.push(`${at}: duplicate case id`);
		ids.add(entry.id);
		for (const vector of entry.vectors) tagged.add(vector);
		const world = worlds.get(entry.world);
		if (world === undefined) {
			problems.push(`${at}: unknown world ${entry.world}`);
			continue;
		}
		problems.push(...patchProblems(world, entry.patch, at));
		if (entry.kind === "check" && entry.next !== undefined)
			problems.push(
				...patchProblems(applyPatch(world, entry.patch), entry.next.patch, `${at} next`),
			);
		if (
			entry.kind === "check" &&
			(entry.expectedWitness !== undefined) !==
				(entry.expected.kind === "decision" && entry.expected.allowed && entry.expected.delegated)
		)
			problems.push(`${at}: exactly the allowed delegated decisions state their witness`);
		if (entry.kind === "check" && entry.next !== undefined && entry.expectedWitness === undefined)
			problems.push(`${at}: a transition needs an allowed delegated decision to compare`);
	}
	for (const vector of REQUIRED_VECTORS)
		if (!tagged.has(vector)) problems.push(`vector ${vector}: no case covers it`);
	if (problems.length > 0) throw new CorpusError(problems);
	const worldOf = (entry: CorpusCase) => applyPatch(worlds.get(entry.world) as World, entry.patch);
	return { document: raw, cases: raw.cases, world: worldOf, patched: applyPatch };
}

/**
 * Every object member name that repeats within one JSON object. `JSON.parse` keeps only the last
 * of a repeated name, so the schema would never see the earlier one.
 */
export function duplicateMembers(text: string): string[] {
	const problems: string[] = [];
	const stack: { readonly keys?: Set<string>; expectKey: boolean }[] = [];
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (char === '"') {
			let end = index + 1;
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			if (end >= text.length) {
				problems.push("unterminated string");
				break;
			}
			const top = stack.at(-1);
			if (top?.keys !== undefined && top.expectKey) {
				const key = JSON.parse(text.slice(index, end + 1)) as string;
				if (top.keys.has(key)) problems.push(`duplicate member name ${JSON.stringify(key)}`);
				top.keys.add(key);
				top.expectKey = false;
			}
			index = end;
		} else if (char === "{") stack.push({ keys: new Set(), expectKey: true });
		else if (char === "[") stack.push({ expectKey: false });
		else if (char === "}" || char === "]") stack.pop();
		else if (char === ",") {
			const top = stack.at(-1);
			if (top?.keys !== undefined) top.expectKey = true;
		}
	}
	return problems;
}

/** Parses corpus text, refusing repeated member names before the schema runs. */
export function loadCorpusText(text: string): Corpus {
	// Parse first: malformed or truncated JSON is refused before the member scan runs.
	let document: unknown;
	try {
		document = JSON.parse(text);
	} catch (error) {
		throw new CorpusError([`not JSON: ${(error as Error).message}`]);
	}
	const duplicates = duplicateMembers(text);
	if (duplicates.length > 0) throw new CorpusError(duplicates);
	return loadCorpus(document);
}

export function readCorpus(): Corpus {
	return loadCorpusText(readFileSync(CORPUS_PATH, "utf8"));
}
