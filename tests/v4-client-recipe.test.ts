import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const recipe = join(root, "packages/client/typecheck");

function run(command: string, args: string[], cwd: string): void {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed in ${cwd}\n${result.stdout}\n${result.stderr}`,
		);
	}
}

describe("typed sharing client recipe", () => {
	test("the readme uses the catalog's roles and actions and the client does not import the server", () => {
		const catalog = readFileSync(join(recipe, "resource-catalog.ts"), "utf8");
		const readme = readFileSync(join(root, "packages/client/README.md"), "utf8");
		const consumer = readFileSync(join(recipe, "consumer.ts"), "utf8");
		for (const token of [
			"document_editor",
			"document_viewer",
			"folder_manager",
			"document:comment",
			"folder:list",
		]) {
			expect(catalog).toContain(token);
			expect(readme).toContain(token);
		}
		expect(consumer).not.toContain("server-definition");
		expect(consumer).toContain("createSharingClient({");
		const manifest = JSON.parse(
			readFileSync(join(root, "packages/client/package.json"), "utf8"),
		) as {
			peerDependencies?: { "@rolebook/sharing"?: string };
			peerDependenciesMeta?: { "@rolebook/sharing"?: { optional?: boolean } };
		};
		expect(manifest.peerDependencies?.["@rolebook/sharing"]).toBeDefined();
		expect(manifest.peerDependenciesMeta?.["@rolebook/sharing"]?.optional).not.toBe(true);
	});

	test("the browser bundle of the client does not contain the server or sharing runtime", async () => {
		for (const directory of [".", "packages/sharing", "packages/http", "packages/client"]) {
			run(process.execPath, ["run", "build"], join(root, directory));
		}
		const outdir = mkdtempSync(join(tmpdir(), "rolebook-client-bundle-"));
		try {
			const result = await Bun.build({
				entrypoints: [join(root, "packages/client/dist/index.js")],
				target: "browser",
				format: "esm",
				packages: "bundle",
				minify: false,
				outdir,
			});
			expect(result.success, result.logs.map((log) => log.message).join("\n")).toBe(true);
			const output = result.outputs.map((item) => readFileSync(item.path, "utf8")).join("\n");
			for (const needle of [
				'from "node:',
				'from "bun:',
				"@rolebook/sharing",
				"@rolebook/server",
				"server-definition",
			]) {
				expect(output).not.toContain(needle);
			}
		} finally {
			rmSync(outdir, { recursive: true, force: true });
		}
	});

	test(
		"the recipe typechecks against packed declarations",
		() => {
			for (const directory of [".", "packages/sharing", "packages/http", "packages/client"]) {
				run(process.execPath, ["run", "build"], join(root, directory));
			}
			const work = mkdtempSync(join(tmpdir(), "rolebook-client-packed-"));
			try {
				const tarballs: Record<string, string> = {};
				for (const directory of [".", "packages/sharing", "packages/http", "packages/client"]) {
					const packed = join(work, "tarballs", directory === "." ? "core" : directory);
					mkdirSync(packed, { recursive: true });
					run(process.execPath, ["pm", "pack", "--destination", packed], join(root, directory));
					const file = readdirSync(packed).find((entry) => entry.endsWith(".tgz"));
					if (!file) throw new Error(`no tarball for ${directory}`);
					const manifest = JSON.parse(
						readFileSync(join(root, directory, "package.json"), "utf8"),
					) as { name: string };
					tarballs[manifest.name] = join(packed, file);
				}
				const consumer = join(work, "consumer");
				mkdirSync(consumer, { recursive: true });
				const dependencies = Object.fromEntries(
					Object.entries(tarballs).map(([name, file]) => [name, `file:${file}`]),
				);
				writeFileSync(
					join(consumer, "package.json"),
					JSON.stringify({ private: true, type: "module", dependencies, overrides: dependencies }),
				);
				run(process.execPath, ["install"], consumer);
				cpSync(recipe, join(consumer, "typecheck"), { recursive: true });
				const compilerOptions = {
					target: "ES2022",
					module: "ESNext",
					moduleResolution: "bundler",
					strict: true,
					noEmit: true,
					skipLibCheck: false,
					lib: ["ES2022", "DOM"],
					types: [],
					verbatimModuleSyntax: true,
					isolatedModules: true,
				};
				writeFileSync(
					join(consumer, "typecheck/tsconfig.json"),
					JSON.stringify({
						compilerOptions,
						include: ["resource-catalog.ts", "server-definition.ts", "consumer.ts"],
					}),
				);
				writeFileSync(
					join(consumer, "typecheck/tsconfig.leak.json"),
					JSON.stringify({
						compilerOptions,
						include: ["resource-catalog.ts", "server-definition.ts", "leak.ts"],
					}),
				);
				const tsc = join(root, "node_modules/typescript/bin/tsc");
				run(process.execPath, [tsc, "-p", "typecheck/tsconfig.json"], consumer);
				run(process.execPath, [tsc, "-p", "typecheck/tsconfig.leak.json"], consumer);
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		},
		{ timeout: 120_000 },
	);
});
