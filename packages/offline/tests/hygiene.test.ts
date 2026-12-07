import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as offline from "../src/index.js";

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
	test("the public runtime surface is exactly the two constructors", () => {
		expect(Object.keys(offline).sort()).toEqual(["createOfflineIssuer", "createOfflineVerifier"]);
	});

	test("dependencies: the shared P1 scanner at runtime, Core as a peer, nothing else", () => {
		const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(manifest.dependencies).toEqual({ "@rolebook/scalars-p1": "workspace:*" });
		expect(manifest.peerDependencies).toEqual({ "@rolebook/core": "^1.0.0" });
		expect(manifest.devDependencies).toBeUndefined();
		expect(manifest.optionalDependencies).toBeUndefined();
	});

	test("src imports only @rolebook/core, the P1 scanner, node:crypto and its own files", () => {
		const allowed = new Set(["@rolebook/core", "@rolebook/scalars-p1", "node:crypto"]);
		for (const [file, text] of sources()) {
			const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
				(match) => match[1] ?? "",
			);
			for (const specifier of specifiers)
				expect({ file, ok: specifier.startsWith("./") || allowed.has(specifier) }).toEqual({
					file,
					ok: true,
				});
			expect(text).not.toMatch(/\brequire\s*\(/);
		}
	});

	test("no external authorization engine, JSON fallback parser, ambient time or randomness", () => {
		const forbidden =
			/\b(?:JSON\.parse|process|Bun|Deno|fetch|XMLHttpRequest|WebSocket|setTimeout|setInterval|setImmediate|performance|Date|Math\.random|getRandomValues|eval|Function|[Cc]asbin|[Oo]pen[Ff][Gg][Aa]|[Cc]erbos)\b/;
		for (const [file, text] of sources())
			expect({ file, match: forbidden.exec(code(text))?.[0] }).toEqual({ file, match: undefined });
	});

	test("no default store, clock, crypto or qualification: every adapter is required", () => {
		const required = ["roots", "clock", "state", "crypto", "qualification"];
		for (const missing of required) {
			const config: Record<string, unknown> = {
				roots: [
					{
						rootId: "root",
						kid: "root-kid",
						publicKey: new Uint8Array(32).fill(1),
						issuer: "issuer",
						authorityScope: "scope",
						audience: "audience",
					},
				],
				clock: { now: () => undefined },
				state: { read() {}, finalize() {}, installLease() {} },
				crypto: { verify: async () => false },
				qualification: "ui_only",
			};
			expect(() => offline.createOfflineVerifier(config as never)).not.toThrow();
			delete config[missing];
			expect(() => offline.createOfflineVerifier(config as never)).toThrow(TypeError);
		}
		const config = readFileSync(join(SRC, "config.ts"), "utf8");
		expect(config).not.toMatch(/\?\?\s*"enforcement_qualified"/);
	});

	test("src never writes an em dash", () => {
		for (const [, text] of sources()) expect(text.includes("—")).toBe(false);
	});
});
