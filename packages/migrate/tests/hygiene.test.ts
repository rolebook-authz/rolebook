import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");

function sources(directory = SRC): [string, string][] {
	return readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts"))
		.sort()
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
		expect(manifest.peerDependencies).toEqual({ "@rolebook/core": "^1.0.0" });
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

	test("the checks below cover nested source files", () => {
		const files = sources().map(([file]) => file);
		expect(files).toContain("index.ts");
		expect(files).toContain(join("casbin", "index.ts"));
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
			for (const specifier of specifiers) {
				if (/^\.\.?\//.test(specifier ?? "")) {
					// A relative import stays inside src.
					const target = relative(SRC, join(SRC, dirname(file), specifier as string));
					expect({ file, outside: target.startsWith("..") }).toEqual({ file, outside: false });
					continue;
				}
				expect([`${file}: @rolebook/core`, `${file}: node:crypto`]).toContain(
					`${file}: ${specifier}`,
				);
			}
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
