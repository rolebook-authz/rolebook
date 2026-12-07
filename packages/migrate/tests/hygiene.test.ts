import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");

function sources(directory = SRC): [string, string][] {
	return readdirSync(directory)
		.filter((file) => file.endsWith(".ts"))
		.map((file) => [file, readFileSync(join(directory, file), "utf8")]);
}

describe("A12: package hygiene", () => {
	test("no runtime or development dependency beyond the @rolebook/core peer", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(manifest.dependencies).toBeUndefined();
		expect(manifest.optionalDependencies).toBeUndefined();
		expect(manifest.peerDependencies).toEqual({ "@rolebook/core": "^4.0.0" });
		expect(manifest.devDependencies).toBeUndefined();
	});

	test("test modules import only local files, Rolebook and the built-in test utilities", () => {
		for (const [, text] of sources(join(ROOT, "tests"))) {
			for (const match of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"'\r\n]+)["']/g)) {
				const specifier = match[1] as string;
				if (specifier.startsWith("./") || specifier.startsWith("../")) continue;
				expect(["@rolebook/core", "bun:test", "node:crypto", "node:fs", "node:path"]).toContain(
					specifier,
				);
			}
			expect(text).not.toMatch(/\brequire\s*\(/);
		}
	});

	test("src never evaluates dynamic code", () => {
		for (const [, text] of sources()) {
			expect(text).not.toMatch(/new Function|\beval\s*\(/);
		}
	});

	test("src imports only @rolebook/core, node:crypto and its own files", () => {
		for (const [file, text] of sources()) {
			const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"'\r\n]+)["']/g)].map(
				(match) => match[1],
			);
			for (const specifier of specifiers)
				expect([`${file}: @rolebook/core`, `${file}: node:crypto`]).toContain(
					specifier?.startsWith("./") ? `${file}: @rolebook/core` : `${file}: ${specifier}`,
				);
			expect(text).not.toMatch(/\brequire\s*\(/);
		}
	});

	test("src uses no file-system, network, process or timer API", () => {
		const forbidden =
			/\b(?:process|Bun|Deno|fetch|XMLHttpRequest|WebSocket|setTimeout|setInterval|setImmediate|queueMicrotask|performance|Date|Math\.random|crypto\.getRandomValues|eval|Function)\b/;
		for (const [file, text] of sources()) {
			const code = text
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/.*$/gm, "")
				.replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
			expect({ file, match: forbidden.exec(code)?.[0] }).toEqual({ file, match: undefined });
		}
	});

	test("src never writes an em dash", () => {
		for (const [, text] of sources()) expect(text.includes("\u2014")).toBe(false);
	});
});
