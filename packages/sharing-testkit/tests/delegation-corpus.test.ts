/**
 * ROLEBOOK-76 adverse-case corpus: every case passes on the prototype with real Core decisions,
 * every result reason is produced, the corpus schema is closed, and results do not depend on the
 * order of any world list.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	CORPUS_PATH,
	CORPUS_SCHEMA,
	CorpusError,
	duplicateMembers,
	loadCorpus,
	loadCorpusText,
	REQUIRED_VECTORS,
	readCorpus,
} from "../prototypes/delegation/corpus.js";
import { outcomeOf, runCase, shuffleWorld } from "../prototypes/delegation/harness.js";
import { DENIED_REASONS, UNAVAILABLE_REASONS } from "../prototypes/delegation/model.js";
import { resolveDelegation } from "../prototypes/delegation/resolver.js";
import { WRITE_REJECTIONS } from "../prototypes/delegation/writes.js";
import { validateJsonSchema } from "../prototypes/relationship/json-schema.js";

/** Pins for corpus version 1. Change them only together with a reviewed corpus change. */
const CORPUS_V1_CASES = 139;
const CORPUS_V1_SHA256 = "432962eec6b9a4da80a309945cccffe8c99d5cad59328edb16c5465d128cd096";

const raw = (): any => JSON.parse(readFileSync(CORPUS_PATH, "utf8"));
const corpus = readCorpus();

function problemsOf(document: unknown): readonly string[] {
	try {
		loadCorpus(document);
	} catch (error) {
		if (error instanceof CorpusError) return error.problems;
		throw error;
	}
	return [];
}

describe("every corpus case on the prototype (A1)", () => {
	for (const entry of corpus.cases)
		test(`${entry.id}: ${entry.description}`, () => {
			const run = runCase(corpus, entry);
			expect(run.outcome).toEqual(entry.expected);
			if (entry.kind === "check") {
				if (entry.expectedWitness === undefined) expect(run.witness).toBeUndefined();
				else {
					expect(run.witness?.chain).toEqual(entry.expectedWitness.chain);
					expect(run.witness?.window).toEqual(entry.expectedWitness.window);
					expect(run.witness?.digest).toMatch(/^[0-9a-f]{64}$/);
				}
				if (entry.next !== undefined)
					expect(run.next).toEqual({
						outcome: entry.next.expected,
						previousWitness: entry.next.previousWitness,
						inWindow: entry.next.inWindow,
					});
			} else if (entry.after !== undefined) expect(run.after).toEqual(entry.after.expected);
		});
});

describe("reason coverage (A2)", () => {
	const produced = new Set<string>();
	const rejections = new Set<string>();
	for (const entry of corpus.cases) {
		const run = runCase(corpus, entry);
		for (const outcome of [run.outcome, run.next?.outcome, run.after])
			if (outcome !== undefined && "reason" in outcome && outcome.reason !== undefined)
				(entry.kind === "write" && outcome === run.outcome ? rejections : produced).add(
					`${"kind" in outcome ? outcome.kind : "write"}:${outcome.reason}`,
				);
	}

	test("every delegation_denied and unavailable reason is produced by a case", () => {
		for (const reason of DENIED_REASONS) expect(produced).toContain(`delegation_denied:${reason}`);
		for (const reason of UNAVAILABLE_REASONS) expect(produced).toContain(`unavailable:${reason}`);
	});

	test("every write rejection is produced by a case", () => {
		for (const reason of WRITE_REJECTIONS) expect(rejections).toContain(`write:${reason}`);
	});

	test("every required adverse vector tags a case, and precedence cases combine reasons", () => {
		const tagged = new Set(corpus.cases.flatMap((entry) => entry.vectors));
		for (const vector of REQUIRED_VECTORS) expect(tagged).toContain(vector);
		expect(
			corpus.cases.filter((entry) => entry.vectors.includes("precedence")).length,
		).toBeGreaterThanOrEqual(6);
	});
});

describe("permutation (A6)", () => {
	test("20 seeded shuffles of every world list give the same result for every case", () => {
		for (const entry of corpus.cases) {
			const expected = runCase(corpus, entry);
			for (let seed = 1; seed <= 20; seed += 1)
				expect(runCase(corpus, entry, shuffleWorld(corpus.world(entry), seed))).toEqual(expected);
		}
	});
});

describe("untrusted input (A4)", () => {
	const allowingValues = [
		{ grant: { id: "anything", delegate: { type: "service", id: "agent" }, permissions: ["*"] } },
		{ onBehalfOf: { type: "user", id: "alice" }, grantId: "g-root", allowed: true },
		{ actor: { type: "user", id: "alice" }, tenant: "t2", clock: 0 },
	];

	test("every check gives the same result without its untrusted member or with allowing values", () => {
		for (const entry of corpus.cases) {
			if (entry.kind !== "check") continue;
			const world = corpus.world(entry);
			const expected = outcomeOf(resolveDelegation(world, entry.request));
			const { untrusted: _untrusted, ...stripped } = entry.request;
			expect(outcomeOf(resolveDelegation(world, stripped))).toEqual(expected);
			for (const untrusted of allowingValues)
				expect(outcomeOf(resolveDelegation(world, { ...entry.request, untrusted }))).toEqual(
					expected,
				);
		}
	});
});

describe("the corpus document (A8)", () => {
	test("is suite delegation-semantics version 1 and valid against its closed schema", () => {
		expect(corpus.document.suite).toBe("delegation-semantics");
		expect(corpus.document.version).toBe(1);
		expect(validateJsonSchema(CORPUS_SCHEMA, raw())).toEqual([]);
	});

	test("rejects an unknown member anywhere", () => {
		const top = raw();
		top.extra = true;
		expect(problemsOf(top).join("\n")).toContain("/extra");
		const inCase = raw();
		inCase.cases[0].request.onBehalfOf = "alice";
		expect(problemsOf(inCase).join("\n")).toContain("/cases/0");
		const inGrant = raw();
		inGrant.worlds.base.grants[0].scopes = ["*"];
		expect(problemsOf(inGrant).join("\n")).toContain("/worlds/base/grants/0");
		const inPatch = raw();
		inPatch.cases.find((entry: any) => entry.patch !== undefined).patch.grants[0].set.delegate = {};
		expect(problemsOf(inPatch).length).toBeGreaterThan(0);
	});

	test("rejects a duplicate case id", () => {
		const document = raw();
		document.cases.push(document.cases[0]);
		expect(problemsOf(document)).toContain(`case ${document.cases[0].id}: duplicate case id`);
	});

	test("rejects unknown worlds, policies and patch targets, and duplicate records", () => {
		const document = raw();
		document.cases[0].world = "missing";
		document.worlds.extra = { ...document.worlds.base, policy: "absent" };
		document.worlds.twice = {
			...document.worlds.base,
			grants: [...document.worlds.base.grants, document.worlds.base.grants[0]],
			subjects: [...document.worlds.base.subjects, document.worlds.base.subjects[0]],
		};
		const patched = document.cases.find((entry: any) => entry.patch?.grants !== undefined);
		patched.patch.grants[0].id = "nope";
		const subjects = document.cases.find((entry: any) => entry.patch?.subjects !== undefined);
		subjects.patch.subjects[0].id = "nobody";
		const resources = document.cases.find(
			(entry: any) => entry.next?.patch?.resources !== undefined,
		);
		resources.next.patch.resources[0].id = "nothing";
		const problems = problemsOf(document).join("\n");
		expect(problems).toContain("unknown world missing");
		expect(problems).toContain("unknown policy absent");
		expect(problems).toContain("duplicate grant t1/g-root");
		expect(problems).toContain("duplicate subject user:alice");
		expect(problems).toContain("patch names unknown grant t1/nope");
		expect(problems).toContain("patch names unknown subject user:nobody");
		expect(problems).toContain("patch names unknown resource document:nothing");
	});

	test("rejects a policy the real Core refuses", () => {
		const document = raw();
		document.policies.docs.roles.viewer.scope = "nowhere";
		expect(problemsOf(document).join("\n")).toContain("policy docs:");
	});

	test("rejects a missing vector and a misplaced witness", () => {
		const document = raw();
		document.cases = document.cases.filter((entry: any) => !entry.vectors.includes("chain_cycle"));
		const allowed = document.cases.find((entry: any) => entry.expectedWitness !== undefined);
		delete allowed.expectedWitness;
		const transition = document.cases.find((entry: any) => entry.next !== undefined);
		delete transition.expectedWitness;
		const problems = problemsOf(document).join("\n");
		expect(problems).toContain("vector chain_cycle: no case covers it");
		expect(problems).toContain("exactly the allowed delegated decisions state their witness");
		expect(problems).toContain("a transition needs an allowed delegated decision to compare");
	});

	test("rejects a repeated JSON member name, which JSON.parse would silently drop", () => {
		expect(duplicateMembers('{"a":1,"b":{"a":2,"c":"x\\"y"},"a":3}')).toEqual([
			'duplicate member name "a"',
		]);
		expect(duplicateMembers('[{"a":1},{"a":2}]')).toEqual([]);
		const text = readFileSync(CORPUS_PATH, "utf8").replace(
			'"version": 1,',
			'"version": 1,\n\t"version": 1,',
		);
		expect(() => loadCorpusText(text)).toThrow(CorpusError);
	});

	test("rejects truncated or malformed text without hanging", () => {
		const text = readFileSync(CORPUS_PATH, "utf8");
		expect(() => loadCorpusText(text.slice(0, 200))).toThrow(CorpusError);
		expect(() => loadCorpusText('{"suite": "delegation')).toThrow(CorpusError);
		expect(duplicateMembers('{"a": "unterminated')).toEqual(["unterminated string"]);
		expect(duplicateMembers('{"a": "ends in escape\\')).toEqual(["unterminated string"]);
	});

	test("rejects a patch that names the same target twice", () => {
		const document = raw();
		const patched = document.cases.find((entry: any) => entry.patch?.grants !== undefined);
		patched.patch.grants.push(patched.patch.grants[0]);
		expect(problemsOf(document).join("\n")).toContain(`case ${patched.id}: patch repeats grant`);
	});

	test("the corpus content is pinned to its version: any edit must bump the version or this pin", () => {
		const text = readFileSync(CORPUS_PATH, "utf8");
		expect(corpus.document.version).toBe(1);
		expect(corpus.cases.length).toBe(CORPUS_V1_CASES);
		expect(createHash("sha256").update(text).digest("hex")).toBe(CORPUS_V1_SHA256);
	});

	test("rejects a document that is not a corpus at all", () => {
		expect(problemsOf({ suite: "other" }).length).toBeGreaterThan(0);
	});
});
