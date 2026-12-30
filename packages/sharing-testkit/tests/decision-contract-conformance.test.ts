import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	canonicalPolicyJson,
	createAuthorizer,
	type DecisionCode,
	PolicyError,
} from "@rolebook/core";
import {
	DECISION_CONTRACT_ID,
	decodeContractBytes,
	MAX_WIRE_BYTES,
	MAX_WIRE_DEPTH,
	WIRE_REJECTION_CLASSES,
} from "../prototypes/decision-contract/decoder.js";
import {
	CONTRACT_FEATURES,
	type ContractFeature,
	ContractHarnessError,
	DECISION_CODE_ALLOWED,
	type DecisionCoreApi,
	evaluateContractBytes,
	projectDecision,
	requestWithResource,
	sha256Hex,
} from "../prototypes/decision-contract/evaluate.js";
import {
	buildCorpus,
	CORE_SOURCE_FILES,
	corePins,
	corpusFiles,
	formatJson,
	LEGACY_RUNNER_FILES,
	LEGACY_SUITE_PATH,
	pinDifferences,
} from "../prototypes/decision-contract/generate.js";
import {
	baseFeature,
	type CheckEnvelope,
	compareOutcome,
	CORE_PACKAGE,
	type CorpusManifest,
	decodeProbePair,
	type Expectation,
	featureAndTagErrors,
	LOGICAL_FORMS,
	MAX_VECTOR_ID_LENGTH,
	PROBE_TRUTHS,
	probeCoverage,
	type ProbeTruth,
	probeSubject,
	runVector,
	sameDecodedValue,
	sameMatched,
	STATEMENT_ID_PATTERN,
	TAG_PATTERN,
	validateManifestReferences,
	validateManifestShape,
	validateStatements,
	VALUE_OPERATORS,
	type VectorEntry,
	VECTOR_ID_PATTERN,
} from "../prototypes/decision-contract/manifest.js";
import {
	JSON_TYPES,
	jsonType,
	LITERAL_ACCEPTS,
	literalCells,
	literalGaps,
	locateFact,
	matrixGaps,
	matrixTruth,
	OPERAND_OPERATORS,
	type OperatorCell,
	operatorCells,
	TYPE_MATRIX,
} from "../prototypes/decision-contract/matrix.js";
import { STATEMENT_SOURCES } from "../prototypes/decision-contract/statements.js";
import {
	bytesOf,
	jsonText,
	literalWithNodes,
	raw,
	spliceBytes,
} from "../prototypes/decision-contract/vectors.js";
import {
	evaluatePreflightedSuite,
	parseFixtureSuiteBytes,
	preflightFixtureSuite,
	sha256HexBytes,
} from "../src/core-decision-fixtures.js";
import {
	FIXTURES,
	loadManifest,
	readJson,
	readWire,
	REPO_ROOT,
	sameJsonValue,
} from "./decision-contract-helpers.js";

// The corpus holds several 1 MiB inputs and 4,096-rule policies; allow for slow CI hosts.
setDefaultTimeout(120_000);

const CORE: DecisionCoreApi = { createAuthorizer, canonicalPolicyJson, PolicyError };
const ALL_FEATURES: ReadonlySet<ContractFeature> = new Set(CONTRACT_FEATURES);
const manifestRaw = readJson(join(FIXTURES, "manifest.json"));
const statementsRaw = readJson(join(FIXTURES, "statements.json"));
const manifest = loadManifest();
const vectorById = new Map(manifest.vectors.map((vector) => [vector.id, vector]));
const linkIds = new Set([
	...manifest.vectors.map((v) => v.id),
	...manifest.probes.map((p) => p.id),
]);
const statementIds = new Set(STATEMENT_SOURCES.map((source) => source.id));
const encoder = new TextEncoder();

function vector(id: string): VectorEntry {
	const found = vectorById.get(id);
	if (found === undefined) throw new Error(`missing vector ${id}`);
	return found;
}

function wireOf(id: string): Uint8Array {
	const bytes = readWire(id);
	if (bytes === undefined) throw new Error(`missing ${id}.wire`);
	return bytes;
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function shapeErrors(edit: (raw: Record<string, any>) => void): string[] {
	const copy = clone(manifestRaw) as Record<string, any>;
	edit(copy);
	return validateManifestShape(copy);
}

function referenceErrors(edit: (copy: CorpusManifest) => CorpusManifest): string[] {
	return validateManifestReferences(edit(clone(manifest)), { statementIds, readWire });
}

describe("ROLEBOOK-72 decision contract v1: real-Core self-conformance", () => {
	test("A2: the manifest, statement index and byte digests validate", () => {
		expect(validateManifestShape(manifestRaw)).toEqual([]);
		expect(validateStatements(statementsRaw, linkIds)).toEqual([]);
		expect(validateManifestReferences(manifest, { statementIds, readWire })).toEqual([]);
		expect(manifest.contract).toBe(DECISION_CONTRACT_ID);
		expect(manifest.features).toEqual(["decision", "matched", "canonical"]);
		const files = readdirSync(FIXTURES).sort();
		const expected = [
			".gitattributes",
			"manifest.json",
			"manifest.schema.json",
			"statements.json",
			...manifest.vectors.map((entry) => `${entry.id}.wire`),
		].sort();
		expect(files).toEqual(expected);
	});

	test("A1: every vector agrees with the pinned real Core, and no internal error is reported", () => {
		const startedAt = performance.now();
		const failures: string[] = [];
		const tally: Record<string, number> = {};
		for (const entry of manifest.vectors) {
			try {
				const verdict = runVector(CORE, entry, wireOf(entry.id), ALL_FEATURES);
				tally[entry.expect.outcome] = (tally[entry.expect.outcome] ?? 0) + 1;
				if (verdict.status !== "agree") failures.push(`${entry.id}: ${JSON.stringify(verdict)}`);
				else if (verdict.unsupported.length > 0) failures.push(`${entry.id}: unsupported`);
			} catch (error) {
				failures.push(`${entry.id}: harness error ${(error as Error).message}`);
			}
		}
		expect(failures).toEqual([]);
		console.log(
			`decision-contract v1: ${manifest.vectors.length} vectors (${JSON.stringify(tally)}), ${manifest.probes.length} probes in ${Math.round(performance.now() - startedAt)} ms`,
		);
	});

	test("A4: a decision-only implementation refuses canonical vectors and does not claim matched", () => {
		const decisionOnly: ReadonlySet<ContractFeature> = new Set(["decision"]);
		const statuses = new Map<string, number>();
		for (const entry of manifest.vectors) {
			const verdict = runVector(CORE, entry, wireOf(entry.id), decisionOnly);
			const key =
				verdict.status === "agree"
					? `agree${verdict.unsupported.length > 0 ? "-without-matched" : ""}`
					: verdict.status === "unsupported"
						? `unsupported-${verdict.feature}`
						: "disagree";
			statuses.set(key, (statuses.get(key) ?? 0) + 1);
		}
		const canonicalVectors = manifest.vectors.filter((v) => baseFeature(v) === "canonical");
		const matchedVectors = manifest.vectors.filter((v) => v.requiredFeatures.includes("matched"));
		expect(statuses.get("disagree")).toBeUndefined();
		expect(statuses.get("unsupported-canonical")).toBe(canonicalVectors.length);
		expect(statuses.get("agree-without-matched")).toBe(matchedVectors.length);
		const none: ReadonlySet<ContractFeature> = new Set();
		expect(runVector(CORE, vector("dp-allow"), wireOf("dp-allow"), none)).toEqual({
			status: "unsupported",
			feature: "decision",
		});
		expect(runVector(CORE, vector("w-enc-bom"), wireOf("w-enc-bom"), none).status).toBe("agree");
	});

	test("A3: required coverage is present (R23)", () => {
		const decisions = manifest.vectors.flatMap((v) =>
			v.expect.outcome === "decision" ? [v.expect.code] : [],
		);
		for (const code of Object.keys(DECISION_CODE_ALLOWED))
			expect(decisions).toContain(code as DecisionCode);
		const classes = manifest.vectors.flatMap((v) =>
			v.expect.outcome === "wire_rejected" ? [v.expect.class] : [],
		);
		for (const rejectionClass of WIRE_REJECTION_CLASSES) expect(classes).toContain(rejectionClass);
		// Every value operator and logical form is probed for each truth value it can take. Credit comes
		// only from structurally valid R22 pairs (decoded from their bytes), never from tags.
		const truths = probeCoverage(manifest, readWire);
		expect(
			[...truths.keys()].every((key) => key.startsWith("op:") || key.startsWith("logic:")),
		).toBe(true);
		const allTruths: ProbeTruth[] = ["false", "true", "unknown"];
		for (const operator of VALUE_OPERATORS) {
			const expected: ProbeTruth[] = operator === "exists" ? ["false", "true"] : allTruths;
			const seen = [...(truths.get(`op:${operator}`) ?? [])].sort();
			expect({ operator, seen }).toEqual({ operator, seen: expected });
		}
		for (const form of LOGICAL_FORMS) {
			const seen = [...(truths.get(`logic:${form}`) ?? [])].sort();
			expect({ form, seen }).toEqual({ form, seen: allTruths });
		}
		// R15 / R23: the explicit operator x actual-type x resolved-operand-type matrix, the
		// missing-value cells and the literal compile matrix are each fully covered, cell by cell,
		// from decoded probe pairs and inputs (see the matrix test below for the failure cases).
		expect(matrixGaps(operatorCells(manifest, readWire))).toEqual([]);
		expect(literalGaps(literalCells(manifest, readWire))).toEqual([]);
		// Every literal-constrained operator also has a named compile-time rejection vector.
		const rejects = new Set(
			manifest.vectors.flatMap((v) => v.tags.filter((t) => t.startsWith("rejects:"))),
		);
		for (const operator of [
			"oneof",
			"noneof",
			"containsall",
			"sizeequals",
			"startswith",
			"endswith",
			"lessthan",
			"greaterthan",
			"lessthanorequal",
			"greaterthanorequal",
			"exists",
		])
			expect(rejects).toContain(`rejects:${operator}`);
		expect(vectorById.has("pc-literal-greaterthanorequal-object")).toBe(true);
		// Settling cases (R7) and field-specific boundaries (R23).
		for (const tag of [
			"unsafe-integer",
			"overflow",
			"underflow",
			"negative-zero",
			"lone-surrogate",
			"unsafe-key",
			"inner-member",
		])
			expect(manifest.vectors.some((v) => v.tags.includes(`settling:${tag}`))).toBe(true);
		const overflowOutcomes = new Set(
			manifest.vectors
				.filter((v) => v.tags.includes("settling:overflow"))
				.map((v) => (v.expect.outcome === "decision" ? v.expect.code : v.expect.outcome)),
		);
		expect([...overflowOutcomes].sort()).toEqual([
			"INVALID_ASSIGNMENT",
			"INVALID_REQUEST",
			"INVALID_SUBJECT",
			"RESOURCE_MISMATCH",
			"policy_rejected",
		]);
		for (const id of [
			"op-size-512-units-ga",
			"lim-string-513-context",
			"lim-string-514-context",
			"lim-id-128",
			"lim-id-129",
			"lim-id-130",
			"lim-permission-257",
			"op-size-code-units-ga",
			"op-eq-negative-zero-fact-ga",
			"op-lt-negative-zero-gd",
			"c-negative-zero",
			"w-size-exact",
			"w-size-one-past",
			"w-depth-exact",
			"w-depth-one-past",
			"w-syn-after-depth",
			"w-duplicate-then-depth",
		])
			expect(vectorById.has(id)).toBe(true);
		const matched = manifest.vectors.filter(
			(v) => v.expect.outcome === "decision" && v.expect.matched,
		);
		expect(
			matched.some((v) => v.expect.outcome === "decision" && v.expect.matched?.via !== undefined),
		).toBe(true);
		expect(
			manifest.vectors.filter((v) => v.tags.includes("precedence:core")).length,
		).toBeGreaterThanOrEqual(10);
		// W4: the deepest valid policy plus its envelope fits the depth budget.
		const deepest = decodeContractBytes(wireOf("w-depth-deepest-core"));
		expect(deepest.ok && deepest.depth).toBe(56);
	});

	test("C9: subject and resource envelopes allow 16 fact segments and refuse the next", () => {
		for (const [root, code] of [
			["subject", "INVALID_SUBJECT"],
			["resource", "RESOURCE_MISMATCH"],
		] as const) {
			const bytes = wireOf(`lim-depth-${root}-17`);
			expect(evaluateContractBytes(CORE, bytes)).toMatchObject({
				outcome: "decision",
				allowed: true,
				code: "ALLOWED",
			});
			// The committed depth-17 inputs include the attributes wrapper.
			const input = JSON.parse(new TextDecoder().decode(bytes)) as {
				binding: { subject: { attributes: unknown } };
				resource: { attributes: unknown };
			};
			const target = root === "subject" ? input.binding.subject : input.resource;
			target.attributes = { a: target.attributes };
			expect(evaluateContractBytes(CORE, encoder.encode(JSON.stringify(input)))).toEqual({
				outcome: "decision",
				allowed: false,
				code,
				matched: null,
			});
		}
	});

	test("A3: one reasoned row per MAX entry, matching the source (R24); statement evidence re-derived", () => {
		const source = readFileSync(join(REPO_ROOT, "src/internal/input.ts"), "utf8");
		const block = /export const MAX = \{([\s\S]*?)\} as const;/.exec(source)?.[1] ?? "";
		const entries = [...block.matchAll(/^\t(\w+): ([0-9_]+),$/gm)].map(
			(match): [string, number] => [match[1] ?? "", Number((match[2] ?? "").replace(/_/g, ""))],
		);
		const statements = statementsRaw as { maxCoverage: { entry: string; value: number }[] };
		expect(entries.length).toBeGreaterThan(0);
		expect(statements.maxCoverage.map((row) => [row.entry, row.value])).toEqual(entries);
		for (const statement of STATEMENT_SOURCES) {
			const evidence = statement.evidence;
			if (!("file" in evidence)) continue;
			const text = readFileSync(join(REPO_ROOT, evidence.file), "utf8");
			expect([statement.id, text.includes(evidence.symbol)]).toEqual([statement.id, true]);
		}
		const categories = new Set(STATEMENT_SOURCES.map((s) => s.category));
		expect([...categories].sort()).toEqual(["C", "H", "W"]);
	});

	test("the committed corpus is exactly what the authored sources generate; pins are unchanged", () => {
		const corpus = buildCorpus({ repoRoot: REPO_ROOT, existing: manifestRaw });
		expect(sameJsonValue(JSON.parse(JSON.stringify(corpus.manifest)), manifestRaw)).toBe(true);
		expect(sameJsonValue(JSON.parse(JSON.stringify(corpus.statements)), statementsRaw)).toBe(true);
		for (const [name, bytes] of corpusFiles(corpus)) {
			if (!name.endsWith(".wire")) continue;
			expect([name, Buffer.from(bytes).equals(readFileSync(join(FIXTURES, name)))]).toEqual([
				name,
				true,
			]);
		}
		expect(corePins(REPO_ROOT).digest).toBe(manifest.core.sourceDigest);
		expect(manifest.core.sourceFiles.map((file) => file.path)).toEqual([...CORE_SOURCE_FILES]);
		expect(manifest.core.implementationBase).toBe("52917a2a6a56ea85287ec103eceb054a25f29f54");
		const changed = clone(manifestRaw) as {
			core: { sourceDigest: string };
			legacy: { suite: { sha256: string } };
		};
		changed.core.sourceDigest = "0".repeat(64);
		changed.legacy.suite.sha256 = "0".repeat(64);
		expect(() => buildCorpus({ repoRoot: REPO_ROOT, existing: changed })).toThrow(/--refresh-pins/);
		expect(
			buildCorpus({ repoRoot: REPO_ROOT, existing: changed, refreshPins: true }).manifest.vectors
				.length,
		).toBe(manifest.vectors.length);
		expect(pinDifferences(changed, corpus.manifest)).toHaveLength(2);
		expect(pinDifferences(null, corpus.manifest)).toEqual([]);
		// Generation never runs Core: no runtime import of @rolebook/core or src/ anywhere in the prototype.
		const prototypeDirectory = join(
			REPO_ROOT,
			"packages/sharing-testkit/prototypes/decision-contract",
		);
		for (const file of [
			"decoder.ts",
			"evaluate.ts",
			"manifest.ts",
			"matrix.ts",
			"statements.ts",
			"vectors.ts",
			"generate.ts",
		]) {
			const text = readFileSync(join(prototypeDirectory, file), "utf8");
			expect([file, /^import (?!type )[^;]*from "@rolebook\/core"/m.test(text)]).toEqual([
				file,
				false,
			]);
			expect([file, /from "[./]*src\//.test(text)]).toEqual([file, false]);
		}
	});

	test("A7: the decoder and harness are test-only and unreachable from the package entry points", () => {
		const packageDirectory = join(REPO_ROOT, "packages/sharing-testkit");
		const packageJson = readJson(join(packageDirectory, "package.json")) as {
			exports: Record<string, unknown>;
			files: string[];
		};
		expect(Object.keys(packageJson.exports)).toEqual([".", "./mandate-requests"]);
		expect(
			packageJson.files.some((entry) => entry.includes("prototypes") || entry.includes("fixtures")),
		).toBe(false);
		const buildConfig = readJson(join(packageDirectory, "tsconfig.json")) as { include: string[] };
		expect(buildConfig.include).toEqual(["src/**/*.ts"]);
		for (const file of readdirSync(join(packageDirectory, "src"), {
			recursive: true,
		}) as string[]) {
			if (!file.endsWith(".ts")) continue;
			const text = readFileSync(join(packageDirectory, "src", file), "utf8");
			expect([file, text.includes("prototypes/")]).toEqual([file, false]);
		}
	});

	test("the formatter mirrors the repository layout and the input builders are exact", () => {
		expect(formatJson({ a: [], b: {}, c: ["x", 1, null], d: [{ e: true }], f: "g" })).toBe(
			'{\n\t"a": [],\n\t"b": {},\n\t"c": ["x", 1, null],\n\t"d": [\n\t\t{\n\t\t\t"e": true\n\t\t}\n\t],\n\t"f": "g"\n}\n',
		);
		const long = Array.from({ length: 30 }, (_unused, index) => `item-${index}`);
		expect(formatJson({ long })).toContain('\t"long": [\n\t\t"item-0",\n');
		expect(literalWithNodes(1)).toBe(0);
		expect(jsonText({ n: raw("-0") })).toBe('{"n":-0}');
		expect(() => jsonText({ n: "@@raw:99999@@" })).toThrow(/unknown raw marker/);
		expect(bytesOf("a", [0xff])).toEqual(Uint8Array.from([0x61, 0xff]));
		expect(() => spliceBytes("abc", "zz", [])).toThrow(/not found/);
	});

	test("A1 / R9: the legacy runner still passes, its bytes are pinned, and all 17 cases agree when projected", () => {
		const legacyBytes = readFileSync(join(REPO_ROOT, LEGACY_SUITE_PATH));
		expect(sha256HexBytes(legacyBytes)).toBe(manifest.legacy.suite.sha256);
		expect(manifest.legacy.runner.map((file) => file.path)).toEqual([...LEGACY_RUNNER_FILES]);
		for (const file of manifest.legacy.runner)
			expect([file.path, sha256Hex(readFileSync(join(REPO_ROOT, file.path)))]).toEqual([
				file.path,
				file.sha256,
			]);
		const parsed = parseFixtureSuiteBytes(legacyBytes);
		const report = evaluatePreflightedSuite(preflightFixtureSuite(parsed), {
			suiteDigest: sha256HexBytes(legacyBytes),
			metadata: { coreVersion: manifest.core.version, sourceRevision: null, sourceDirty: null },
		});
		expect(report.status).toBe("passed");
		expect(report.counts.total).toBe(17);
		expect(manifest.legacy.suite.cases).toBe(17);
		const root = parsed.root as {
			policies: { id: string; policy: Record<string, unknown> }[];
			cases: {
				id: string;
				policyId: string;
				binding: Record<string, unknown>;
				resource: Record<string, unknown>;
				request: Record<string, unknown>;
				expect: { allowed: boolean; code: string };
			}[];
		};
		const results = root.cases.map((legacyCase) => {
			const policy = root.policies.find((entry) => entry.id === legacyCase.policyId)?.policy;
			// Test-time adapter: trustedResource() defaulted attributes to {}; the contract never does.
			const resource = {
				ref: legacyCase.resource.ref,
				ancestors: legacyCase.resource.ancestors,
				attributes: Object.hasOwn(legacyCase.resource, "attributes")
					? legacyCase.resource.attributes
					: {},
			};
			const envelope = {
				contract: DECISION_CONTRACT_ID,
				policy,
				binding: legacyCase.binding,
				resource,
				request: legacyCase.request,
			};
			const input = encoder.encode(JSON.stringify(envelope));
			const decoded = decodeContractBytes(input);
			const preserved =
				decoded.ok &&
				decoded.envelope.kind === "check" &&
				sameJsonValue(decoded.envelope.binding, legacyCase.binding) &&
				sameJsonValue(decoded.envelope.request, legacyCase.request) &&
				sameJsonValue(decoded.envelope.policy, policy);
			const outcome = evaluateContractBytes(CORE, input);
			return {
				id: legacyCase.id,
				preserved,
				actual:
					outcome.outcome === "decision"
						? { allowed: outcome.allowed, code: outcome.code }
						: outcome,
				expected: legacyCase.expect,
			};
		});
		expect(results).toHaveLength(17);
		for (const result of results)
			expect(result as unknown).toEqual({ ...result, preserved: true, actual: result.expected });
	});

	test("W19: internal errors, foreign throws and malformed results fail the run instead of passing", () => {
		class FakePolicyError extends Error {}
		const checkInput = wireOf("w-admit-baseline");
		const policyInput = wireOf("c-basic");
		const stub = (check: (report: (error: unknown) => void) => unknown, create?: () => never) =>
			({
				createAuthorizer: (
					_policy: unknown,
					options: { onInternalError: (error: unknown) => void },
				) => {
					if (create) create();
					return { bind: () => ({ check: () => check(options.onInternalError) }) };
				},
				canonicalPolicyJson: () => "{}",
				PolicyError: FakePolicyError,
			}) as unknown as DecisionCoreApi;
		const reporting = stub((report) => {
			report(new Error("evaluator fault"));
			return { allowed: false, code: "INVALID_REQUEST" };
		});
		expect(() => evaluateContractBytes(reporting, checkInput)).toThrow(ContractHarnessError);
		expect(
			evaluateContractBytes(
				stub(
					() => null,
					() => {
						throw new FakePolicyError("bad");
					},
				),
				checkInput,
			),
		).toEqual({ outcome: "policy_rejected" });
		expect(() =>
			evaluateContractBytes(
				stub(
					() => null,
					() => {
						throw new TypeError("crash");
					},
				),
				checkInput,
			),
		).toThrow(/non-policy error/);
		expect(() =>
			evaluateContractBytes(
				stub(() => {
					throw "boom";
				}),
				checkInput,
			),
		).toThrow(/bind\/check: boom/);
		for (const malformed of [
			null,
			{ allowed: true, code: "EXPLICIT_DENY" },
			{ allowed: false, code: "NOPE" },
			{ allowed: "no", code: "NOT_GRANTED" },
		])
			expect(() =>
				evaluateContractBytes(
					stub(() => malformed),
					checkInput,
				),
			).toThrow(ContractHarnessError);
		const matched = (value: unknown) =>
			projectDecision({ allowed: true, code: "ALLOWED", matched: value });
		expect(() => matched({ effect: "maybe", role: "r", permission: "p" })).toThrow(/matched rule/);
		expect(() =>
			matched({ effect: "allow", role: "r", permission: "p", via: { type: 1 } }),
		).toThrow(/matched principal/);
		expect(
			matched({ effect: "deny", role: "r", permission: "p", via: { type: "team", id: "t" } }),
		).toEqual({
			outcome: "decision",
			allowed: true,
			code: "ALLOWED",
			matched: { effect: "deny", role: "r", permission: "p", via: { type: "team", id: "t" } },
		});
		const canonicalStub = (result: () => unknown) =>
			({
				createAuthorizer,
				canonicalPolicyJson: result,
				PolicyError: FakePolicyError,
			}) as unknown as DecisionCoreApi;
		expect(() =>
			evaluateContractBytes(
				canonicalStub(() => 5),
				policyInput,
			),
		).toThrow(/canonical output/);
		expect(() =>
			evaluateContractBytes(
				canonicalStub(() => "\ud800"),
				policyInput,
			),
		).toThrow(/canonical output/);
		expect(
			evaluateContractBytes(
				canonicalStub(() => {
					throw new FakePolicyError("x");
				}),
				policyInput,
			),
		).toEqual({ outcome: "policy_rejected" });
		expect(() =>
			evaluateContractBytes(
				canonicalStub(() => {
					throw new Error("x");
				}),
				policyInput,
			),
		).toThrow(/non-policy error: Error: x/);
		const request = requestWithResource({ permission: "doc:read" }, { ref: {} });
		expect(Object.keys(request)).toEqual(["permission", "resource"]);
	});

	test("comparison reports every mismatch and never approximates", () => {
		const decision = (code: DecisionCode): Expectation => ({
			outcome: "decision",
			allowed: code === "ALLOWED",
			code,
		});
		const actual = { outcome: "decision", allowed: true, code: "ALLOWED", matched: null } as const;
		expect(compareOutcome(decision("ALLOWED"), actual, ALL_FEATURES)).toEqual({
			status: "agree",
			unsupported: [],
		});
		expect(compareOutcome(decision("NOT_GRANTED"), actual, ALL_FEATURES)).toEqual({
			status: "disagree",
			mismatches: ["allowed", "code ALLOWED != NOT_GRANTED"],
		});
		const withMatch: Expectation = {
			outcome: "decision",
			allowed: true,
			code: "ALLOWED",
			matched: { effect: "allow", role: "r", permission: "p" },
		};
		expect(compareOutcome(withMatch, actual, ALL_FEATURES)).toEqual({
			status: "disagree",
			mismatches: ["matched"],
		});
		expect(compareOutcome(withMatch, actual, new Set(["decision"]))).toEqual({
			status: "agree",
			unsupported: ["matched"],
		});
		expect(compareOutcome({ outcome: "policy_rejected" }, actual, ALL_FEATURES).status).toBe(
			"disagree",
		);
		expect(
			compareOutcome(
				{ outcome: "wire_rejected", class: "syntax" },
				{ outcome: "wire_rejected", class: "encoding" },
				ALL_FEATURES,
			),
		).toEqual({ status: "disagree", mismatches: ["class encoding != syntax"] });
		expect(
			compareOutcome(
				{ outcome: "canonical", json: "a", sha256: "b" },
				{ outcome: "canonical", json: "c", sha256: "d" },
				ALL_FEATURES,
			),
		).toEqual({ status: "disagree", mismatches: ["canonical json", "canonical sha256"] });
		expect(
			compareOutcome({ outcome: "policy_rejected" }, { outcome: "policy_rejected" }, ALL_FEATURES),
		).toEqual({ status: "agree", unsupported: [] });
	});

	test("A2: malformed manifests are rejected field by field", () => {
		const has = (errors: string[], fragment: string) =>
			expect(errors.join("\n")).toContain(fragment);
		has(validateManifestShape([]), "manifest: must be an object");
		has(
			shapeErrors((m) => {
				m.extra = 1;
			}),
			"unknown field(s) extra",
		);
		has(
			shapeErrors((m) => {
				delete m.probes;
			}),
			"missing field(s) probes",
		);
		has(
			shapeErrors((m) => {
				m.format = "x";
				m.corpusVersion = 2;
				m.contract = "";
			}),
			"manifest.corpusVersion",
		);
		has(
			shapeErrors((m) => {
				m.profile.classOrder = ["syntax"];
				m.profile.maxBytes = "x";
				m.profile.maxDepth = 1.5;
			}),
			"W6 order",
		);
		has(
			shapeErrors((m) => {
				m.core.implementationBase = "abc";
				m.core.sourceFiles = {};
			}),
			"manifest.core.sourceFiles: array",
		);
		has(
			shapeErrors((m) => {
				m.core.sourceFiles[0].sha256 = "nope";
			}),
			"sourceFiles[0].sha256",
		);
		has(
			shapeErrors((m) => {
				m.legacy.runner = "x";
				m.legacy.suite = { path: "p", sha256: "0".repeat(64) };
			}),
			"missing field(s) cases",
		);
		has(
			shapeErrors((m) => {
				m.features = ["decision", "teleport"];
			}),
			"unknown feature",
		);
		has(
			shapeErrors((m) => {
				m.features = ["decision", "decision"];
			}),
			"duplicate entries",
		);
		has(
			shapeErrors((m) => {
				m.vectors = {};
				m.probes = {};
			}),
			"manifest.probes: array",
		);
		const first = (edit: (vector: Record<string, any>) => void) =>
			shapeErrors((m) => edit(m.vectors[0]));
		has(
			first((v) => {
				v.alternative = {};
			}),
			"unknown field(s) alternative",
		);
		has(
			shapeErrors((m) => {
				m.vectors[1].id = m.vectors[0].id;
			}),
			"duplicate id",
		);
		has(
			first((v) => {
				v.id = "Bad_ID";
			}),
			".id: invalid string",
		);
		has(
			first((v) => {
				v.id = "a".repeat(97);
			}),
			".id: too long",
		);
		has(
			first((v) => {
				v.statements = [];
				v.claim = "";
				v.tags = ["NoNamespace"];
			}),
			"statements: at least one",
		);
		has(
			first((v) => {
				v.requiredFeatures = ["x"];
			}),
			"requiredFeatures: unknown feature",
		);
		has(
			first((v) => {
				v.expect = "ALLOWED";
			}),
			"expect: must be an object",
		);
		has(
			first((v) => {
				v.expect = { outcome: "maybe" };
			}),
			"unknown outcome",
		);
		has(
			first((v) => {
				v.expect = { outcome: "wire_rejected", class: "huge" };
			}),
			"unknown wire rejection class",
		);
		has(
			first((v) => {
				v.expect = { outcome: "wire_rejected" };
			}),
			"missing field(s) class",
		);
		has(
			first((v) => {
				v.expect = { outcome: "policy_rejected", issue: "MALFORMED_RULE" };
			}),
			"unknown field(s) issue",
		);
		has(
			first((v) => {
				v.expect = { outcome: "decision", allowed: true, code: "NOT_GRANTED" };
			}),
			"invalid allowed/code pair",
		);
		// The schema enum refuses a non-string code; String() coercion must not accept it.
		has(
			first((v) => {
				v.expect = { outcome: "decision", allowed: true, code: ["ALLOWED"] };
			}),
			"invalid allowed/code pair",
		);
		has(
			first((v) => {
				v.expect = { outcome: "decision", allowed: true };
			}),
			"missing field(s) code",
		);
		has(
			first((v) => {
				v.expect = {
					outcome: "decision",
					allowed: true,
					code: "ALLOWED",
					matched: { effect: "x", role: "", permission: "p", via: { type: "t" } },
				};
			}),
			".matched.via: missing field(s) id",
		);
		has(
			first((v) => {
				v.expect = {
					outcome: "decision",
					allowed: true,
					code: "ALLOWED",
					matched: { effect: "allow" },
				};
			}),
			"missing field(s) role, permission",
		);
		has(
			first((v) => {
				v.expect = { outcome: "canonical", json: "{}", sha256: "0".repeat(64) };
			}),
			"SHA-256 of the canonical",
		);
		has(
			first((v) => {
				v.expect = { outcome: "canonical", json: "", sha256: "0" };
			}),
			".json: invalid string",
		);
		has(
			first((v) => {
				v.expect = { outcome: "canonical" };
			}),
			"missing field(s) json, sha256",
		);
		has(
			shapeErrors((m) => {
				m.probes[0].truth = "maybe";
				m.probes[1].id = m.vectors[0].id;
				m.probes[2] = 7;
			}),
			"truth: invalid",
		);
		has(
			shapeErrors((m) => {
				m.probes[0].id = "BAD";
			}),
			"manifest.probes[0].id",
		);
		// An own __proto__ member (JSON.parse defines it; assignment cannot) is an unknown field,
		// both at the top level and inside an entry.
		const ownProto = (json: string) => `{"__proto__":{"format":"x"},${json.slice(1)}`;
		const topLevel = JSON.parse(ownProto(JSON.stringify(manifestRaw))) as Record<string, unknown>;
		expect(Object.hasOwn(topLevel, "__proto__")).toBe(true);
		expect(validateManifestShape(topLevel)).toEqual(["manifest: unknown field(s) __proto__"]);
		const inProbe = clone(manifestRaw) as Record<string, any>;
		inProbe.probes[0] = JSON.parse(ownProto(JSON.stringify(inProbe.probes[0])));
		expect(Object.hasOwn(inProbe.probes[0], "__proto__")).toBe(true);
		expect(validateManifestShape(inProbe)).toEqual([
			"manifest.probes[0]: unknown field(s) __proto__",
		]);
	});

	test("A2-A4: references, digests, probe pairs and feature/tag rules are enforced", () => {
		const has = (errors: string[], fragment: string) =>
			expect(errors.join("\n")).toContain(fragment);
		const edit = (id: string, change: (vector: Record<string, any>) => void) =>
			referenceErrors((copy) => {
				const target = copy.vectors.find((entry) => entry.id === id) as Record<string, any>;
				change(target);
				return copy;
			});
		has(
			edit("w-enc-bom", (v) => {
				v.statements = ["W99"];
			}),
			"unknown statement W99",
		);
		has(
			edit("w-enc-bom", (v) => {
				v.id = "does-not-exist";
			}),
			"missing does-not-exist.wire",
		);
		has(
			edit("w-enc-bom", (v) => {
				v.sha256 = "0".repeat(64);
			}),
			"input digest mismatch",
		);
		has(
			edit("w-enc-bom", (v) => {
				v.requiredFeatures = ["decision"];
				v.tags = [];
			}),
			"wire rejections require no features",
		);
		has(
			edit("w-enc-bom", (v) => {
				v.tags = ["wire:encoding", "op:equals"];
			}),
			"carry exactly wire:encoding",
		);
		has(
			edit("dp-allow", (v) => {
				v.requiredFeatures = ["decision"];
			}),
			"decision vectors require decision,matched",
		);
		has(
			edit("dp-wildcard", (v) => {
				v.tags = [];
			}),
			"derived tags [feature:wildcard], recorded []",
		);
		has(
			edit("dp-allow", (v) => {
				v.tags = [...v.tags, "op:equals"];
			}),
			"derived tags [], recorded [op:equals]",
		);
		has(
			edit("c-basic", (v) => {
				v.expect = { outcome: "decision", allowed: true, code: "ALLOWED" };
			}),
			"need a check envelope",
		);
		has(
			edit("dp-allow", (v) => {
				v.expect = { outcome: "canonical", json: "{}", sha256: sha256Hex("{}") };
			}),
			"need a policy envelope",
		);
		has(
			edit("dp-allow", (v) => {
				v.requiredFeatures = ["canonical"];
				v.expect = { outcome: "canonical", json: "{}", sha256: sha256Hex("{}") };
			}),
			"need a policy envelope",
		);
		has(
			edit("w-enc-bom", (v) => {
				v.expect = { outcome: "policy_rejected" };
			}),
			"decoder refuses",
		);
		has(
			edit("pc-roles-empty", (v) => {
				v.requiredFeatures = ["canonical"];
				v.tags = ["op:equals"];
			}),
			"exempt tags",
		);
		has(
			edit("c-rejected", (v) => {
				v.requiredFeatures = ["decision"];
			}),
			"require exactly canonical",
		);
		has(
			edit("c-basic", (v) => {
				v.requiredFeatures = ["decision"];
			}),
			"canonical vectors require canonical",
		);
		const probe = referenceErrors((copy) => {
			const probes = copy.probes.map((entry, index) =>
				index === 0 ? { ...entry, truth: entry.truth === "true" ? "false" : "true" } : entry,
			);
			return { ...copy, probes } as CorpusManifest;
		});
		has(probe, "guarded allow must expect");
		has(probe, "guarded deny must expect");
		expect(
			featureAndTagErrors(vector("dp-allow"), decodeContractBytes(wireOf("dp-allow"))),
		).toEqual([]);
	});

	test("R22: a probe is credited only for an exact guarded-allow / allow-plus-guarded-deny pair", () => {
		const has = (errors: readonly string[], fragment: string) =>
			expect(errors.join("\n")).toContain(fragment);
		const withProbes = (probes: CorpusManifest["probes"], readWireFor = readWire) => {
			const copy = { ...clone(manifest), probes };
			return {
				copy,
				errors: validateManifestReferences(copy, { statementIds, readWire: readWireFor }),
			};
		};
		// Unrelated vectors whose codes and probe tags both fit the truth table are still refused.
		const mixed = withProbes([
			{
				id: "mixed",
				truth: "true",
				guardedAllow: "op-eq-string-true-ga",
				guardedDeny: "op-neq-true-gd",
			},
		]);
		has(mixed.errors, "probe mixed: the two conditions differ");
		expect(mixed.errors.some((error) => error.includes("must expect"))).toBe(false);
		expect(probeCoverage(mixed.copy, readWire).size).toBe(0);
		const unrelated = withProbes([
			{ id: "unrelated", truth: "true", guardedAllow: "dp-allow", guardedDeny: "dp-deny-wins" },
		]);
		has(unrelated.errors, "probe unrelated: dp-allow must carry exactly probe:true");
		has(unrelated.errors, "probe unrelated: each policy must hold exactly one role");
		expect(probeCoverage(unrelated.copy, readWire).size).toBe(0);
		const swapped = withProbes([
			{
				id: "swapped",
				truth: "true",
				guardedAllow: "op-eq-string-true-gd",
				guardedDeny: "op-eq-string-true-ga",
			},
		]);
		has(swapped.errors, "probe swapped: the guarded allow must hold exactly [allow P where C]");
		has(
			withProbes([
				{
					id: "same",
					truth: "true",
					guardedAllow: "op-eq-string-true-ga",
					guardedDeny: "op-eq-string-true-ga",
				},
			]).errors,
			"two distinct vectors",
		);
		has(
			withProbes([
				{ id: "self", truth: "true", guardedAllow: "self", guardedDeny: "op-eq-string-true-gd" },
			]).errors,
			"two distinct vectors",
		);
		has(
			withProbes([
				{ id: "ghost", truth: "true", guardedAllow: "nope", guardedDeny: "op-eq-string-true-gd" },
			]).errors,
			"missing guarded vector or input bytes",
		);
		// The truth table is read through own properties only: a prototype name is reported as an
		// invalid truth, never resolved through Object.prototype or thrown as a TypeError.
		for (const truth of ["constructor", "__proto__", "toString"]) {
			const id = `proto-${truth.replace(/_/g, "")}`.toLowerCase();
			const forged = withProbes([
				{
					id,
					truth: truth as CorpusManifest["probes"][number]["truth"],
					guardedAllow: "op-eq-string-true-ga",
					guardedDeny: "op-eq-string-true-gd",
				},
			]);
			has(forged.errors, `probe ${id}.truth: invalid`);
			expect(probeCoverage(forged.copy, readWire).size).toBe(0);
		}
		const hidden = (id: string) => (id === "op-eq-string-true-gd" ? undefined : readWire(id));
		has(
			withProbes(manifest.probes, hidden).errors,
			"probe op-eq-string-true: missing guarded vector or input bytes",
		);
		const first = manifest.probes[0] as CorpusManifest["probes"][number];
		has(
			withProbes([...manifest.probes, { ...first, id: "again" }]).errors,
			`probe again: ${first.guardedAllow} already belongs to ${first.id}`,
		);
		has(
			withProbes(manifest.probes.slice(1)).errors,
			`vector ${first.guardedAllow}: carries a probe: tag but belongs to no probe`,
		);
		const retagged = referenceErrors((copy) => {
			const target = copy.vectors.find((entry) => entry.id === "op-eq-string-true-gd") as Record<
				string,
				any
			>;
			target.tags = (target.tags as string[]).map((tag) =>
				tag === "probe:true" ? "probe:false" : tag,
			);
			return copy;
		});
		has(retagged, "probe op-eq-string-true: op-eq-string-true-gd must carry exactly probe:true");

		// Structural decoding of exact pair forms, from bytes.
		const decoder = new TextDecoder();
		const textOf = (id: string) => decoder.decode(wireOf(id));
		const good = decodeProbePair(wireOf("op-eq-string-true-ga"), wireOf("op-eq-string-true-gd"));
		expect(good.ok && [good.condition, good.subject, good.envelope.resource]).toEqual([
			{ fact: "resource.v", operator: "equals", value: "a" },
			"op:equals",
			{ ref: { type: "doc", id: "d1" }, ancestors: expect.any(Array), attributes: { v: "a" } },
		]);
		const nested = decodeProbePair(wireOf("lg-nested-ga"), wireOf("lg-nested-gd"));
		expect(nested.ok && nested.subject).toBe("logic:not");
		const ga = JSON.parse(textOf("op-eq-string-true-ga")) as Record<string, any>;
		const gd = JSON.parse(textOf("op-eq-string-true-gd")) as Record<string, any>;
		const pairErrors = (
			change: (allow: Record<string, any>, deny: Record<string, any>) => void,
		) => {
			const allow = clone(ga);
			const deny = clone(gd);
			change(allow, deny);
			const result = decodeProbePair(
				encoder.encode(JSON.stringify(allow)),
				encoder.encode(JSON.stringify(deny)),
			);
			return result.ok ? [] : result.errors;
		};
		expect(pairErrors(() => {})).toEqual([]);
		const allowRules = (env: Record<string, any>) =>
			env.policy.roles.r.rules as Record<string, any>[];
		has(
			pairErrors((_a, d) => {
				d.resource.attributes.v = "b";
			}),
			"differ in resource",
		);
		has(
			pairErrors((_a, d) => {
				d.binding.context = { x: 1 };
			}),
			"differ in binding",
		);
		has(
			pairErrors((_a, d) => {
				d.request.field = "title";
			}),
			"differ in request",
		);
		has(
			pairErrors((a, d) => {
				a.request.permission = 1;
				d.request.permission = 1;
			}),
			"no string permission",
		);
		has(
			pairErrors((_a, d) => {
				d.policy.version = "2.0";
			}),
			"the policies differ in version",
		);
		has(
			pairErrors((_a, d) => {
				d.policy.description = "x";
			}),
			"different members or no roles",
		);
		has(
			pairErrors((a) => {
				a.policy.roles.other = { scope: "doc", rules: [] };
			}),
			"exactly one role, with the same name",
		);
		has(
			pairErrors((_a, d) => {
				d.policy.roles = { s: d.policy.roles.r };
			}),
			"exactly one role, with the same name",
		);
		has(
			pairErrors((a) => {
				a.policy.roles.r.inherits = [];
			}),
			"exactly scope and rules",
		);
		has(
			pairErrors((_a, d) => {
				d.policy.roles.r.scope = "ws";
			}),
			"the role scopes differ",
		);
		has(
			pairErrors((a) => {
				allowRules(a).unshift({ effect: "allow", permission: "doc:read" });
			}),
			"guarded allow must hold exactly",
		);
		has(
			pairErrors((a) => {
				(allowRules(a)[0] as Record<string, any>).fields = ["title"];
			}),
			"guarded allow must hold exactly",
		);
		has(
			pairErrors((a) => {
				(allowRules(a)[0] as Record<string, any>).permission = "doc:update";
			}),
			"guarded allow must hold exactly",
		);
		has(
			pairErrors((_a, d) => {
				allowRules(d).shift();
			}),
			"guarded deny must hold exactly",
		);
		has(
			pairErrors((_a, d) => {
				allowRules(d).reverse();
			}),
			"guarded deny must hold exactly",
		);
		has(
			pairErrors((_a, d) => {
				(allowRules(d)[1] as Record<string, any>).effect = "allow";
			}),
			"guarded deny must hold exactly",
		);
		has(
			pairErrors((_a, d) => {
				(allowRules(d)[1] as Record<string, any>).where.value = "b";
			}),
			"the two conditions differ",
		);
		has(
			pairErrors((a, d) => {
				(allowRules(a)[0] as Record<string, any>).where = { x: 1 };
				(allowRules(d)[1] as Record<string, any>).where = { x: 1 };
			}),
			"no probed operator or logical form",
		);
		has(
			pairErrors((a) => {
				a.policy.roles = [];
			}),
			"exactly one role",
		);
		const notCheck = decodeProbePair(wireOf("c-basic"), wireOf("w-enc-bom"));
		expect(notCheck).toEqual({
			ok: false,
			errors: [
				"guarded allow is not an admitted check envelope",
				"guarded deny is not an admitted check envelope",
			],
		});
		// The comparison never reserializes: -0 versus 0 and one lone surrogate versus another differ.
		const zeroText = textOf("op-eq-negative-zero-fact-gd");
		expect(zeroText).toContain('"n":-0');
		const zero = decodeProbePair(
			wireOf("op-eq-negative-zero-fact-ga"),
			encoder.encode(zeroText.replace('"n":-0', '"n":0')),
		);
		expect(zero).toEqual({ ok: false, errors: ["the two inputs differ in binding"] });
		const surrogateText = textOf("op-eq-lone-surrogate-gd");
		const surrogate = decodeProbePair(
			wireOf("op-eq-lone-surrogate-ga"),
			encoder.encode(surrogateText.replace('"s":"\\ud800"', '"s":"\\ud801"')),
		);
		expect(surrogate).toEqual({ ok: false, errors: ["the two inputs differ in binding"] });
		expect([
			sameDecodedValue(-0, 0),
			sameDecodedValue(0, 0),
			sameDecodedValue([1], { 0: 1 }),
			sameDecodedValue({ a: 1 }, { b: 1 }),
		]).toEqual([false, true, false, false]);
		expect([
			sameDecodedValue({ a: 1 }, { a: 1, b: 2 }),
			sameDecodedValue([1, 2], [1]),
			sameDecodedValue(null, {}),
			sameDecodedValue({ b: [null], a: "x" }, { a: "x", b: [null] }),
		]).toEqual([false, false, false, true]);
		expect([
			probeSubject(null),
			probeSubject({ all: [], any: [] }),
			probeSubject({ operator: "equals" }),
			probeSubject({ fact: "resource.v", operator: "matches" }),
		]).toEqual([undefined, undefined, undefined, undefined]);
		expect([
			probeSubject({ not: {} }),
			probeSubject({ fact: "resource.v", operator: "exists" }),
		]).toEqual(["logic:not", "op:exists"]);
	});

	test("the manifest schema keeps the validator's identifier and tag grammars", () => {
		const schemaText = readFileSync(join(FIXTURES, "manifest.schema.json"), "utf8");
		expect(schemaText).toContain(`"pattern": ${JSON.stringify(TAG_PATTERN.source)}`);
		for (const tag of [
			"op:lessThanOrEqual",
			"wire:too_deep",
			"limit:policy-depth",
			"probe:unknown",
		])
			expect(TAG_PATTERN.test(tag)).toBe(true);
		for (const tag of ["NoNamespace", "Op:equals", "op:", "op:Equals", "op:a b", ":x"])
			expect(TAG_PATTERN.test(tag)).toBe(false);
	});

	test("R4: the statement index rejects bad categories, evidence, links and MAX rows", () => {
		const has = (errors: string[], fragment: string) =>
			expect(errors.join("\n")).toContain(fragment);
		const statementErrors = (change: (raw: Record<string, any>) => void) => {
			const copy = clone(statementsRaw) as Record<string, any>;
			change(copy);
			return validateStatements(copy, linkIds);
		};
		has(validateStatements(null, linkIds), "statements: must be an object");
		has(
			statementErrors((s) => {
				s.format = "x";
				s.statements = [];
			}),
			"non-empty array",
		);
		has(
			statementErrors((s) => {
				s.statements[1].id = s.statements[0].id;
			}),
			"duplicate statement",
		);
		has(
			statementErrors((s) => {
				s.statements[0].category = "C";
			}),
			"must match the id prefix",
		);
		has(
			statementErrors((s) => {
				s.statements[0].evidence = { file: "x" };
			}),
			"evidence: unknown field(s) file",
		);
		has(
			statementErrors((s) => {
				s.statements[0].category = "Q";
			}),
			"must match the id prefix",
		);
		has(
			statementErrors((s) => {
				s.statements[0].links = [];
				delete s.statements[0].exemption;
			}),
			"needs a vector/probe link",
		);
		has(
			statementErrors((s) => {
				s.statements[0].links = ["no-such-vector"];
			}),
			"unknown link no-such-vector",
		);
		has(
			statementErrors((s) => {
				s.statements[0] = {};
			}),
			"missing field(s)",
		);
		has(
			statementErrors((s) => {
				s.snapshotProfiles[0].depth = "16";
				s.snapshotProfiles[1] = [];
			}),
			"snapshotProfiles[0].depth: integer",
		);
		has(
			statementErrors((s) => {
				s.maxCoverage[0].status = "observable";
				s.maxCoverage[0].rejected = [];
			}),
			"lacks its required evidence",
		);
		has(
			statementErrors((s) => {
				s.maxCoverage[0].status = "maybe";
				s.maxCoverage[1] = {};
			}),
			"status maybe",
		);
		has(
			statementErrors((s) => {
				s.unobservable[0].id = "Bad";
				s.unobservable[1] = { id: "x" };
			}),
			"unobservable[0].id",
		);
		// Statement links are checked entry by entry against the vector and probe IDs.
		has(
			statementErrors((s) => {
				s.statements[0].links = [123];
			}),
			"statements[0].links[0]: invalid string",
		);
		// Prototype names neither pass nor throw: lookups use own properties only.
		const proto = statementErrors((s) => {
			s.statements[0].category = "constructor";
			s.maxCoverage[0].status = "constructor";
			s.maxCoverage[1].status = "toString";
		});
		has(proto, "statements[0].category: must be C, H or W");
		has(proto, "maxCoverage[0].status: unknown status constructor");
		has(proto, "maxCoverage[1].status: unknown status toString");
		// Non-string statuses are refused as the schema does, never coerced with String().
		has(
			statementErrors((s) => {
				s.maxCoverage[0].status = ["unreachable"];
			}),
			"maxCoverage[0].status: unknown status unreachable",
		);
		// The statements contract is the exact contract ID, not any non-empty string.
		for (const contract of ["rolebook/decision-contract/v2", 1])
			has(
				statementErrors((s) => {
					s.contract = contract;
				}),
				`statements.contract: must be ${DECISION_CONTRACT_ID}`,
			);
		// Required sections are non-empty arrays; a malformed one is never read as empty.
		const sections = statementErrors((s) => {
			s.snapshotProfiles = {};
			s.maxCoverage = "rows";
			s.unobservable = {};
		});
		has(sections, "statements.snapshotProfiles: non-empty array");
		has(sections, "statements.maxCoverage: non-empty array");
		has(sections, "statements.unobservable: must be an array");
		has(
			statementErrors((s) => {
				s.maxCoverage = [];
				s.snapshotProfiles = [];
			}),
			"statements.maxCoverage: non-empty array",
		);
		expect(
			validateStatements({ ...clone(statementsRaw as object), statements: {} }, linkIds),
		).toContain("statements.statements: non-empty array");
	});

	test("A2: the committed schema and the runtime validator agree on every constant", () => {
		const schema = readJson(join(FIXTURES, "manifest.schema.json")) as Record<string, any>;
		const top = schema.properties;
		const defs = schema.$defs;
		expect(top.contract.const).toBe(DECISION_CONTRACT_ID);
		expect(top.profile.properties.maxBytes.const).toBe(MAX_WIRE_BYTES);
		expect(top.profile.properties.maxDepth.const).toBe(MAX_WIRE_DEPTH);
		expect(top.profile.properties.classOrder.const).toEqual([...WIRE_REJECTION_CLASSES]);
		expect(top.core.properties.package.const).toBe(CORE_PACKAGE);
		expect(top.core.properties.implementationBase.pattern).toBe("^[a-f0-9]{40}$");
		expect(top.legacy.properties.suite.properties.cases).toEqual({ type: "integer", minimum: 1 });
		expect(defs.id).toEqual({
			type: "string",
			maxLength: MAX_VECTOR_ID_LENGTH,
			pattern: VECTOR_ID_PATTERN.source,
		});
		expect(defs.sha256.pattern).toBe("^[a-f0-9]{64}$");
		expect(defs.vector.properties.statements.items.pattern).toBe(STATEMENT_ID_PATTERN.source);
		expect(defs.vector.properties.tags.items.pattern).toBe(TAG_PATTERN.source);
		expect(defs.feature.enum).toEqual([...CONTRACT_FEATURES]);
		expect(defs.wireRejected.properties.class.enum).toEqual([...WIRE_REJECTION_CLASSES]);
		expect(defs.decision.properties.code.enum).toEqual(Object.keys(DECISION_CODE_ALLOWED));
		expect(defs.probe.properties.truth.enum).toEqual([...PROBE_TRUTHS]);
		for (const member of ["id", "guardedAllow", "guardedDeny"])
			expect(defs.probe.properties[member].$ref).toBe("#/$defs/id");
		// What the schema's constants refuse, the runtime validator refuses, with a precise error.
		const cases = "manifest.legacy.suite.cases: must be an integer of at least 1";
		const set =
			(path: readonly (string | number)[], value: unknown) => (m: Record<string, any>) => {
				let target = m;
				for (const key of path.slice(0, -1)) target = target[key];
				target[path[path.length - 1] as string] = value;
			};
		const refused: [string, (m: Record<string, any>) => void, string][] = [
			["contract", set(["contract"], "x"), `manifest.contract: must be ${DECISION_CONTRACT_ID}`],
			["maxBytes", set(["profile", "maxBytes"], 1), "manifest.profile.maxBytes: must be 1048576"],
			["maxDepth", set(["profile", "maxDepth"], 64), "manifest.profile.maxDepth: must be 128"],
			[
				"package",
				set(["core", "package"], "left-pad"),
				"manifest.core.package: must be @rolebook/core",
			],
			["cases string", set(["legacy", "suite", "cases"], "17"), cases],
			["cases zero", set(["legacy", "suite", "cases"], 0), cases],
			["cases fraction", set(["legacy", "suite", "cases"], 1.5), cases],
			["probe id", set(["probes", 0, "id"], "p".repeat(97)), "manifest.probes[0].id: too long"],
			[
				"probe member",
				set(["probes", 0, "guardedDeny"], "p".repeat(97)),
				"manifest.probes[0].guardedDeny: too long",
			],
		];
		for (const [label, change, message] of refused)
			expect([label, shapeErrors(change)]).toEqual([label, [message]]);
	});

	test("R15 / R23: the matrix check fails when any reachable cell is missing or disagrees", () => {
		// The authored tables are complete: six rows of six t/f/u cells per operand operator, and a
		// literal row for every value operator. The operand operators are exactly the value operators
		// other than exists, so a new Core operator needs a type-matrix row as well as a literal row.
		expect([...OPERAND_OPERATORS]).toEqual(
			VALUE_OPERATORS.filter((operator) => operator !== "exists"),
		);
		expect(Object.keys(TYPE_MATRIX).sort()).toEqual([...OPERAND_OPERATORS].sort());
		for (const operator of OPERAND_OPERATORS) {
			const rows = TYPE_MATRIX[operator];
			const wellFormed =
				rows.length === JSON_TYPES.length && rows.every((r) => /^[tfu]{6}$/.test(r));
			expect([operator, wellFormed]).toEqual([operator, true]);
		}
		expect(Object.keys(LITERAL_ACCEPTS).sort()).toEqual([...VALUE_OPERATORS].sort());
		const cells = operatorCells(manifest, readWire);
		const without = (id: string): CorpusManifest => ({
			...manifest,
			probes: manifest.probes.filter((probe) => probe.id !== id),
		});
		// Removing the only probe of a cell, or breaking its bytes, opens exactly that gap.
		expect(matrixGaps(operatorCells(without("mx-notequals-array-array"), readWire))).toEqual([
			"notEquals array fact x array fact operand: no validated probe",
		]);
		expect(
			matrixGaps(operatorCells(without("mv-startswith-fact-missing-literal"), readWire)),
		).toEqual(["startsWith missing fact x literal: no validated probe"]);
		expect(
			matrixGaps(operatorCells(without("mv-notequals-operand-fact-missing"), readWire)),
		).toEqual(["notEquals present fact x missing fact operand: no validated probe"]);
		expect(
			matrixGaps(operatorCells(without("mv-lessthan-fact-missing-operand-fact"), readWire)),
		).toEqual(["lessThan missing fact x present fact operand: no validated probe"]);
		expect(matrixGaps(operatorCells(without("mv-exists-fact-missing"), readWire))).toEqual([]);
		const hidden = (id: string) => (id === "mx-contains-array-null-gd" ? undefined : readWire(id));
		expect(matrixGaps(operatorCells(manifest, hidden))).toEqual([
			"contains array fact x null fact operand: no validated probe",
		]);
		expect(
			matrixGaps(cells.filter((cell) => cell.operator !== "exists" || cell.actual !== "missing")),
		).toEqual(["exists missing fact: no validated probe"]);
		// A recorded truth that disagrees with the authored table is reported.
		const flip = (probe: string, truth: ProbeTruth): OperatorCell[] =>
			cells.map((cell) => (cell.probe === probe ? { ...cell, truth } : cell));
		expect(matrixGaps(flip("mx-equals-array-array", "false"))).toEqual([
			"equals array fact x array fact operand: probe mx-equals-array-array records false, the matrix says true",
		]);
		expect(matrixGaps(flip("mx-exists-string", "unknown"))).toEqual([
			"exists string fact: probe mx-exists-string records unknown, the matrix says true",
		]);
		// Value-specific probes (an empty dynamic array) share a type pair but are not matrix cells.
		expect(cells.find((cell) => cell.probe === "op-oneof-dynamic-empty")).toEqual({
			probe: "op-oneof-dynamic-empty",
			operator: "oneOf",
			operandKind: "fact",
			actual: "string",
			operand: "array",
			samples: false,
			truth: "unknown",
		});
		expect(cells.find((cell) => cell.probe === "op-exists-false-present")).toMatchObject({
			operandKind: "literal",
			operand: "boolean",
		});
		// Literal compile matrix: a missing cell and a contradicting outcome are both reported.
		const literals = literalCells(manifest, readWire);
		expect(
			literalGaps(literals.filter((cell) => cell.vector !== "lt-greaterthanorequal-object")),
		).toEqual(["greaterThanOrEqual object literal: no compile vector"]);
		const flipLiteral = (vector: string) =>
			literals.map((cell) =>
				cell.vector === vector ? { ...cell, accepted: !cell.accepted } : cell,
			);
		expect(literalGaps(flipLiteral("lt-oneof-null"))).toEqual([
			"oneOf null literal: lt-oneof-null compiles",
		]);
		expect(literalGaps(flipLiteral("lt-exists-boolean"))).toEqual([
			"exists boolean literal: lt-exists-boolean is rejected",
		]);
		// Helpers classify, they never decide.
		const examples: unknown[] = [null, false, 0, "", [], {}];
		expect(examples.map((value) => jsonType(value))).toEqual([...JSON_TYPES]);
		expect(jsonType(undefined)).toBeUndefined();
		expect(() => matrixTruth("equals", "date" as never, "null")).toThrow(
			/no cell equals date null/,
		);
		const decoded = decodeContractBytes(wireOf("dp-principal"));
		if (!decoded.ok || decoded.envelope.kind !== "check")
			throw new Error("dp-principal must decode");
		const envelope: CheckEnvelope = decoded.envelope;
		expect([
			locateFact(envelope, "subject.id"),
			locateFact(envelope, "subject.type"),
			locateFact(envelope, "resource.id"),
			locateFact(envelope, "resource.type"),
		]).toEqual([
			{ exists: true, value: "alice" },
			{ exists: true, value: "user" },
			{ exists: true, value: "d1" },
			{ exists: true, value: "doc" },
		]);
		const missing = { exists: false, value: undefined };
		expect([
			locateFact(envelope, "user.id"),
			locateFact(envelope, "context.a"),
			locateFact(envelope, "subject.id.length"),
			locateFact({ ...envelope, resource: { ref: null } }, "resource.id"),
			locateFact({ ...envelope, binding: { subject: "alice" } }, "subject.id"),
		]).toEqual([missing, missing, missing, missing, missing]);
	});

	test("matched attribution is compared field by field, never by serialized key order", () => {
		const reordered = JSON.parse(
			'{"outcome":"decision","code":"ALLOWED","allowed":true,"matched":{"via":{"id":"t","type":"team"},"permission":"p","role":"r","effect":"allow"}}',
		) as Expectation;
		const via = { type: "team", id: "t" };
		const matched = { effect: "allow", role: "r", permission: "p", via } as const;
		const actual = { outcome: "decision", allowed: true, code: "ALLOWED", matched } as const;
		expect(compareOutcome(reordered, actual, ALL_FEATURES)).toEqual({
			status: "agree",
			unsupported: [],
		});
		const plain = { effect: "allow", role: "r", permission: "p" } as const;
		expect([
			sameMatched(null, null),
			sameMatched(null, matched),
			sameMatched(matched, null),
			sameMatched({ ...plain, effect: "deny" }, plain),
			sameMatched({ ...plain, role: "s" }, plain),
			sameMatched({ ...plain, permission: "q" }, plain),
			sameMatched(plain, matched),
			sameMatched(matched, plain),
			sameMatched({ ...plain, via: { type: "team", id: "u" } }, matched),
			sameMatched({ ...plain, via: { type: "group", id: "t" } }, matched),
			sameMatched({ permission: "p", role: "r", effect: "allow" }, plain),
			sameMatched({ ...plain, via: { id: "t", type: "team" } }, matched),
		]).toEqual([true, false, false, false, false, false, false, false, false, false, true, true]);
	});

	test("SHA-256 digests are known-answer correct over UTF-8", () => {
		expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
		expect(sha256Hex("abc")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(sha256Hex(encoder.encode("abc"))).toBe(sha256Hex("abc"));
		const text = `${String.fromCharCode(0xe9)}${String.fromCodePoint(0x1f600)}`;
		expect(sha256Hex(text)).toBe(sha256Hex(encoder.encode(text)));
		expect(sha256Hex(text)).not.toBe(sha256Hex(Uint8Array.from([0xe9, 0x3d, 0x00])));
	});
});
