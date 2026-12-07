import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	CANONICAL_SKILLS,
	loadManifest,
	PACKAGE_DIRS,
	SKILLS_ROOT,
	skillDirectories,
} from "../scripts/lib/manifest.js";
import { REQUIREMENTS_MARKER } from "../scripts/lib/markdown.js";

test("the manifest is the canonical skills and the workspace versions satisfy it", () => {
	const file = resolve(SKILLS_ROOT, "manifest.json");
	const manifest = loadManifest(file);
	expect(manifest.skills.map((skill) => skill.name)).toEqual([...CANONICAL_SKILLS]);
	expect(skillDirectories(resolve(SKILLS_ROOT, "src"))).toEqual([...CANONICAL_SKILLS].sort());
	expect(manifest.components).toEqual({});
	expect(manifest.bundle.repository).toBe("https://github.com/rolebook-authz/rolebook-skills");
	for (const requirement of manifest.requirements) {
		const directory = PACKAGE_DIRS[requirement.package];
		expect(directory).toBeTruthy();
		const version = (
			JSON.parse(readFileSync(resolve(SKILLS_ROOT, directory ?? "", "package.json"), "utf8")) as {
				version: string;
			}
		).version;
		expect(Bun.semver.satisfies(version, requirement.range)).toBe(true);
	}
});

test("each source SKILL.md has one requirements marker and dist has none", () => {
	for (const name of CANONICAL_SKILLS) {
		const source = readFileSync(resolve(SKILLS_ROOT, "src", name, "SKILL.md"), "utf8");
		expect(source.split(REQUIREMENTS_MARKER).length - 1).toBe(1);
		const dist = readFileSync(resolve(SKILLS_ROOT, "dist/skills", name, "SKILL.md"), "utf8");
		expect(dist.includes(REQUIREMENTS_MARKER)).toBe(false);
	}
});
