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
import { resolveAll, resolveWorkspace } from "../scripts/lib/requirements.js";

test("the canonical skills support the versions the workspace will ship", async () => {
	const file = resolve(SKILLS_ROOT, "manifest.json");
	const manifest = loadManifest(file);
	expect(manifest.skills.map((skill) => skill.name)).toEqual([...CANONICAL_SKILLS]);
	expect(skillDirectories(resolve(SKILLS_ROOT, "src"))).toEqual([...CANONICAL_SKILLS].sort());
	expect(manifest.components).toEqual({});
	expect(manifest.bundle.repository).toBe("https://github.com/rolebook-authz/rolebook-skills");
	const versions = await resolveAll(manifest, "workspace", SKILLS_ROOT);
	for (const requirement of manifest.requirements) {
		expect(PACKAGE_DIRS[requirement.package]).toBeTruthy();
		const version = versions.get(requirement.id)?.lowest;
		if (!version) throw new Error(requirement.package);
		expect(Bun.semver.satisfies(version, requirement.range)).toBe(true);
		if (requirement.sqliteRange)
			expect(Bun.semver.satisfies(version, requirement.sqliteRange)).toBe(true);
	}
});

test("a workspace range can only use a matching planned change", () => {
	const requirement = {
		id: "core",
		package: "@rolebook/core",
		range: ">=99.0.0 <100.0.0",
		words: [],
		label: "Core",
	};
	const oldVersion = JSON.parse(
		readFileSync(resolve(SKILLS_ROOT, "../package.json"), "utf8"),
	).version;
	const release = { name: requirement.package, oldVersion, newVersion: "99.0.0" };
	expect(resolveWorkspace(requirement, SKILLS_ROOT, [release]).lowest).toBe("99.0.0");
	const companion = { ...requirement, sqliteRange: ">=99.1.0 <100.0.0" };
	expect(() => resolveWorkspace(companion, SKILLS_ROOT, [release])).toThrow(/SQLite requirement/);
	expect(
		resolveWorkspace(companion, SKILLS_ROOT, [{ ...release, newVersion: "99.1.0" }]).lowest,
	).toBe("99.1.0");
	expect(() => resolveWorkspace(requirement, SKILLS_ROOT)).toThrow(/does not satisfy/);
	expect(() =>
		resolveWorkspace(requirement, SKILLS_ROOT, [{ ...release, name: "unrelated" }]),
	).toThrow(/does not satisfy/);
	expect(() =>
		resolveWorkspace(requirement, SKILLS_ROOT, [{ ...release, oldVersion: "0.0.0" }]),
	).toThrow(/does not match/);
	expect(() =>
		resolveWorkspace(requirement, SKILLS_ROOT, [{ ...release, newVersion: "100.0.0" }]),
	).toThrow(/does not satisfy/);
});

test("SQLite examples require 2.x and companion floors do not change PostgreSQL setups", () => {
	const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
	const adapter = manifest.requirements.find((item) => item.id === "sharing-sqlite");
	expect(adapter?.range).toBe(">=2.0.0 <3.0.0");
	const metadata = JSON.parse(readFileSync(resolve(SKILLS_ROOT, "dist/REQUIREMENTS.json"), "utf8"));
	expect(metadata.sqlitePeers).toEqual({
		"@rolebook/better-auth": ">=1.3.0 <2.0.0",
		"@rolebook/sharing-clerk": ">=1.2.0 <2.0.0",
		"@rolebook/sharing-workos": ">=1.2.0 <2.0.0",
		"@rolebook/teams": ">=1.2.0 <2.0.0",
	});
	const sharing = metadata.skills["rolebook-add-sharing"];
	expect(sharing["@rolebook/sharing-sqlite"]).toBe(adapter?.range);
	expect(sharing["@rolebook/sharing-postgres"]).toBe(">=1.3.1 <2.0.0");
	for (const name of Object.keys(metadata.sqlitePeers)) {
		const previous = name === "@rolebook/better-auth" ? "1.2.0" : "1.1.0";
		expect(Bun.semver.satisfies(previous, sharing[name])).toBe(true);
		expect(Bun.semver.satisfies(previous, metadata.sqlitePeers[name])).toBe(false);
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
