import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseFrontmatter, parsePluginsFrontmatter } from "../scripts/lib/frontmatter.js";
import { SKILLS_ROOT } from "../scripts/lib/manifest.js";

const expected = JSON.parse(
	readFileSync(resolve(SKILLS_ROOT, "tests/expected-descriptions.json"), "utf8"),
) as Record<string, string>;

function skillFiles(root: string): string[] {
	const files: string[] = [];
	for (const name of readdirSync(root)) {
		const skill = resolve(root, name, "SKILL.md");
		files.push(skill);
	}
	return files.sort();
}

function assertFrontmatter(file: string): void {
	const text = readFileSync(file, "utf8");
	const parsed = parseFrontmatter(text, file);
	const end = text.indexOf("\n---\n", 4);
	const block = text.slice(4, end);
	const plugins = parsePluginsFrontmatter(block, file);
	const yaml = Bun.YAML.parse(block) as {
		name: string;
		description: string;
		license?: string;
		compatibility?: string;
	};
	expect(plugins.name).toBe(yaml.name);
	expect(plugins.description).toBe(yaml.description);
	expect(plugins.license).toBe(yaml.license);
	expect(plugins.compatibility).toBe(yaml.compatibility);
	expect(parsed.license).toBe("Apache-2.0");
	expect(typeof parsed.compatibility).toBe("string");
	expect((parsed.compatibility ?? "").length).toBeGreaterThan(0);
	expect((parsed.compatibility ?? "").length).toBeLessThanOrEqual(500);
	const description = expected[parsed.name];
	if (description === undefined) throw new Error(`missing description for ${parsed.name}`);
	expect(parsed.description).toBe(description);
	expect(parsed.description.includes("Use when")).toBe(true);
}

test("source and dist frontmatter agree with both parsers", () => {
	for (const file of skillFiles(resolve(SKILLS_ROOT, "src"))) assertFrontmatter(file);
	for (const file of skillFiles(resolve(SKILLS_ROOT, "dist/skills"))) assertFrontmatter(file);
});
