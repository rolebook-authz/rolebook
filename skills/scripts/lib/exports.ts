import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { BuildFailure } from "./manifest.js";

const DECLARATION =
	/export\s+(?:declare\s+)?(?:abstract\s+class|class|interface|type|enum|function|const|let)\s+([A-Za-z_$][\w$]*)/g;
const NAME_LIST = /export\s+(?:type\s+)?\{([^}]+)\}/g;
const STAR = /export\s+\*\s+from\s+["']([^"']+)["']/g;

function stripComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
}

function exportedList(inner: string): string[] {
	const names: string[] = [];
	for (const part of inner.split(",")) {
		const cleaned = part.trim().replace(/^type\s+/, "");
		if (cleaned === "") continue;
		const sides = cleaned.split(/\s+as\s+/);
		const name = (sides[1] ?? sides[0] ?? "").trim();
		if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
	}
	return names;
}

function resolveDeclaration(fromFile: string, specifier: string): string | undefined {
	if (!specifier.startsWith(".")) return undefined;
	const base = resolve(dirname(fromFile), specifier);
	const candidates = [
		base,
		`${base}.d.ts`,
		base.replace(/\.js$/, ".d.ts"),
		resolve(base, "index.d.ts"),
	];
	for (const candidate of candidates) {
		if (candidate.endsWith(".d.ts") && existsSync(candidate)) return candidate;
	}
	return undefined;
}

/** Public names declared by one types file, following `export * from`. */
export function namesInFile(file: string, seen = new Set<string>()): Set<string> {
	const names = new Set<string>();
	if (seen.has(file)) return names;
	seen.add(file);
	const source = stripComments(readFileSync(file, "utf8"));
	for (const match of source.matchAll(DECLARATION)) {
		const name = match[1];
		if (name) names.add(name);
	}
	for (const match of source.matchAll(NAME_LIST)) {
		for (const name of exportedList(match[1] ?? "")) names.add(name);
	}
	for (const match of source.matchAll(STAR)) {
		const specifier = match[1];
		if (!specifier) continue;
		const next = resolveDeclaration(file, specifier);
		if (!next) continue;
		for (const name of namesInFile(next, seen)) names.add(name);
	}
	return names;
}

function typesEntries(pkg: { exports?: unknown; types?: unknown }, packageRoot: string): string[] {
	const files: string[] = [];
	const add = (value: unknown) => {
		if (typeof value !== "string" || value === "") return;
		files.push(resolve(packageRoot, value));
	};
	const exportsField = pkg.exports;
	if (exportsField === undefined) {
		add(pkg.types);
		return files;
	}
	const visit = (value: unknown) => {
		if (typeof value === "string") return;
		if (!value || typeof value !== "object") return;
		const record = value as Record<string, unknown>;
		if (typeof record.types === "string") {
			add(record.types);
			return;
		}
		for (const nested of Object.values(record)) visit(nested);
	};
	if (typeof exportsField === "string") return files;
	if (exportsField && typeof exportsField === "object") {
		for (const value of Object.values(exportsField as Record<string, unknown>)) visit(value);
	}
	return files;
}

/** Names exported by a package's public `types` entry points. */
export function readPublicNames(packageRoot: string): Set<string> {
	const pkg = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as {
		exports?: unknown;
		types?: unknown;
	};
	const names = new Set<string>();
	for (const file of typesEntries(pkg, packageRoot)) {
		if (!existsSync(file)) throw new BuildFailure(file, "types entry does not exist");
		for (const name of namesInFile(file)) names.add(name);
	}
	return names;
}

export function mentionNames(names: ReadonlySet<string>): Set<string> {
	return new Set([...names].filter((name) => name.length >= 6));
}
