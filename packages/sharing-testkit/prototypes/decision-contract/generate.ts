import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	DECISION_CONTRACT_ID,
	decodeContractBytes,
	isJsonObject,
	MAX_WIRE_BYTES,
	MAX_WIRE_DEPTH,
	WIRE_REJECTION_CLASSES,
} from "./decoder.js";
import { CONTRACT_FEATURES, type ContractFeature, sha256Hex } from "./evaluate.js";
import {
	CORE_PACKAGE,
	CORPUS_FORMAT,
	CORPUS_VERSION,
	type CorpusManifest,
	type PinnedFile,
	scalarTags,
	semanticTags,
	type StatementEntry,
	STATEMENTS_FORMAT,
	type StatementsDocument,
	type VectorEntry,
} from "./manifest.js";
import { MAX_COVERAGE, SNAPSHOT_PROFILES, STATEMENT_SOURCES, UNOBSERVABLE } from "./statements.js";
import { buildVectorSources, type VectorSource } from "./vectors.js";

/**
 * ROLEBOOK-72 corpus builder. It turns the authored vector and statement sources into the
 * committed manifest, statement index and exact `.wire` bytes. It never imports or runs Core:
 * expectations come from the sources; only digests, required features and derived tags are
 * computed here. Pins (Core source, legacy suite and runner digests) change only on request.
 */
/** Pre-publication baseline SHA recorded when this conformance corpus was authored. */
export const IMPLEMENTATION_BASE = "52917a2a6a56ea85287ec103eceb054a25f29f54";
export const FIXTURE_DIRECTORY = "packages/sharing-testkit/fixtures/decision-contract-v1";
export const CORE_SOURCE_FILES = [
	"src/authorizer.ts",
	"src/canonical.ts",
	"src/define.ts",
	"src/diff.ts",
	"src/index.ts",
	"src/internal/canonical.ts",
	"src/internal/conditions.ts",
	"src/internal/input.ts",
	"src/internal/policy.ts",
	"src/internal/runtime.ts",
	"src/resource.ts",
	"src/types.ts",
] as const;
export const LEGACY_SUITE_PATH = "packages/sharing-testkit/fixtures/core-decision-suite-v1.json";
export const LEGACY_RUNNER_FILES = [
	".github/scripts/rolebook-cli.ts",
	".github/scripts/rolebook-test-worker.ts",
	"packages/sharing-testkit/runner/cli.ts",
	"packages/sharing-testkit/runner/protocol.ts",
	"packages/sharing-testkit/runner/worker.ts",
	"packages/sharing-testkit/src/core-decision-fixtures.ts",
	"packages/sharing-testkit/src/core-decision-report.ts",
] as const;

export interface Corpus {
	readonly manifest: CorpusManifest;
	readonly statements: StatementsDocument;
	readonly wires: ReadonlyMap<string, Uint8Array>;
}

export interface BuildCorpusOptions {
	readonly repoRoot: string;
	/** The committed manifest, whose pins must not change unless `refreshPins` is set. */
	readonly existing?: unknown;
	readonly refreshPins?: boolean;
}

function pin(repoRoot: string, path: string): PinnedFile {
	return { path, sha256: sha256Hex(readFileSync(join(repoRoot, path))) };
}

/** The pinned Core source files and one digest over their `sha256  path` lines. */
export function corePins(repoRoot: string): {
	readonly files: PinnedFile[];
	readonly digest: string;
} {
	const files = CORE_SOURCE_FILES.map((path) => pin(repoRoot, path));
	const digest = sha256Hex(files.map((file) => `${file.sha256}  ${file.path}\n`).join(""));
	return { files, digest };
}

function requiredFeatures(source: VectorSource, policyEnvelope: boolean): ContractFeature[] {
	const expect = source.expect;
	if (expect.outcome === "wire_rejected") return [];
	if (expect.outcome === "canonical") return ["canonical"];
	if (expect.outcome === "policy_rejected") return [policyEnvelope ? "canonical" : "decision"];
	return Object.hasOwn(expect, "matched") ? ["decision", "matched"] : ["decision"];
}

function vectorEntry(source: VectorSource): VectorEntry {
	const decoded = decodeContractBytes(source.wire);
	const tags = new Set(source.tags);
	let policyEnvelope = false;
	if (decoded.ok) {
		policyEnvelope = decoded.envelope.kind === "policy";
		for (const tag of scalarTags(decoded.scalars)) tags.add(tag);
		if (source.expect.outcome !== "policy_rejected")
			for (const tag of semanticTags(decoded.envelope)) tags.add(tag);
	}
	return {
		id: source.id,
		sha256: sha256Hex(source.wire),
		statements: [...source.statements],
		claim: source.claim,
		requiredFeatures: requiredFeatures(source, policyEnvelope),
		tags: [...tags].sort(),
		expect: source.expect,
	};
}

/** Report every pin of `existing` that differs from the freshly computed manifest. */
export function pinDifferences(existing: unknown, manifest: CorpusManifest): string[] {
	if (!isJsonObject(existing)) return [];
	const differences: string[] = [];
	if (JSON.stringify(existing.core) !== JSON.stringify(manifest.core))
		differences.push("core (version, implementation base or source digest)");
	if (JSON.stringify(existing.legacy) !== JSON.stringify(manifest.legacy))
		differences.push("legacy suite or runner bytes");
	return differences;
}

export function buildCorpus(options: BuildCorpusOptions): Corpus {
	const { repoRoot } = options;
	const { vectors, probes } = buildVectorSources();
	const wires = new Map(vectors.map((source) => [source.id, source.wire]));
	const core = corePins(repoRoot);
	const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
		readonly version: string;
	};
	const suiteText = readFileSync(join(repoRoot, LEGACY_SUITE_PATH), "utf8");
	const manifest: CorpusManifest = {
		format: CORPUS_FORMAT,
		corpusVersion: CORPUS_VERSION,
		contract: DECISION_CONTRACT_ID,
		profile: {
			maxBytes: MAX_WIRE_BYTES,
			maxDepth: MAX_WIRE_DEPTH,
			classOrder: WIRE_REJECTION_CLASSES,
		},
		core: {
			package: CORE_PACKAGE,
			version: packageJson.version,
			implementationBase: IMPLEMENTATION_BASE,
			sourceDigest: core.digest,
			sourceFiles: core.files,
		},
		legacy: {
			suite: {
				...pin(repoRoot, LEGACY_SUITE_PATH),
				cases: (JSON.parse(suiteText) as { readonly cases: readonly unknown[] }).cases.length,
			},
			runner: LEGACY_RUNNER_FILES.map((path) => pin(repoRoot, path)),
		},
		features: [...CONTRACT_FEATURES],
		vectors: vectors.map(vectorEntry),
		probes,
	};
	const differences = pinDifferences(options.existing, manifest);
	if (differences.length > 0 && options.refreshPins !== true)
		throw new Error(
			`Pinned inputs changed: ${differences.join("; ")}. Review the decision-contract expectations against the new sources, then regenerate with --refresh-pins.`,
		);
	const links = new Map<string, string[]>(STATEMENT_SOURCES.map((source) => [source.id, []]));
	const sources = new Map(vectors.map((vector) => [vector.id, vector]));
	for (const vector of vectors)
		for (const statement of vector.statements) links.get(statement)?.push(vector.id);
	for (const probe of probes)
		for (const statement of sources.get(probe.guardedAllow)?.statements ?? [])
			links.get(statement)?.push(probe.id);
	const statements: StatementEntry[] = STATEMENT_SOURCES.map((source) => ({
		id: source.id,
		category: source.category,
		text: source.text,
		evidence: source.evidence,
		links: [...(links.get(source.id) ?? [])].sort(),
		...(source.exemption === undefined ? {} : { exemption: source.exemption }),
	}));
	return {
		manifest,
		statements: {
			format: STATEMENTS_FORMAT,
			contract: DECISION_CONTRACT_ID,
			statements,
			snapshotProfiles: SNAPSHOT_PROFILES,
			maxCoverage: MAX_COVERAGE,
			unobservable: UNOBSERVABLE,
		},
		wires,
	};
}

const PRINT_WIDTH = 100;
const TAB_WIDTH = 2;

function isScalar(value: unknown): boolean {
	return value === null || typeof value !== "object";
}

function writeJson(value: unknown, depth: number, prefix: number, comma: boolean): string {
	const indent = "\t".repeat(depth + 1);
	const close = "\t".repeat(depth);
	if (Array.isArray(value)) {
		if (value.length === 0) return "[]";
		if (value.every(isScalar)) {
			const inline = `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
			const width = depth * TAB_WIDTH + prefix + inline.length + (comma ? 1 : 0);
			if (width <= PRINT_WIDTH) return inline;
		}
		const items = value.map((item, index) => {
			const more = index < value.length - 1;
			return `${indent}${writeJson(item, depth + 1, 0, more)}${more ? "," : ""}`;
		});
		return `[\n${items.join("\n")}\n${close}]`;
	}
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value);
		if (entries.length === 0) return "{}";
		const lines = entries.map(([key, item], index) => {
			const more = index < entries.length - 1;
			const name = `${JSON.stringify(key)}: `;
			return `${indent}${name}${writeJson(item, depth + 1, name.length, more)}${more ? "," : ""}`;
		});
		return `{\n${lines.join("\n")}\n${close}}`;
	}
	return JSON.stringify(value);
}

/** JSON laid out the way the repository formatter lays it out: tabs, width 100, objects expanded. */
export function formatJson(value: unknown): string {
	return `${writeJson(value, 0, 0, false)}\n`;
}

/** Every committed file of the corpus, keyed by its name inside `FIXTURE_DIRECTORY`. */
export function corpusFiles(corpus: Corpus): Map<string, Uint8Array> {
	const encoder = new TextEncoder();
	const files = new Map<string, Uint8Array>([
		["manifest.json", encoder.encode(formatJson(corpus.manifest))],
		["statements.json", encoder.encode(formatJson(corpus.statements))],
	]);
	for (const [id, bytes] of corpus.wires) files.set(`${id}.wire`, bytes);
	return files;
}
