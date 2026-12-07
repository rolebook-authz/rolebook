/**
 * ROLEBOOK-72 fixture writer. Run from the repository root:
 *
 *   bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts
 *   bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --check
 *   bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --refresh-pins
 *
 * It writes manifest.json, statements.json and one <id>.wire per vector into
 * packages/sharing-testkit/fixtures/decision-contract-v1, and removes stale .wire files. It never
 * runs Core. --check compares instead of writing. --refresh-pins accepts changed Core source or
 * legacy suite/runner digests; use it only after reviewing the expectations against the change.
 * This file is a command, not a module: tests never import it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildCorpus, corpusFiles, FIXTURE_DIRECTORY } from "../generate.js";

const args = new Set(process.argv.slice(2));
const unknown = [...args].filter((arg) => arg !== "--check" && arg !== "--refresh-pins");
if (unknown.length > 0) {
	console.error(`unknown argument(s): ${unknown.join(" ")}`);
	process.exit(2);
}
const repoRoot = resolve(import.meta.dir, "../../../../..");
const directory = join(repoRoot, FIXTURE_DIRECTORY);
const manifestPath = join(directory, "manifest.json");
const existing = existsSync(manifestPath)
	? (JSON.parse(readFileSync(manifestPath, "utf8")) as unknown)
	: undefined;
const corpus = buildCorpus({ repoRoot, existing, refreshPins: args.has("--refresh-pins") });
const files = corpusFiles(corpus);
const present = existsSync(directory) ? readdirSync(directory) : [];
const stale = present.filter((name) => name.endsWith(".wire") && !files.has(name));

if (args.has("--check")) {
	// JSON files are compared by value, so a formatter pass over them is not a difference.
	const same = (name: string, left: Buffer, right: Buffer): boolean =>
		name.endsWith(".json")
			? JSON.stringify(JSON.parse(left.toString("utf8"))) ===
				JSON.stringify(JSON.parse(right.toString("utf8")))
			: left.equals(right);
	const changed = [...files].filter(([name, bytes]) => {
		const path = join(directory, name);
		return !existsSync(path) || !same(name, readFileSync(path), Buffer.from(bytes));
	});
	for (const [name] of changed) console.error(`differs: ${name}`);
	for (const name of stale) console.error(`stale: ${name}`);
	if (changed.length > 0 || stale.length > 0) process.exit(1);
	console.log(`decision-contract fixtures up to date (${files.size} files)`);
} else {
	mkdirSync(directory, { recursive: true });
	for (const name of stale) rmSync(join(directory, name));
	for (const [name, bytes] of files) writeFileSync(join(directory, name), bytes);
	console.log(
		`wrote ${files.size} files (${corpus.manifest.vectors.length} vectors, ${corpus.manifest.probes.length} probes) to ${FIXTURE_DIRECTORY}`,
	);
}
