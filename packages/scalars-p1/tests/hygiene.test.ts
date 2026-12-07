import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");

function sources(): [string, string][] {
	return readdirSync(SRC)
		.filter((file) => file.endsWith(".ts"))
		.map((file) => [file, readFileSync(join(SRC, file), "utf8")]);
}

function code(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/\/\/.*$/gm, "")
		.replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
}

describe("package hygiene", () => {
	test("the manifest is publishable, dependency-free and ships its licence files and fixtures", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(manifest.name).toBe("@rolebook/scalars-p1");
		expect(manifest.private).toBeUndefined();
		expect(manifest.publishConfig).toEqual({ access: "public", provenance: true });
		expect(manifest.license).toBe("Apache-2.0");
		expect(manifest.sideEffects).toBe(false);
		expect(manifest.type).toBe("module");
		for (const field of [
			"dependencies",
			"devDependencies",
			"peerDependencies",
			"optionalDependencies",
		])
			expect(manifest[field]).toBeUndefined();
		expect(manifest.exports).toEqual({
			".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
			"./fixtures/p1-v1.json": "./fixtures/p1-v1.json",
		});
		expect(manifest.files).toEqual(["dist", "fixtures", "README.md", "LICENSE", "NOTICE"]);
	});

	test("LICENSE and NOTICE match the repository's package convention", () => {
		const sibling = join(ROOT, "..", "migrate");
		for (const name of ["LICENSE", "NOTICE"])
			expect(readFileSync(join(ROOT, name), "utf8")).toBe(
				readFileSync(join(sibling, name), "utf8"),
			);
	});

	test("src imports only its own files", () => {
		for (const [file, text] of sources()) {
			const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
				(match) => match[1],
			);
			for (const specifier of specifiers)
				expect({ file, specifier, local: specifier?.startsWith("./") }).toEqual({
					file,
					specifier,
					local: true,
				});
			expect(text).not.toMatch(/\brequire\s*\(/);
		}
	});

	test("src never delegates number or JSON parsing to the host, and uses no I/O or clocks", () => {
		const forbidden =
			/\bNumber\s*\(|\b(?:parseFloat|parseInt|JSON|eval|Function|TextDecoder|process|Bun|Deno|fetch|setTimeout|setInterval|Date|performance)\b|Math\.random/;
		for (const [file, text] of sources())
			expect({ file, match: forbidden.exec(code(text))?.[0] }).toEqual({ file, match: undefined });
	});

	test("src never writes an em dash", () => {
		for (const [, text] of sources()) expect(text.includes("—")).toBe(false);
	});
});
