/**
 * ROLEBOOK-71 isolation (R1, A8): the prototypes are test-only. No package entry point, no built
 * file and no published file list reaches them, and no source file imports them.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
// Type-only, so the measurement script is type-checked with the tests but never run by them.
import type { MeasurementShape } from "../prototypes/relationship/measure.js";

const packageRoot = join(import.meta.dir, "..");
const repositoryRoot = join(packageRoot, "../..");

function filesUnder(directory: string): string[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
}

const PROTOTYPE = /prototypes|relationship-semantics|resolveLineage|graphCheck|LinkStore/;

describe("the relationship prototypes are unreachable from every package entry point (A8)", () => {
	const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

	test("the testkit's exports and published files name no prototype", () => {
		const targets = JSON.stringify(manifest.exports);
		expect(targets).not.toMatch(PROTOTYPE);
		expect(manifest.files).toEqual(["dist", "README.md", "LICENSE", "NOTICE"]);
		// Every condition of every entry, not the entries' own names.
		const files = Object.values(manifest.exports as Record<string, object>).flatMap(Object.values);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) expect(file).toMatch(/^\.\/dist\//);
	});

	test("the testkit's built dist contains no prototype module", () => {
		const built = filesUnder(join(packageRoot, "dist"));
		expect(built.length).toBeGreaterThan(0);
		for (const file of built) {
			expect(relative(packageRoot, file)).not.toMatch(PROTOTYPE);
			expect(readFileSync(file, "utf8")).not.toMatch(PROTOTYPE);
		}
	});

	test("no package source, export map or file list reaches the prototypes", () => {
		const packages = readdirSync(join(repositoryRoot, "packages"), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(repositoryRoot, "packages", entry.name))
			.filter((directory) => existsSync(join(directory, "package.json")));
		expect(packages).toContain(packageRoot);
		for (const directory of [repositoryRoot, ...packages]) {
			const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
			expect(
				JSON.stringify([pkg.exports ?? null, pkg.files ?? null, pkg.main ?? null]),
			).not.toMatch(/prototypes/);
			for (const file of filesUnder(join(directory, "src")))
				expect(readFileSync(file, "utf8")).not.toMatch(/prototypes\/relationship/);
		}
	});

	test("the measurement script states its shapes", () => {
		const shape: MeasurementShape = "listing-10000-resources";
		expect(readFileSync(join(packageRoot, "prototypes/relationship/measure.ts"), "utf8")).toContain(
			shape,
		);
	});
});
