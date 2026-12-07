// Validates docs/site/ MDX frontmatter, allowed custom MDX components, and meta.json navigation
// trees so public docs PRs cannot break the private rolebook-website build silently.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DOCS_SITE = join(REPO, "docs", "site");

/** The exact custom MDX components provided by rolebook-website (src/components/docs/mdx.tsx). */
const ALLOWED_MDX_COMPONENTS = new Set(["Callout", "Card", "Cards", "InstallNote"]);

function walk(dir: string, predicate: (name: string) => boolean): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...walk(full, predicate));
		else if (predicate(entry.name)) files.push(full);
	}
	return files.sort();
}

function checkMdxFile(file: string): string[] {
	const errors: string[] = [];
	const rel = relative(REPO, file);
	const raw = readFileSync(file, "utf8");

	const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
	if (!fmMatch) {
		errors.push(`${rel}: missing YAML frontmatter (--- ... ---)`);
		return errors;
	}
	const fm = fmMatch[1] ?? "";
	if (!/^title:\s*.+/m.test(fm)) {
		errors.push(`${rel}: frontmatter missing required "title"`);
	}
	if (!/^description:\s*.+/m.test(fm)) {
		errors.push(`${rel}: frontmatter missing required "description"`);
	}

	const body = fmMatch[2] ?? "";
	const fmLines = (raw.slice(0, raw.length - body.length).match(/\n/g) ?? []).length;
	const lines = body.split("\n");
	let inFence: string | undefined;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const fenceMatch = /^(`{3,}|~{3,})/.exec(line.trimStart());
		if (fenceMatch) {
			const marker = fenceMatch[1] ?? "";
			if (!inFence) inFence = marker[0];
			else if (inFence === marker[0]) inFence = undefined;
			continue;
		}
		if (inFence) continue;
		// Strip inline code spans so TypeScript generics like `<Record<string, unknown>>` are ignored.
		const prose = line.replace(/`[^`]*`/g, "");
		for (const tagMatch of prose.matchAll(/<\/?([A-Z][A-Za-z0-9]*)\b/g)) {
			const component = tagMatch[1] ?? "";
			if (!ALLOWED_MDX_COMPONENTS.has(component)) {
				errors.push(
					`${rel}:${fmLines + i + 1}: unknown MDX component <${component}> (allowed: ${[...ALLOWED_MDX_COMPONENTS].join(", ")})`,
				);
			}
		}
	}
	return errors;
}

function checkMetaFile(file: string): string[] {
	const errors: string[] = [];
	const rel = relative(REPO, file);
	const dir = dirname(file);
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		errors.push(`${rel}: invalid JSON (${String(error)})`);
		return errors;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		errors.push(`${rel}: expected a JSON object`);
		return errors;
	}
	const pages = (parsed as { pages?: unknown }).pages;
	if (!Array.isArray(pages)) return errors;
	for (const entry of pages) {
		if (typeof entry !== "string") {
			errors.push(`${rel}: non-string entry in pages`);
			continue;
		}
		// Skip Fumadocs section headers (---Title---), spread markers (...), and external links ([Label](url)).
		if (
			entry.startsWith("---") ||
			entry === "..." ||
			entry.startsWith("...") ||
			entry.startsWith("!") ||
			entry.startsWith("[")
		) {
			continue;
		}
		const asPage = join(dir, `${entry}.mdx`);
		const asFolder = join(dir, entry, "index.mdx");
		const asFolderMeta = join(dir, entry, "meta.json");
		if (!existsSync(asPage) && !existsSync(asFolder) && !existsSync(asFolderMeta)) {
			errors.push(`${rel}: pages entry "${entry}" does not match ${entry}.mdx or ${entry}/`);
		}
	}
	return errors;
}

function main(): number {
	const mdxFiles = walk(DOCS_SITE, (name) => name.endsWith(".mdx"));
	const metaFiles = walk(DOCS_SITE, (name) => name === "meta.json");
	const errors = [...mdxFiles.flatMap(checkMdxFile), ...metaFiles.flatMap(checkMetaFile)];
	if (errors.length > 0) {
		for (const error of errors) console.error(error);
		console.error(`\n${errors.length} problem(s) in docs/site MDX and meta.json.`);
		return 1;
	}
	console.log(
		`Docs MDX OK: ${mdxFiles.length} MDX page(s) and ${metaFiles.length} meta.json file(s) verified.`,
	);
	return 0;
}

if (import.meta.main) process.exit(main());
