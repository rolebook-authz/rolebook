import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { VALUE_OPERATORS, validatedProbes } from "../prototypes/decision-contract/manifest.js";
import {
	applyEdits,
	classifyResults,
	type MutationResult,
	parseWorkerOutput,
	prepareIsolatedCopy,
	runMutation,
} from "../prototypes/decision-contract/mutation-harness.js";
import {
	FALSE_AS_UNKNOWN,
	type MutationDefinition,
	MUTATIONS,
} from "../prototypes/decision-contract/mutations.js";
import { MAX_COVERAGE } from "../prototypes/decision-contract/statements.js";
import { FIXTURES, loadManifest, readWire, REPO_ROOT } from "./decision-contract-helpers.js";

const options = { repoRoot: REPO_ROOT, fixtureDirectory: FIXTURES };
const manifest = loadManifest();
const vectorIds = new Set(manifest.vectors.map((vector) => vector.id));
const PROTOTYPE = join(REPO_ROOT, "packages/sharing-testkit/prototypes/decision-contract");

/** Core's value operators, read from its source (no export is added): the union and the table. */
function coreValueOperators(): { readonly union: string[]; readonly table: string[] } {
	const types = readFileSync(join(REPO_ROOT, "src/types.ts"), "utf8");
	const conditions = readFileSync(join(REPO_ROOT, "src/internal/conditions.ts"), "utf8");
	const unionText = /export type ValueOperator =([^;]*);/.exec(types)?.[1] ?? "";
	const tableText =
		/const VALUE_OPERATOR_DEFINITIONS[^{]*\{([\s\S]*?)\n\};/.exec(conditions)?.[1] ?? "";
	return {
		union: [...unionText.matchAll(/"(\w+)"/g)].map((match) => match[1] ?? "").sort(),
		table: [...tableText.matchAll(/^\t(\w+): \{/gm)].map((match) => match[1] ?? "").sort(),
	};
}

/** A MAX edit's entry name and whether it lowers the value, from its exact find/replace text. */
function limitEdit(mutation: MutationDefinition): { entry: string; lowers: boolean } | undefined {
	const [change] = mutation.edits;
	if (mutation.edits.length !== 1 || change?.file !== "src/internal/input.ts") return undefined;
	const before = /^(\w+): ([0-9_]+),$/.exec(change.find);
	const after = /^(\w+): ([0-9_]+),$/.exec(change.replace);
	if (before === null || after === null) return undefined;
	const number = (text: string | undefined) => Number((text ?? "").replace(/_/g, ""));
	return { entry: before[1] ?? "", lowers: number(after[2]) < number(before[2]) };
}

function sourceOf(file: string): string {
	return readFileSync(
		file === "decoder.ts" ? join(PROTOTYPE, file) : join(REPO_ROOT, file),
		"utf8",
	);
}

describe("ROLEBOOK-72 mutation harness (R27-R30, A6)", () => {
	test("the registry is well formed and every edit target exists exactly once", () => {
		const ids = MUTATIONS.map((mutation) => mutation.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const mutation of MUTATIONS) {
			expect(mutation.edits.length).toBeGreaterThan(0);
			expect(mutation.assertions.length).toBeGreaterThan(0);
			expect(mutation.reason.length).toBeGreaterThan(0);
			for (const assertion of mutation.assertions)
				expect([mutation.id, vectorIds.has(assertion)]).toEqual([mutation.id, true]);
			for (const change of mutation.edits) {
				expect([mutation.id, change.find.length > 0, change.find !== change.replace]).toEqual([
					mutation.id,
					true,
					true,
				]);
				const occurrences = sourceOf(change.file).split(change.find).length - 1;
				expect([mutation.id, change.file, occurrences]).toEqual([mutation.id, change.file, 1]);
			}
		}
		const families = new Set(MUTATIONS.map((mutation) => mutation.family));
		for (const family of [
			"deny/allow precedence",
			"unknown-as-allow",
			"code-point versus code-unit ordering",
			"ordering type guard",
			"object/array equality",
			"empty-string contains",
			"sizeEquals/string-limit counting",
			"operator result replaced by unknown",
			"observable-limit",
			"negative zero",
			"literal constraint",
			"decoder",
		])
			expect(families).toContain(family);
		const zero = MUTATIONS.filter((mutation) => mutation.family === "negative zero");
		expect(zero.map((mutation) => [mutation.id, mutation.expected])).toEqual([
			["negative-zero-normalization-only", "survives"],
			["negative-zero-equality-only", "survives"],
			["negative-zero-compound", "killed"],
		]);
		const compound = zero[2] as MutationDefinition;
		expect(compound.edits).toEqual([
			...(zero[0] as MutationDefinition).edits,
			...(zero[1] as MutationDefinition).edits,
		]);
		// R28: the prescribed equality, membership, contains, literal-constraint and decoder mutants
		// are registered by name, so deleting any of them fails here.
		const registered = new Set(ids);
		for (const id of [
			"array-equality-order-insensitive",
			"object-equality-key-order-sensitive",
			"array-equality-length",
			"object-equality-key-count",
			"contains-all-key-order-sensitive",
			"contains-all-array-order-insensitive",
			"not-equals-reference",
			"one-of-reference-membership",
			"none-of-reference-membership",
			"contains-array-false-as-unknown",
			"contains-string-false-as-unknown",
			"literal-constraint-oneof",
			"literal-constraint-noneof",
			"literal-constraint-containsall",
			"literal-constraint-sizeequals",
			"literal-constraint-startswith",
			"literal-constraint-endswith",
			"literal-constraint-lessthan",
			"literal-constraint-lessthanorequal",
			"literal-constraint-greaterthan",
			"literal-constraint-greaterthanorequal",
			"literal-constraint-exists",
			"decoder-duplicates",
			"decoder-bom",
			"decoder-trailing-tokens",
			"decoder-property-setter",
			"decoder-utf8-lenient",
			"decoder-depth-127",
			"decoder-depth-129",
			"decoder-depth-before-syntax",
			"decoder-class-order",
		])
			expect([id, registered.has(id)]).toEqual([id, true]);
	});

	test("R28: a result-to-unknown mutant exists for exactly Core's value operators, witnessed by false probes", () => {
		const core = coreValueOperators();
		expect(core.union.length).toBeGreaterThan(0);
		expect(core.table).toEqual(core.union);
		const operators = [...core.union, "exists"].sort();
		const declared: string[] = [...VALUE_OPERATORS].sort();
		expect(declared).toEqual(operators);
		const falseAsUnknown = MUTATIONS.filter((mutation) => mutation.family === FALSE_AS_UNKNOWN);
		expect(falseAsUnknown.every((mutation) => mutation.expected === "killed")).toBe(true);
		expect([...new Set(falseAsUnknown.map((mutation) => mutation.operator))].sort()).toEqual(
			operators,
		);
		// Each witness is the guarded deny of a structurally valid false probe of that operator: a
		// false-to-unknown change turns its ALLOWED into EXPLICIT_DENY.
		const falseDenies = new Map(
			validatedProbes(manifest, readWire)
				.filter(({ probe }) => probe.truth === "false")
				.map(({ probe, subject }) => [probe.guardedDeny, subject]),
		);
		for (const mutation of falseAsUnknown)
			for (const assertion of mutation.assertions)
				expect([mutation.id, assertion, falseDenies.get(assertion)]).toEqual([
					mutation.id,
					assertion,
					`op:${mutation.operator}`,
				]);
	});

	test("R24 / R28: every MAX row has limit mutants in the directions its status allows", () => {
		for (const row of MAX_COVERAGE) {
			const mine = MUTATIONS.flatMap((mutation) => {
				const change = limitEdit(mutation);
				return change?.entry === row.entry ? [{ ...change, expected: mutation.expected }] : [];
			});
			const has = (lowers: boolean, expected: string) =>
				mine.some((change) => change.lowers === lowers && change.expected === expected);
			const wanted =
				row.status === "observable"
					? [has(true, "killed"), has(false, "killed")]
					: row.status === "lower-bound-only"
						? [has(true, "killed"), has(false, "survives")]
						: [mine.length > 0 && mine.every((change) => change.expected === "survives"), true];
			expect([row.entry, row.status, ...wanted]).toEqual([row.entry, row.status, true, true]);
		}
		expect(limitEdit(MUTATIONS.find((m) => m.id === "decoder-bom") as MutationDefinition)).toBe(
			undefined,
		);
	});

	test("the unmodified copy passes every vector, then every registered mutant is killed or survives as declared", () => {
		const startedAt = performance.now();
		// R27: the isolated, unmodified source copy must agree on the whole corpus, not only on the
		// vectors that mutations name, so the pinned src/ (not dist/) is shown to pass.
		const everyVector = manifest.vectors.map((vector) => vector.id);
		const baseline = runMutation({ edits: [], assertions: everyVector }, options);
		expect(baseline).toEqual({ status: "survived" });
		const baselineMs = Math.round(performance.now() - startedAt);
		const outcomes = MUTATIONS.map((mutation) => {
			const result: MutationResult = runMutation(mutation, options);
			const status = result.status === "survived" ? "survives" : result.status;
			const detail =
				result.status === "harness_error"
					? result.reason
					: result.status === "incomplete"
						? `witnesses that missed it: ${result.agreeing.join(", ")}`
						: "";
			// A kill lists every named assertion: each witness detected the mutation by itself.
			const witnesses =
				result.status === "killed"
					? result.disagreements.map((line) => line.slice(0, line.indexOf(":")))
					: [];
			return { id: mutation.id, status, detail, witnesses };
		});
		expect(outcomes).toEqual(
			MUTATIONS.map((mutation) => ({
				id: mutation.id,
				status: mutation.expected,
				detail: "",
				witnesses: mutation.expected === "killed" ? [...mutation.assertions] : [],
			})),
		);
		const killedCount = outcomes.filter((outcome) => outcome.status === "killed").length;
		console.log(
			`decision-contract mutations: baseline over ${everyVector.length} vectors in ${baselineMs} ms, then ${MUTATIONS.length} mutants (${killedCount} killed, ${MUTATIONS.length - killedCount} declared survivors); total ${Math.round(performance.now() - startedAt)} ms`,
		);
	}, 900_000);

	test("a kill needs every named witness to disagree; a partial detection is never a kill", () => {
		const agree = (id: string) => ({ id, verdict: "agree" as const, detail: "" });
		const disagree = (id: string) => ({ id, verdict: "disagree" as const, detail: "code" });
		expect(classifyResults([disagree("a"), disagree("b")])).toEqual({
			status: "killed",
			disagreements: ["a: code", "b: code"],
		});
		expect(classifyResults([agree("a"), agree("b")])).toEqual({ status: "survived" });
		expect(classifyResults([disagree("a"), agree("b")])).toEqual({
			status: "incomplete",
			disagreements: ["a: code"],
			agreeing: ["b"],
		});
		expect(classifyResults([disagree("a"), { id: "b", verdict: "fault", detail: "boom" }])).toEqual(
			{ status: "harness_error", reason: "b: boom" },
		);
		// End to end: a real mutant named with one witness that detects it and one that cannot.
		const equals = MUTATIONS.find((m) => m.id === "equals-false-as-unknown") as MutationDefinition;
		const partial = runMutation(
			{ edits: equals.edits, assertions: ["op-eq-string-false-gd", "op-eq-string-true-gd"] },
			options,
		);
		expect(partial).toEqual({
			status: "incomplete",
			disagreements: [expect.stringContaining("op-eq-string-false-gd: ")],
			agreeing: ["op-eq-string-true-gd"],
		});
	}, 120_000);

	test("harness failures are reported distinctly, never as kills or passes", () => {
		const assertions = ["op-eq-string-true-ga"];
		const run = (
			edits: MutationDefinition["edits"],
			extra: Partial<typeof options> & { timeoutMs?: number; bunExecutable?: string } = {},
		) => runMutation({ edits, assertions }, { ...options, ...extra });
		const stale = run([
			{ file: "src/internal/input.ts", find: "this text is not in the source", replace: "" },
		]);
		expect(stale).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("occurs 0 times"),
		});
		const ambiguous = run([{ file: "src/internal/input.ts", find: "MAX.", replace: "MAX ." }]);
		expect(ambiguous).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("must be exactly once"),
		});
		// A missing or unreadable edit target, a no-op edit and a path outside the copy are harness
		// errors, never a kill and never an equivalent survivor.
		const missingFile = run([{ file: "src/internal/no-such-file.ts", find: "a", replace: "b" }]);
		expect(missingFile).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("could not be read or written"),
		});
		const directoryTarget = run([{ file: "src/internal", find: "a", replace: "b" }]);
		expect(directoryTarget).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("could not be read or written"),
		});
		const noOp = run([
			{
				file: "src/internal/input.ts",
				find: "export const MAX = {",
				replace: "export const MAX = {",
			},
		]);
		expect(noOp).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("does not change the source"),
		});
		const outside = run([{ file: "../outside.ts", find: "a", replace: "b" }]);
		expect(outside).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("outside the isolated copy"),
		});
		const noCopy = runMutation(
			{ edits: [], assertions },
			{ ...options, repoRoot: join(REPO_ROOT, "no-such-checkout") },
		);
		expect(noCopy).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("isolated copy failed"),
		});
		expect(runMutation({ edits: [], assertions: [] }, options)).toEqual({
			status: "harness_error",
			reason: "no named assertions to evaluate",
		});
		// A worker whose protocol line is malformed, even with an otherwise plausible verdict, is a
		// harness error at run level: the mutant prints a forged result line in place of the real one.
		const forge = (line: string) => [
			{
				file: "src/internal/input.ts",
				find: "export const MAX = {",
				replace: `const rolebook72Stringify = JSON.stringify;\nJSON.stringify = ((value: unknown, ...rest: unknown[]) => typeof value === "object" && value !== null && "results" in value ? ${JSON.stringify(line)} : (rolebook72Stringify as (...args: unknown[]) => string)(value, ...rest)) as typeof JSON.stringify;\nexport const MAX = {`,
			},
		];
		const bogus = run(
			forge('{"ok":true,"results":[{"id":"op-eq-string-true-ga","verdict":"bogus","detail":42}]}'),
		);
		expect(bogus).toEqual({
			status: "harness_error",
			reason: "worker result 0 has an invalid verdict",
		});
		const extraField = run(
			forge(
				'{"ok":true,"results":[{"id":"op-eq-string-true-ga","verdict":"disagree","detail":"x","extra":1}]}',
			),
		);
		expect(extraField).toEqual({
			status: "harness_error",
			reason: "worker result 0 must be exactly {id, verdict, detail}",
		});
		const forgedAgree = run(
			forge('{"ok":true,"results":[{"id":"op-eq-string-true-ga","verdict":"agree","detail":""}]}'),
		);
		expect(forgedAgree).toEqual({ status: "survived" });
		const invalidSpawn = run([], { bunExecutable: "bad\0path" });
		expect(invalidSpawn.status).toBe("harness_error");
		const broken = run([
			{
				file: "src/internal/input.ts",
				find: "export const MAX = {",
				replace: "export const MAX = {{",
			},
		]);
		expect(broken.status).toBe("harness_error");
		const crash = run([
			{
				file: "src/internal/input.ts",
				find: "export const MAX = {",
				replace: "process.exit(7);\nexport const MAX = {",
			},
		]);
		expect(crash).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("exited with 7"),
		});
		const fault = run([
			{
				file: "src/internal/conditions.ts",
				find: "const plan = leafPlans.get(node) ?? planLeaf(node);",
				replace: 'throw new Error("injected evaluator fault");',
			},
		]);
		expect(fault).toEqual({
			status: "harness_error",
			reason: expect.stringContaining("internal error"),
		});
		const hang = run(
			[
				{
					file: "src/internal/conditions.ts",
					find: "const plan = leafPlans.get(node) ?? planLeaf(node);",
					replace: "for (;;) {}",
				},
			],
			{ timeoutMs: 2_000 },
		);
		expect(hang.status).toBe("harness_error");
		const missing = run([], { bunExecutable: join(REPO_ROOT, "no-such-bun-binary") });
		expect(missing.status).toBe("harness_error");
		const unknownVector = runMutation({ edits: [], assertions: ["no-such-vector"] }, options);
		expect(unknownVector).toEqual({
			status: "harness_error",
			reason: "no-such-vector: unknown vector",
		});
	}, 120_000);

	test("worker output and edits are validated strictly", () => {
		expect(parseWorkerOutput("not json", ["a"])).toBe("worker output is not JSON");
		expect(parseWorkerOutput('{"ok":false}', ["a"])).toContain("worker reported no results");
		expect(parseWorkerOutput("[]", ["a"])).toContain("worker reported no results");
		expect(
			parseWorkerOutput('{"ok":true,"results":[{"id":"b","verdict":"agree","detail":""}]}', ["a"]),
		).toBe("worker results do not match the named assertions");
		expect(
			parseWorkerOutput(
				'noise\n{"ok":true,"results":[{"id":"a","verdict":"agree","detail":""}]}\n',
				["a"],
			),
		).toEqual([{ id: "a", verdict: "agree", detail: "" }]);
		const one = (result: string, top = '"ok":true,') =>
			parseWorkerOutput(`{${top}"results":[${result}]}`, ["a"]);
		const exact = "worker output must be exactly {ok: true, results}";
		expect(one('{"id":"a","verdict":"agree","detail":""}', "")).toBe(exact);
		expect(one('{"id":"a","verdict":"agree","detail":""}', '"ok":false,')).toBe(exact);
		expect(one('{"id":"a","verdict":"agree","detail":""}', '"ok":true,"extra":1,')).toBe(exact);
		expect(one('{"id":"a","verdict":"bogus","detail":42}')).toBe(
			"worker result 0 has an invalid verdict",
		);
		expect(one('{"id":"a","verdict":"toString","detail":""}')).toBe(
			"worker result 0 has an invalid verdict",
		);
		expect(one('{"id":"a","verdict":1,"detail":""}')).toBe(
			"worker result 0 has an invalid verdict",
		);
		expect(one('{"id":"a","verdict":"disagree","detail":42}')).toBe(
			"worker result 0 has a non-string detail",
		);
		expect(one('{"id":"a","verdict":"disagree","detail":"x","more":1}')).toBe(
			"worker result 0 must be exactly {id, verdict, detail}",
		);
		expect(one('{"id":"a","verdict":"disagree"}')).toBe(
			"worker result 0 must be exactly {id, verdict, detail}",
		);
		expect(one('["a","agree",""]')).toBe("worker result 0 must be exactly {id, verdict, detail}");
		expect(one("null")).toBe("worker result 0 must be exactly {id, verdict, detail}");
		expect(parseWorkerOutput('{"ok":true,"results":[]}', ["a"])).toBe(
			"worker results do not match the named assertions",
		);
		expect(
			parseWorkerOutput(
				'{"ok":true,"results":[{"id":"b","verdict":"agree","detail":""},{"id":"a","verdict":"agree","detail":""}]}',
				["a", "b"],
			),
		).toBe("worker results do not match the named assertions");
		expect(
			parseWorkerOutput('{"ok":true,"results":[{"id":"a","verdict":"disagree","detail":"code"}]}', [
				"a",
			]),
		).toEqual([{ id: "a", verdict: "disagree", detail: "code" }]);
		const directory = prepareIsolatedCopy(REPO_ROOT);
		try {
			expect(applyEdits(directory, [])).toBeUndefined();
			expect(applyEdits(directory, [{ file: "decoder.ts", find: "", replace: "x" }])).toBe(
				"edit target in decoder.ts is empty",
			);
			expect(applyEdits(directory, [{ file: "", find: "a", replace: "b" }])).toBe(
				"edit target  is outside the isolated copy",
			);
			expect(
				applyEdits(directory, [
					{ file: join(directory, "..", "elsewhere.ts"), find: "a", replace: "b" },
				]),
			).toContain("outside the isolated copy");
			expect(
				applyEdits(directory, [
					{ file: "decoder.ts", find: "fatal: true", replace: "fatal: false" },
				]),
			).toBeUndefined();
			expect(readFileSync(join(directory, "decoder.ts"), "utf8")).toContain("fatal: false");
			// The repository copy is untouched.
			expect(sourceOf("decoder.ts")).toContain("fatal: true");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
