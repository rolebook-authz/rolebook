import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "../scripts/build.js";
import { readPublicNames } from "../scripts/lib/exports.js";
import { loadManifest, PACKAGE_DIRS, REPO_ROOT, SKILLS_ROOT } from "../scripts/lib/manifest.js";
import { resolvedSet } from "../scripts/lib/markdown.js";
import {
	apiCheckFor,
	type MethodRule,
	renderApiCheck,
	workspaceApiCheckCompilerOptions,
} from "../scripts/lib/mentions.js";

test("prose API calls typecheck against the public entry points", async () => {
	const out = resolve(SKILLS_ROOT, ".release/api-names");
	try {
		const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
		const result = await build({
			mode: "workspace",
			out,
			src: resolve(SKILLS_ROOT, "src"),
			manifest: resolve(SKILLS_ROOT, "manifest.json"),
		});
		const names = new Map<string, Set<string>>();
		for (const requirement of manifest.requirements) {
			const directory = PACKAGE_DIRS[requirement.package];
			if (!directory) continue;
			names.set(requirement.id, readPublicNames(resolve(SKILLS_ROOT, directory)));
		}
		const rules = new Map<string, MethodRule>();
		for (const file of result.files) {
			if (!file.path.endsWith(".md") || !file.path.startsWith("skills/")) continue;
			const skillName = /^skills\/([^/]+)\//.exec(file.path)?.[1];
			const skill = manifest.skills.find((item) => item.name === skillName);
			if (!skill) continue;
			const kept = result.files
				.filter(
					(item) =>
						item.path.startsWith(`skills/${skill.name}/`) &&
						!item.path.endsWith("/security-rules.md"),
				)
				.flatMap((item) => item.segments.flatMap((segment) => segment.ids));
			const resolved = resolvedSet(manifest, skill.requires, kept);
			const check = apiCheckFor(
				file.segments,
				skill.requires,
				resolved,
				manifest.requirements,
				names,
				file.path,
			);
			for (const rule of check.rules)
				rules.set(`${rule.package}:${rule.name}:${rule.typeName}`, rule);
		}
		expect(rules.size).toBeGreaterThan(0);
		const dir = resolve(out, "check");
		mkdirSync(dir, { recursive: true });
		writeFileSync(resolve(dir, "api-names.ts"), renderApiCheck([...rules.values()]));
		writeFileSync(
			resolve(dir, "tsconfig.json"),
			`${JSON.stringify({ compilerOptions: workspaceApiCheckCompilerOptions(), include: ["api-names.ts"] }, null, "\t")}\n`,
		);
		execFileSync(
			resolve(REPO_ROOT, "node_modules/.bin/tsc"),
			["-p", resolve(dir, "tsconfig.json")],
			{
				cwd: dir,
				stdio: "inherit",
			},
		);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});
