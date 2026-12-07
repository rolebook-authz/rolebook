import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { BuildFailure, SKILLS_ROOT } from "./lib/manifest.js";
import { fencesOf } from "./lib/markdown.js";

function posix(path: string): string {
	const normalized = path.split(sep).join("/");
	return normalized.startsWith(".") ? normalized : `./${normalized}`;
}

function skillMarkdown(skillDir: string): string[] {
	const files = [resolve(skillDir, "SKILL.md")];
	const references = resolve(skillDir, "references");
	for (const name of readdirSync(references)
		.filter((entry) => entry.endsWith(".md"))
		.sort()) {
		files.push(resolve(references, name));
	}
	return files;
}

export function extractSnippets(from: string, to: string): void {
	const source = resolve(from);
	const destination = resolve(to);
	const skillsDir = resolve(source, "skills");
	rmSync(destination, { recursive: true, force: true });
	mkdirSync(destination, { recursive: true });
	const snippetsConfig = resolve(SKILLS_ROOT, "tsconfig.snippets.json");
	const globals = resolve(SKILLS_ROOT, "tests/snippet-globals.d.ts");
	for (const name of readdirSync(skillsDir).sort()) {
		const skillDir = resolve(skillsDir, name);
		const outDir = resolve(destination, name);
		mkdirSync(outDir, { recursive: true });
		const written = new Map<string, string>();
		let unnamed = 0;
		for (const file of skillMarkdown(skillDir)) {
			const text = readFileSync(file, "utf8");
			for (const fence of fencesOf(text)) {
				if (fence.lang !== "ts" || fence.noCheck) continue;
				let relativeName = fence.file;
				if (relativeName === undefined) {
					unnamed += 1;
					relativeName = `__block${unnamed}.ts`;
				}
				const previous = written.get(relativeName);
				if (previous !== undefined && previous !== fence.body) {
					throw new BuildFailure(
						relativeName,
						`two blocks in ${name} share file= with different content`,
					);
				}
				if (previous === fence.body) continue;
				written.set(relativeName, fence.body);
				const target = resolve(outDir, relativeName);
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, fence.body.endsWith("\n") ? fence.body : `${fence.body}\n`);
			}
		}
		const extendsPath = posix(relative(outDir, snippetsConfig));
		const globalsPath = posix(relative(outDir, globals));
		const config = `{ "extends": ${JSON.stringify(extendsPath)}, "include": ["**/*.ts", ${JSON.stringify(globalsPath)}] }\n`;
		writeFileSync(resolve(outDir, "tsconfig.json"), config);
	}
}

function flag(argv: readonly string[], name: string, fallback: string): string {
	const index = argv.indexOf(name);
	const value = index === -1 ? undefined : argv[index + 1];
	if (index !== -1 && (!value || value.startsWith("--"))) {
		throw new BuildFailure(name, "missing value");
	}
	return value ?? fallback;
}

export function main(argv: readonly string[]): number {
	try {
		extractSnippets(
			resolve(SKILLS_ROOT, flag(argv, "--from", "dist")),
			resolve(SKILLS_ROOT, flag(argv, "--to", ".snippets")),
		);
		return 0;
	} catch (error) {
		if (error instanceof BuildFailure) {
			console.error(`${error.file}: ${error.reason}`);
			return 1;
		}
		throw error;
	}
}

if (import.meta.main) {
	process.exit(main(process.argv.slice(2)));
}
