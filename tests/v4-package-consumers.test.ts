import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import {
	aiPackageImportFailures,
	applicableRecipes,
	assertOutsideCheckout,
	buildOrder,
	consumerFixtures,
	NORMAL_PEER_RECIPES,
	peerRangeFailures,
	peerVersionSets,
	peerWarningFailures,
	recipeTreeFailures,
	refusedInstallFailures,
	runJobs,
	selectionMode,
	unresolvedSpecifiers,
	unscopedCoreManifestFailures,
	unscopedCoreSourceFailures,
	verifyPackageConsumers,
	workspacePackages,
} from "../.github/scripts/package-consumers";
import { nonWorkspaceDirectories } from "../.github/scripts/selection";

const fixtureRoot = join(import.meta.dir, "../.github/fixtures/package-consumers");

function packageRoot(name: string, manifest: unknown, files: Record<string, string>): string {
	const root = mkdtempSync(join(tmpdir(), "pkg-consumer-"));
	mkdirSync(join(root, "packages/demo/dist"), { recursive: true });
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ private: true, workspaces: ["packages/*"] }),
	);
	writeFileSync(join(root, "packages/demo/package.json"), JSON.stringify(manifest));
	for (const [path, contents] of Object.entries(files)) {
		writeFileSync(join(root, "packages/demo", path), contents);
	}
	writeFileSync(
		join(root, "matrix.json"),
		JSON.stringify({
			schemaVersion: 1,
			npmVersionFloor: "10.0.0",
			typesNode: "26.6.5",
			externalPeers: {},
			exports: {
				[name]: { ".": { profile: "server", value: "value", type: "Value" } },
			},
		}),
	);
	return root;
}

const validManifest = {
	name: "synthetic-ok",
	version: "1.0.0",
	license: "Apache-2.0",
	type: "module",
	exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
	files: ["dist"],
	scripts: { build: "true" },
};

describe("packed package consumers", () => {
	test("workspace and file specifiers are rejected", () => {
		expect(
			unresolvedSpecifiers({
				name: "demo",
				dependencies: { "@rolebook/core": "workspace:*" },
				peerDependencies: { hono: "file:../hono" },
			}),
		).toEqual([
			"demo dependencies.@rolebook/core is workspace:*",
			"demo peerDependencies.hono is file:../hono",
		]);
	});

	test("a packed manifest that names the unscoped rolebook package fails", () => {
		expect(
			unscopedCoreManifestFailures({
				name: "@rolebook/cli",
				dependencies: { "@rolebook/core": "^4.0.0" },
				peerDependencies: { "@rolebook/core": "^4.0.0" },
				publishConfig: { access: "public", peerDependencies: { "@rolebook/core": "^4.1.0" } },
			}),
		).toEqual([]);
		expect(
			unscopedCoreManifestFailures({
				dependencies: { rolebook: "^4.0.0" },
				optionalDependencies: { rolebook: "^4.0.0" },
				peerDependencies: { rolebook: "^4.0.0" },
				devDependencies: { rolebook: "^4.0.0" },
				peerDependenciesMeta: { rolebook: { optional: true } },
				overrides: { rolebook: "file:." },
				publishConfig: { peerDependencies: { rolebook: "^4.1.0" } },
			}),
		).toEqual(
			[
				"dependencies",
				"optionalDependencies",
				"peerDependencies",
				"devDependencies",
				"peerDependenciesMeta",
				"overrides",
				"publishConfig.peerDependencies",
			].map(
				(field) =>
					`package: ${field}.rolebook names the unrelated npm package; depend on @rolebook/core`,
			),
		);
	});

	test("a packed declaration, module, or scaffold template that imports unscoped rolebook fails", () => {
		const clean = [
			{ path: "dist/index.d.ts", text: 'import type { Authorizer } from "@rolebook/core";\n' },
			{ path: "dist/bin.js", text: 'const bin = "rolebook";\nconst tag = "rolebook/core-v4";\n' },
			{
				path: "dist/templates.js",
				text: 'export const t = `import { definePolicy } from "@rolebook/core/authoring";`;\n',
			},
			{ path: "LICENSE", text: 'import { definePolicy } from "rolebook";\n' },
		];
		expect(unscopedCoreSourceFailures("@rolebook/cli", clean)).toEqual([]);
		const stale = [
			{ path: "dist/index.d.ts", text: 'import type { Authorizer } from "rolebook";\n' },
			{ path: "dist/lazy.js", text: 'const core = await import("rolebook");\n' },
			{ path: "dist/require.cjs", text: "const core = require('rolebook/authoring');\n" },
			{ path: "dist/side.mjs", text: 'import "rolebook/middleware/hono";\n' },
			{ path: "dist/ambient.d.ts", text: 'declare module "rolebook" {}\n' },
			{
				path: "dist/templates.js",
				text: "export const t = `import { definePolicy } from 'rolebook';`;\n",
			},
			{ path: "README.md", text: '```ts\nimport { definePolicy } from "rolebook";\n```\n' },
		];
		expect(unscopedCoreSourceFailures("@rolebook/cli", stale)).toEqual(
			stale.map(
				(file) =>
					`@rolebook/cli: ${file.path} imports the unrelated npm package rolebook; import @rolebook/core`,
			),
		);
	});

	test("selection files skip the apps and native SDKs that affected.json declares", () => {
		expect([...nonWorkspaceDirectories()].sort()).toEqual([
			"experiments",
			"scripts/docs",
			"sdks/go",
			"sdks/python",
			"sdks/rust",
			"verification/comparison/cedar",
			"verification/comparison/missing-facts",
		]);
		const root = mkdtempSync(join(tmpdir(), "pkg-consumer-policy-"));
		const policy = join(root, "affected.json");
		writeFileSync(
			policy,
			JSON.stringify({
				components: {
					".": {},
					"packages/a": {},
					site: {},
					"sdks/swift": { native: true },
				},
				workspaces: [".", "packages/a", "sdks/swift"],
				excluded: ["apps/admin"],
			}),
		);
		expect([...nonWorkspaceDirectories(policy)].sort()).toEqual([
			"apps/admin",
			"sdks/swift",
			"site",
		]);
	});

	test("an empty selection is a recorded skip", async () => {
		const root = packageRoot("synthetic-ok", validManifest, {});
		const selection = join(root, "selected.json");
		writeFileSync(selection, "[]\n");
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "selection", directories: [] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.skipped).toBe(true);
		expect(result.ok).toBe(true);
	});

	test("a missing export target fails", async () => {
		const root = packageRoot(
			"synthetic-ok",
			{
				...validManifest,
				exports: { ".": { types: "./dist/missing.d.ts", import: "./dist/index.js" } },
			},
			{
				"dist/index.js": "export const value = 1;\n",
				"dist/index.d.ts": "export declare const value: number;\nexport type Value = number;\n",
			},
		);
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.ok).toBe(false);
		expect(result.failures.join("\n")).toContain("missing.d.ts");
	});

	test("a declaration that omits the exported value fails", async () => {
		const root = packageRoot("synthetic-ok", validManifest, {
			"dist/index.js": "export const value = 1;\n",
			"dist/index.d.ts": "export {};\n",
		});
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.ok).toBe(false);
		expect(result.failures.join("\n")).toContain("value");
	}, 30_000);

	test("a packed tarball that depends on or imports unscoped rolebook fails", async () => {
		const root = packageRoot(
			"synthetic-ok",
			{ ...validManifest, peerDependencies: { rolebook: "^4.0.0" } },
			{
				"dist/index.js": "export const value = 1;\n",
				"dist/index.d.ts":
					'import type { Authorizer } from "rolebook";\nexport declare const value: number;\nexport type Value = Authorizer;\n',
			},
		);
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.ok).toBe(false);
		expect(result.failures).toContain(
			"synthetic-ok: peerDependencies.rolebook names the unrelated npm package; depend on @rolebook/core",
		);
		expect(result.failures).toContain(
			"synthetic-ok: dist/index.d.ts imports the unrelated npm package rolebook; import @rolebook/core",
		);
	});

	test("native SDK directories are not npm workspaces", async () => {
		const root = mkdtempSync(join(tmpdir(), "pkg-consumer-sdks-"));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ private: true, workspaces: ["packages/*"] }),
		);
		writeFileSync(
			join(root, "matrix.json"),
			JSON.stringify({
				schemaVersion: 1,
				npmVersionFloor: "10.0.0",
				externalPeers: {},
				exports: {},
			}),
		);
		const skipped = await verifyPackageConsumers({
			root,
			mode: { kind: "selection", directories: ["sdks/python", "sdks/go", "sdks/rust"] },
			matrixPath: join(root, "matrix.json"),
		});
		expect(skipped.skipped).toBe(true);
		expect(skipped.ok).toBe(true);
		const unknown = await verifyPackageConsumers({
			root,
			mode: { kind: "selection", directories: ["sdks/python", "not-a-package"] },
			matrixPath: join(root, "matrix.json"),
		});
		expect(unknown.ok).toBe(false);
		expect(unknown.failures.join("\n")).toContain("not-a-package");
	});

	test("scripts/docs is not a package, and a peer range must include the packed version", async () => {
		const root = mkdtempSync(join(tmpdir(), "pkg-consumer-docs-"));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ private: true, workspaces: ["packages/*"] }),
		);
		const skipped = await verifyPackageConsumers({
			root,
			mode: { kind: "selection", directories: ["scripts/docs"] },
			matrixPath: join(import.meta.dir, "../.github/ci/package-consumers.json"),
		});
		expect(skipped.skipped).toBe(true);
		expect(skipped.ok).toBe(true);
		const unknown = await verifyPackageConsumers({
			root,
			mode: { kind: "selection", directories: ["packages/missing"] },
			matrixPath: join(import.meta.dir, "../.github/ci/package-consumers.json"),
		});
		expect(unknown.ok).toBe(false);
		expect(unknown.failures.join("\n")).toContain("packages/missing");
		expect(
			peerRangeFailures(
				[
					{
						directory: "packages/b",
						name: "syn-b",
						manifest: {
							name: "syn-b",
							version: "1.0.0",
							peerDependencies: { "syn-a": "^9.0.0" },
						},
					},
					{
						directory: "packages/a",
						name: "syn-a",
						manifest: { name: "syn-a", version: "1.0.0" },
					},
				],
				{},
			),
		).toEqual(["syn-b peer syn-a ^9.0.0 excludes 1.0.0"]);
		const external = {
			directory: "packages/c",
			name: "syn-c",
			manifest: { name: "syn-c", version: "1.0.0", peerDependencies: { hono: "^4.1.0 || ^5.0.3" } },
		};
		expect(peerRangeFailures([external], {})).toEqual([]);
		expect(peerRangeFailures([external], { hono: "5.0.5" }, { hono: ["4.1.0", "5.0.3"] })).toEqual(
			[],
		);
		expect(peerRangeFailures([external], { hono: "5.0.5" }, { hono: ["4.0.0", "5.0.2"] })).toEqual([
			"syn-c peer hono ^4.1.0 || ^5.0.3 excludes 4.0.0",
			"syn-c peer hono ^4.1.0 || ^5.0.3 excludes 5.0.2",
		]);
	});

	test("a packed dependency range that excludes the built version fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "pkg-consumer-range-"));
		mkdirSync(join(root, "packages/a/dist"), { recursive: true });
		mkdirSync(join(root, "packages/b/dist"), { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ private: true, workspaces: ["packages/*"] }),
		);
		const files = {
			"dist/index.js": "export const value = 1;\n",
			"dist/index.d.ts": "export declare const value: number;\nexport type Value = number;\n",
		};
		for (const [path, contents] of Object.entries(files)) {
			writeFileSync(join(root, "packages/a", path), contents);
			writeFileSync(join(root, "packages/b", path), contents);
		}
		writeFileSync(
			join(root, "packages/a/package.json"),
			JSON.stringify({ ...validManifest, name: "syn-a", scripts: { build: "true" } }),
		);
		writeFileSync(
			join(root, "packages/b/package.json"),
			JSON.stringify({
				...validManifest,
				name: "syn-b",
				dependencies: { "syn-a": "^9.0.0" },
				scripts: { build: "true" },
			}),
		);
		writeFileSync(
			join(root, "matrix.json"),
			JSON.stringify({
				schemaVersion: 1,
				npmVersionFloor: "10.0.0",
				typesNode: "26.6.5",
				externalPeers: {},
				exports: {
					"syn-a": { ".": { profile: "server", value: "value", type: "Value" } },
					"syn-b": { ".": { profile: "server", value: "value", type: "Value" } },
				},
			}),
		);
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["syn-b"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.ok).toBe(false);
		expect(result.failures.join("\n")).toContain("syn-b dependency syn-a ^9.0.0 excludes");
	});

	test("a valid packed ESM package typechecks in a fresh consumer", async () => {
		const root = packageRoot("synthetic-ok", validManifest, {
			"dist/index.js": "export const value = 1;\n",
			"dist/index.d.ts": "export declare const value: number;\nexport type Value = number;\n",
		});
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.failures).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.packages[0]?.name).toBe("synthetic-ok");
	}, 30_000);

	describe("archive reads", () => {
		const operations = [
			{ flag: "-xOf", operation: "manifest read" },
			{ flag: "-xzf", operation: "extraction" },
			{ flag: "-tzf", operation: "file listing" },
		] as const;

		/** Runs the real `tar`, then reports `exitCode` and `stderr` for the one failing operation. */
		async function verifyWithTar(
			failing: { flag: string; exitCode: number; stderr: string } | undefined,
			keep: boolean,
		) {
			const workParent = mkdtempSync(join(tmpdir(), "pkg-consumer-work-"));
			const root = packageRoot("synthetic-ok", validManifest, {
				"dist/index.js": "export const value = 1;\n",
				"dist/index.d.ts": "export declare const value: number;\nexport type Value = number;\n",
			});
			const flags: string[] = [];
			let output: string | undefined;
			const runTar = async (args: readonly string[], cwd: string) => {
				const [flag = "", archive = ""] = args;
				flags.push(flag);
				const real = Bun.spawnSync(["tar", ...args], { cwd });
				const stdout = real.stdout.toString();
				if (flag !== failing?.flag) {
					return { exitCode: real.exitCode, stdout, stderr: real.stderr.toString() };
				}
				expect(real.exitCode).toBe(0);
				expect(existsSync(archive)).toBe(true);
				output = stdout;
				if (flag === "-xzf") {
					// Leave a directory that can be walked but lacks a file of the archive.
					const unpacked = args.at(-1) ?? "";
					expect(args.at(-2)).toBe("-C");
					expect(resolve(unpacked).startsWith(`${resolve(workParent)}${sep}`)).toBe(true);
					rmSync(join(unpacked, "package/dist/index.js"));
					output = String(existsSync(join(unpacked, "package/package.json")));
				}
				return { exitCode: failing.exitCode, stdout, stderr: failing.stderr };
			};
			try {
				const resultPath = join(root, "result.json");
				const result = await verifyPackageConsumers({
					root,
					mode: { kind: "packages", names: ["synthetic-ok"] },
					matrixPath: join(root, "matrix.json"),
					fixtureRoot,
					keep,
					resultPath,
					tempParent: workParent,
					runTar,
				});
				const retained = readdirSync(workParent);
				return {
					result,
					recorded: JSON.parse(readFileSync(resultPath, "utf8")),
					flags,
					output,
					retained,
					contents: retained.flatMap((name) => readdirSync(join(workParent, name))).sort(),
				};
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workParent, { recursive: true, force: true });
			}
		}

		for (const [index, { flag, operation }] of operations.entries()) {
			for (const keep of [false, true]) {
				test(`a failed ${operation} rejects plausible output and ${keep ? "keeps" : "removes"} the work directory`, async () => {
					const run = await verifyWithTar(
						{ flag, exitCode: 2, stderr: "tar: Unexpected EOF in archive\n" },
						keep,
					);
					if (flag === "-xOf") expect(JSON.parse(run.output ?? "")).toMatchObject(validManifest);
					if (flag === "-xzf") expect(run.output).toBe("true");
					if (flag === "-tzf") expect(run.output).toContain("package/dist/index.d.ts");
					expect(run.result.ok).toBe(false);
					expect(run.result.failures).toEqual([
						`synthetic-ok: tar ${operation} failed with exit code 2\ntar: Unexpected EOF in archive`,
					]);
					expect(run.result.packages).toEqual([]);
					expect(run.recorded).toEqual(run.result);
					expect(run.flags).toEqual(operations.slice(0, index + 1).map((entry) => entry.flag));
					// No package check ran, and the kept directory holds no installed consumer.
					expect(run.result.exitCodes).toEqual({ "build:synthetic-ok": 0 });
					expect(run.retained).toHaveLength(keep ? 1 : 0);
					const unpacked = flag === "-xOf" ? [] : ["unpacked"];
					expect(run.contents).toEqual(keep ? ["tarballs", ...unpacked] : []);
				}, 60_000);
			}
		}

		test("a long or missing diagnostic is bounded and still names the operation", async () => {
			const long = await verifyWithTar(
				{ flag: "-tzf", exitCode: 1, stderr: `first error\n${"x".repeat(100_000)}` },
				false,
			);
			expect(long.result.failures).toHaveLength(1);
			expect(long.result.failures[0]).toStartWith(
				"synthetic-ok: tar file listing failed with exit code 1\nfirst error\n",
			);
			expect(long.result.failures[0]).toEndWith("[truncated]");
			expect(long.result.failures[0]?.length).toBeLessThan(2_200);
			const silent = await verifyWithTar({ flag: "-xOf", exitCode: 137, stderr: "" }, false);
			expect(silent.result.failures).toEqual([
				"synthetic-ok: tar manifest read failed with exit code 137\nno diagnostic on stderr",
			]);
		}, 60_000);

		test("a complete archive passes all three operations and is checked", async () => {
			const run = await verifyWithTar(undefined, true);
			expect(run.result.failures).toEqual([]);
			expect(run.result.ok).toBe(true);
			expect(run.result.packages.map((pkg) => pkg.name)).toEqual(["synthetic-ok"]);
			expect(run.flags).toEqual(operations.map((entry) => entry.flag));
			expect(run.result.exitCodes).toMatchObject({
				"publint:synthetic-ok": 0,
				"attw:synthetic-ok": 0,
			});
			expect(run.result.matrix.length).toBeGreaterThan(0);
			// `keep` only applies to a failed check.
			expect(run.retained).toHaveLength(0);
		}, 60_000);
	});

	test("selection, build order, and checkout guards fail closed", () => {
		expect(() =>
			buildOrder(
				[
					{
						directory: "packages/a",
						name: "a",
						manifest: { name: "a", dependencies: { b: "1.0.0" } },
					},
					{
						directory: "packages/b",
						name: "b",
						manifest: { name: "b", dependencies: { a: "1.0.0" } },
					},
				],
				new Set(["a"]),
			),
		).toThrow(/cycle/);
		expect(selectionMode(["--all"]).mode).toEqual({ kind: "all" });
		expect(selectionMode(["--package", "@rolebook/core"]).mode).toEqual({
			kind: "packages",
			names: ["@rolebook/core"],
		});
		expect(selectionMode(["--all", "--keep", "--result", "out.json"]).keep).toBe(true);
		expect(() => selectionMode(["--package"])).toThrow(/--package requires/);
		expect(() => selectionMode(["--selection-file"])).toThrow(/--selection-file requires/);
		expect(() => selectionMode(["--wat"])).toThrow(/Unknown argument/);
		expect(() => selectionMode(["--all", "--package", "@rolebook/core"])).toThrow(/exactly one/);
		const root = mkdtempSync(join(tmpdir(), "pkg-consumer-selection-"));
		writeFileSync(join(root, "selected.json"), JSON.stringify(["packages/sharing"]));
		expect(selectionMode(["--selection-file", join(root, "selected.json")]).mode).toEqual({
			kind: "selection",
			directories: ["packages/sharing"],
		});
		writeFileSync(join(root, "bad.json"), JSON.stringify({ packages: [] }));
		expect(() => selectionMode(["--selection-file", join(root, "bad.json")])).toThrow(/JSON array/);
		const checkout = realpathSync(join(import.meta.dir, ".."));
		expect(() => assertOutsideCheckout("@rolebook/core", checkout, checkout)).toThrow(
			/resolved back into the checkout/,
		);
	});

	test("the pinned npm, a missing fixture, and a failed build stop before install", async () => {
		const root = mkdtempSync(join(tmpdir(), "pkg-consumer-stop-"));
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ private: true, workspaces: ["packages/*"] }),
		);
		const pinned = await verifyPackageConsumers({
			root,
			mode: { kind: "all" },
			matrixPath: writeMatrix(root, "pinned.json", { npmVersion: "0.0.0" }),
		});
		expect(pinned.failures.join("\n")).toContain("is not the pinned version");
		const old = await verifyPackageConsumers({
			root,
			mode: { kind: "all" },
			matrixPath: writeMatrix(root, "old.json", { npmVersionFloor: "99.0.0" }),
		});
		expect(old.failures.join("\n")).toContain("older than the pinned floor");
		mkdirSync(join(root, "packages/demo/dist"), { recursive: true });
		writeFileSync(
			join(root, "packages/demo/package.json"),
			JSON.stringify({ ...validManifest, scripts: { build: "exit 1" } }),
		);
		writeFileSync(join(root, "packages/demo/dist/index.js"), "export const value = 1;\n");
		writeFileSync(
			join(root, "packages/demo/dist/index.d.ts"),
			"export declare const value: number;\n",
		);
		const unmapped = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: writeMatrix(root, "empty.json", { exports: {} }),
		});
		expect(unmapped.failures.join("\n")).toContain("no fixture mapping");
		const built = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: writeMatrix(root, "mapped.json", {}),
			fixtureRoot,
		});
		expect(built.failures.join("\n")).toContain("build failed");
	});

	test("fixture planning covers json, unpinned peers, and a missing value", () => {
		const selected = [
			{ directory: "packages/demo", name: "synthetic-ok", manifest: { name: "synthetic-ok" } },
		];
		const base = {
			schemaVersion: 1,
			npmVersionFloor: "10.0.0",
			typesNode: "26.6.5",
			externalPeers: { hono: "4.0.0" },
		};
		const files = consumerFixtures(
			selected,
			{
				...base,
				exports: {
					"synthetic-ok": {
						".": { kind: "json" },
						"./plain": { value: "value", peers: ["hono"] },
						"./typed": { value: "value", type: "Value", optionalPeers: ["hono"] },
					},
				},
			},
			fixtureRoot,
		);
		expect(files.map((file) => file.name)).toContain("synthetic-ok-json.nodenext.ts");
		expect(files.some((file) => file.contents.includes("typeof value"))).toBe(true);
		expect(() =>
			consumerFixtures(
				selected,
				{ ...base, exports: { "synthetic-ok": { ".": { profile: "server" } } } },
				fixtureRoot,
			),
		).toThrow(/no value import/);
		expect(() =>
			consumerFixtures(
				selected,
				{ ...base, exports: { "synthetic-ok": { ".": { value: "value", peers: ["missing"] } } } },
				fixtureRoot,
			),
		).toThrow(/fixture peer missing/);
		expect(() =>
			consumerFixtures(
				selected,
				{
					...base,
					exports: { "synthetic-ok": { ".": { value: "value", optionalPeers: ["missing"] } } },
				},
				fixtureRoot,
			),
		).toThrow(/optional peer missing/);
	});

	test("packing fails when the build removes the manifest", async () => {
		const root = packageRoot(
			"synthetic-ok",
			{ ...validManifest, scripts: { build: "rm -f package.json" } },
			{
				"dist/index.js": "export const value = 1;\n",
				"dist/index.d.ts": "export declare const value: number;\n",
			},
		);
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.failures.join("\n")).toContain("bun pm pack failed");
	});

	test("an optional adapter peer that cannot be installed fails, and the client is checked without sharing", async () => {
		const files = {
			"dist/index.js": "export const value = 1;\n",
			"dist/index.d.ts": "export declare const value: number;\nexport type Value = number;\n",
		};
		const peers = packageRoot("synthetic-ok", validManifest, files);
		const matrix = JSON.parse(readFileSync(join(peers, "matrix.json"), "utf8")) as {
			externalPeers: Record<string, string>;
			exports: Record<string, Record<string, { peers?: string[]; optionalPeers?: string[] }>>;
		};
		const entry = matrix.exports["synthetic-ok"]?.["."];
		if (!entry) throw new Error("missing fixture");
		entry.peers = ["better-auth"];
		entry.optionalPeers = ["@clerk/backend"];
		matrix.externalPeers = {
			"better-auth": "0.0.0",
			"@clerk/backend": "0.0.0",
			"bun-types": "0.0.0",
		};
		writeFileSync(join(peers, "matrix.json"), JSON.stringify(matrix));
		const peerResult = await verifyPackageConsumers({
			root: peers,
			mode: { kind: "packages", names: ["synthetic-ok"] },
			matrixPath: join(peers, "matrix.json"),
			fixtureRoot,
		});
		expect(peerResult.ok).toBe(false);
		expect(peerResult.failures.join("\n")).toContain("npm install failed");
		const client = packageRoot(
			"@rolebook/client",
			{ ...validManifest, name: "@rolebook/client" },
			files,
		);
		const clientResult = await verifyPackageConsumers({
			root: client,
			mode: { kind: "packages", names: ["@rolebook/client"] },
			matrixPath: join(client, "matrix.json"),
			fixtureRoot,
		});
		expect(clientResult.failures.join("\n")).toContain("client-without-sharing");
	}, 120_000);

	test("@rolebook/better-auth typechecks in each backend-only consumer of the actual checkout", async () => {
		// The committed matrix and fixtures, the real packages: for PostgreSQL-only and SQLite-only,
		// the packed closure without the other SQL backend and without @rolebook/teams, its root
		// and dialect-entry fixtures under skipLibCheck: false, and a check that neither absent
		// package was installed.
		const result = await verifyPackageConsumers({
			root: realpathSync(join(import.meta.dir, "..")),
			mode: { kind: "packages", names: ["@rolebook/better-auth"] },
		});
		expect(result.failures).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.skipped).toBe(false);
		expect(result.packages.map((pkg) => pkg.name)).toContain("@rolebook/better-auth");
		for (const dialect of ["postgres", "sqlite"]) {
			for (const resolution of ["nodenext", "bundler"]) {
				expect(result.exitCodes[`better-auth-${dialect}-only:${resolution}:server`]).toBe(0);
				expect(result.exitCodes[`recipe-better-auth-${dialect}:${resolution}:server`]).toBe(0);
			}
			expect(result.exitCodes[`recipe-better-auth-${dialect}:npm-ls`]).toBe(0);
		}
		// Drizzle 0.45 (the pin) and 1.0, installed by npm under the declared peer range.
		for (const suffix of ["", "-1.0.0-rc.6"]) {
			for (const resolution of ["nodenext", "bundler"])
				expect(result.exitCodes[`recipe-better-auth-drizzle${suffix}:${resolution}:server`]).toBe(
					0,
				);
			expect(result.exitCodes[`recipe-better-auth-drizzle${suffix}:npm-ls`]).toBe(0);
		}
		expect(result.exitCodes["recipe-better-auth-drizzle-1.0.0-rc.5-refused:npm-install"]).toBe(1);
	}, 180_000);

	test("the SQL adapter roots typecheck without @rolebook/guardrails, and /guardrails with it, under normal peer resolution", async () => {
		// The committed matrix and fixtures, the real packages, installed without --legacy-peer-deps:
		// each adapter's root entries without @rolebook/guardrails (and its /guardrails entry failing
		// there with TS2307, as a control), and the /guardrails entry with it, under
		// skipLibCheck: false.
		const result = await verifyPackageConsumers({
			root: realpathSync(join(import.meta.dir, "..")),
			mode: {
				kind: "packages",
				names: ["@rolebook/sharing-postgres", "@rolebook/sharing-sqlite"],
			},
		});
		expect(result.failures).toEqual([]);
		expect(result.ok).toBe(true);
		for (const dialect of ["postgres", "sqlite"]) {
			for (const resolution of ["nodenext", "bundler"]) {
				expect(result.exitCodes[`recipe-sharing-${dialect}:${resolution}:server`]).toBe(0);
				expect(result.exitCodes[`recipe-sharing-${dialect}-control:${resolution}:server`]).not.toBe(
					0,
				);
				expect(result.exitCodes[`recipe-sharing-${dialect}-guardrails:${resolution}:server`]).toBe(
					0,
				);
			}
			expect(result.exitCodes[`recipe-sharing-${dialect}:npm-ls`]).toBe(0);
			expect(result.exitCodes[`recipe-sharing-${dialect}-guardrails:npm-ls`]).toBe(0);
		}
	}, 180_000);

	test("the Hono entries install and typecheck across the supported Hono range under normal peer resolution", async () => {
		const result = await verifyPackageConsumers({
			root: realpathSync(join(import.meta.dir, "..")),
			mode: { kind: "packages", names: ["@rolebook/core", "@rolebook/server"] },
		});
		expect(result.failures).toEqual([]);
		expect(result.ok).toBe(true);
		// The empty suffix is the pinned version, the newest one checked.
		for (const suffix of ["", "-4.12.34", "-5.0.3"]) {
			for (const consumer of ["peers-hono", "recipe-core-hono", "recipe-server-hono"])
				for (const resolution of ["nodenext", "bundler"])
					expect(result.exitCodes[`${consumer}${suffix}:${resolution}:server`]).toBe(0);
			for (const recipe of ["recipe-core-hono", "recipe-server-hono"])
				expect(result.exitCodes[`${recipe}${suffix}:npm-ls`]).toBe(0);
		}
		expect(result.exitCodes["recipe-core-hono-5.0.2-refused:npm-install"]).toBe(1);
	}, 240_000);

	test("the external peer versions are the pins and one set for each variant", () => {
		const matrix = {
			externalPeers: { hono: "5.0.5", pg: "8.0.0" },
			externalPeerVariants: { hono: ["4.12.34", "5.0.3"] },
		};
		expect(peerVersionSets(["pg", "hono"], matrix)).toEqual([
			{ suffix: "", versions: { pg: "8.0.0", hono: "5.0.5" } },
			{ suffix: "-4.12.34", versions: { pg: "8.0.0", hono: "4.12.34" } },
			{ suffix: "-5.0.3", versions: { pg: "8.0.0", hono: "5.0.3" } },
		]);
		expect(peerVersionSets([], matrix)).toEqual([{ suffix: "", versions: {} }]);
		expect(peerVersionSets(["pg"], { externalPeers: { pg: "8.0.0" } })).toHaveLength(1);
	});

	test("jobs run at most `limit` at a time and report in their own order", async () => {
		let running = 0;
		let most = 0;
		const failures = await runJobs(
			[30, 1, 20, 1, 10].map((delay, index) => async (report) => {
				most = Math.max(most, ++running);
				await Bun.sleep(delay);
				running -= 1;
				if (index !== 1) report.push(`job ${index}`);
			}),
			2,
		);
		expect(failures).toEqual(["job 0", "job 2", "job 3", "job 4"]);
		expect(most).toBe(2);
		expect(await runJobs([])).toEqual([]);
	});

	test("a job that throws fails the run, waits for running jobs and starts no more", async () => {
		const ended: number[] = [];
		const failures = await runJobs(
			[
				async (report) => {
					await Bun.sleep(20);
					report.push("slow failure");
					ended.push(0);
				},
				() => Promise.reject(new Error("install failed")),
				async () => {
					ended.push(2);
				},
			],
			2,
		);
		expect(failures).toEqual(["slow failure", "install failed"]);
		expect(ended).toEqual([0]);
	});

	test("a refused install counts only when npm stops on the peer conflict", () => {
		const conflict =
			'npm error code ERESOLVE\nnpm error Found: hono@5.0.2\nnpm error peerOptional hono@"<5"\n';
		expect(refusedInstallFailures("r", "hono", conflict)).toEqual([]);
		expect(refusedInstallFailures("r", "hono", undefined)).toEqual([
			"r: npm installed an unsupported hono",
		]);
		for (const other of [
			"npm error code E404\nnpm error hono@5.0.2\n",
			"npm error code ERESOLVE\n",
		])
			expect(refusedInstallFailures("r", "hono", other)).toEqual([
				`r: npm install did not end in ERESOLVE for hono\n${other}`,
			]);
	});

	test("no non-guardrails entry of a SQL adapter reaches @rolebook/guardrails", () => {
		// Declarations mirror the source's imports, type-only ones included, so a source module
		// reachable from an entry other than /guardrails must not name the optional peer.
		const checkout = join(import.meta.dir, "..");
		for (const adapter of ["sharing-postgres", "sharing-sqlite"]) {
			const pkg = join(checkout, "packages", adapter);
			const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
				exports: Record<string, { import: string }>;
				peerDependenciesMeta: Record<string, { optional?: boolean }>;
			};
			expect(manifest.peerDependenciesMeta["@rolebook/guardrails"]?.optional).toBe(true);
			expect(manifest.exports["./guardrails"]?.import).toBe("./dist/guardrails.js");
			const pending = Object.entries(manifest.exports)
				.filter(([subpath]) => subpath !== "./guardrails")
				.map(([, target]) =>
					join(pkg, target.import.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts")),
				);
			const seen = new Set<string>();
			while (pending.length > 0) {
				const file = pending.pop();
				if (!file || seen.has(file)) continue;
				seen.add(file);
				expect(existsSync(file)).toBe(true);
				const source = readFileSync(file, "utf8");
				expect({ file, guardrails: /["']@rolebook\/guardrails["']/.test(source) }).toEqual({
					file,
					guardrails: false,
				});
				for (const match of source.matchAll(/(?:from|import\()\s*["'](\.{1,2}\/[^"']+)["']/g))
					pending.push(join(dirname(file), (match[1] ?? "").replace(/\.js$/, ".ts")));
			}
			expect(seen.has(join(pkg, "src/approval-store.ts"))).toBe(false);
		}
	});

	test("normal-peer recipe trees fail closed on registry copies, duplicates, and unused packages", () => {
		const tarball = { version: "0.1.0", resolved: "file:../tarballs/x.tgz" };
		expect(
			recipeTreeFailures(
				"r",
				{
					"": {},
					"node_modules/@rolebook/core": tarball,
					"node_modules/@rolebook/sharing": tarball,
					"node_modules/@rolebook/sharing-postgres": tarball,
					"node_modules/nanostores": { resolved: "https://registry.npmjs.org/nanostores" },
				},
				{
					required: ["@rolebook/core", "@rolebook/sharing", "@rolebook/sharing-postgres"],
					absent: ["@rolebook/guardrails", "react"],
				},
			),
		).toEqual([]);
		expect(
			recipeTreeFailures(
				"r",
				{
					"node_modules/@rolebook/core": {
						resolved: "https://registry.npmjs.org/@rolebook/core/-/core-4.0.0.tgz",
					},
					"node_modules/rolebook": {
						resolved: "https://registry.npmjs.org/rolebook/-/rolebook-0.2.0.tgz",
					},
					"node_modules/@rolebook/sharing": tarball,
					"node_modules/@rolebook/http/node_modules/@rolebook/sharing": tarball,
					"node_modules/@rolebook/http": tarball,
					"node_modules/react": { resolved: "https://registry.npmjs.org/react" },
				},
				{ required: ["@rolebook/core", "@rolebook/sharing-postgres"], absent: ["react"] },
			),
		).toEqual([
			"r: node_modules/@rolebook/core resolved from https://registry.npmjs.org/@rolebook/core/-/core-4.0.0.tgz, not a packed tarball",
			"r: node_modules/rolebook is the unrelated npm package rolebook, not @rolebook/core",
			"r: @rolebook/sharing is installed 2 times (node_modules/@rolebook/sharing, node_modules/@rolebook/http/node_modules/@rolebook/sharing)",
			"r: @rolebook/sharing-postgres is not installed at the top level",
			"r: react was installed at node_modules/react; the recipe must not pull it in",
		]);
		expect(
			recipeTreeFailures(
				"r",
				{ "node_modules/hono": { version: "5.0.5" } },
				{ required: [], absent: [], versions: { hono: "5.0.3", pg: "8.0.0" } },
			),
		).toEqual(["r: hono is 5.0.5, expected 5.0.3", "r: pg is not installed, expected 8.0.0"]);
		expect(peerWarningFailures("r", "added 8 packages in 1s\n")).toEqual([]);
		expect(
			peerWarningFailures("r", "npm warn ERESOLVE overriding peer dependency\nadded 8 packages\n"),
		).toEqual([
			"r: npm install reported a peer problem: npm warn ERESOLVE overriding peer dependency",
		]);
	});

	test("the normal-peer recipes cover the AI packages, Hono, Drizzle, and each SQL backend with and without guardrails and Better Auth", () => {
		expect(NORMAL_PEER_RECIPES.map((recipe) => recipe.label).sort()).toEqual([
			"recipe-ai",
			"recipe-ai-adapters",
			"recipe-better-auth-drizzle",
			"recipe-better-auth-postgres",
			"recipe-better-auth-sqlite",
			"recipe-core-hono",
			"recipe-core-query-analysis",
			"recipe-mcp",
			"recipe-query-postgres",
			"recipe-server-hono",
			"recipe-sharing-postgres",
			"recipe-sharing-postgres-guardrails",
			"recipe-sharing-sqlite",
			"recipe-sharing-sqlite-guardrails",
			"recipe-tanstack-ai",
			"recipe-vercel-ai-sdk",
			"recipe-vercel-ai-sdk-mcp-client",
		]);
		for (const recipe of NORMAL_PEER_RECIPES) {
			if (recipe.triggers.includes("@rolebook/core")) {
				expect(recipe.packages).toEqual(["@rolebook/core"]);
				expect(recipe.absent).toContain("@rolebook/query-postgres");
			} else if (recipe.triggers.includes("@rolebook/query-postgres")) {
				expect(recipe.packages).toEqual(["@rolebook/core", "@rolebook/query-postgres"]);
				expect(recipe.absent).toContain("@rolebook/sharing");
				expect(recipe.compilerOptions).toMatchObject({
					noEmit: false,
					declaration: true,
					emitDeclarationOnly: true,
				});
			} else expect(recipe.packages).toContain("@rolebook/sharing");
			expect(recipe.absent).toEqual(
				expect.arrayContaining(["@rolebook/teams", "@rolebook/client", "@rolebook/react", "react"]),
			);
			for (const name of recipe.fixtures) expect(existsSync(join(fixtureRoot, name))).toBe(true);
			const withGuardrails = recipe.packages.includes("@rolebook/guardrails");
			expect(recipe.absent.includes("@rolebook/guardrails")).toBe(!withGuardrails);
		}
	});

	test("a selection of AI packages runs only the recipes whose packages it packs", () => {
		const adapters = ["@rolebook/mcp", "@rolebook/tanstack-ai", "@rolebook/vercel-ai-sdk"];
		const packages = workspacePackages(join(import.meta.dir, ".."));
		const select = (...names: string[]) => {
			const recipes = applicableRecipes(new Set(names));
			// What the verifier packs for this selection, from the real manifests.
			const packed = buildOrder(packages, new Set(names)).map(({ name }) => name);
			for (const recipe of recipes)
				expect(recipe.packages.filter((name) => !packed.includes(name))).toEqual([]);
			return recipes.map(({ label }) => label);
		};
		const vercel = ["recipe-vercel-ai-sdk", "recipe-vercel-ai-sdk-mcp-client"];
		expect(select("@rolebook/ai")).toEqual(["recipe-ai"]);
		expect(select("@rolebook/mcp")).toEqual(["recipe-mcp"]);
		expect(select("@rolebook/tanstack-ai")).toEqual(["recipe-tanstack-ai"]);
		expect(select("@rolebook/vercel-ai-sdk")).toEqual(vercel);
		expect(select("@rolebook/ai", "@rolebook/mcp")).toEqual(["recipe-ai", "recipe-mcp"]);
		expect(select(...adapters)).toEqual(["recipe-mcp", ...vercel, "recipe-tanstack-ai"]);
		expect(select("@rolebook/ai", ...adapters)).toEqual([
			"recipe-ai",
			"recipe-mcp",
			...vercel,
			"recipe-tanstack-ai",
			"recipe-ai-adapters",
		]);
		expect(applicableRecipes(new Set(packages.map(({ name }) => name)))).toEqual(
			NORMAL_PEER_RECIPES,
		);
	});

	test("each AI recipe refuses the AI packages and frameworks that it does not list", () => {
		const others = [
			"@rolebook/mcp",
			"@rolebook/tanstack-ai",
			"@rolebook/vercel-ai-sdk",
			"@ai-sdk/mcp",
			"@tanstack/ai",
			"ai",
		];
		const recipes = NORMAL_PEER_RECIPES.filter(({ packages }) => packages.includes("@rolebook/ai"));
		expect(recipes).toHaveLength(6);
		for (const { packages, externals, absent } of recipes) {
			const listed = [...packages, ...externals];
			expect(others.filter((name) => !absent.includes(name))).toEqual(
				others.filter((name) => listed.includes(name)),
			);
		}
	});

	test("a packed AI package may import only what it declares, in modules and in declarations", () => {
		const file = (path: string, text: string) => [{ path, text }];
		for (const [name, allowed, refused] of [
			["@rolebook/ai", "@rolebook/sharing/agent-runs", "ai"],
			["@rolebook/mcp", "@rolebook/ai/adapter", "@modelcontextprotocol/sdk/types.js"],
			["@rolebook/tanstack-ai", "@tanstack/ai", "ai"],
			["@rolebook/vercel-ai-sdk", "ai", "@tanstack/ai"],
		] as const)
			for (const path of ["dist/index.js", "dist/index.d.ts"])
				for (const statement of [
					(from: string) => `import { value } from "${from}";\n`,
					(from: string) => `export type Value = import("${from}").Value;\n`,
					(from: string) => `import "${from}";\n`,
				]) {
					expect(aiPackageImportFailures(name, file(path, statement(allowed)))).toEqual([]);
					expect(aiPackageImportFailures(name, file(path, statement("./types.js")))).toEqual([]);
					expect(aiPackageImportFailures(name, file(path, statement(refused)))).toEqual([
						`${name}: ${path} imports ${refused}`,
					]);
				}
		// Neither a name that only starts the same way nor a README example counts as declared.
		expect(
			aiPackageImportFailures("@rolebook/vercel-ai-sdk", file("dist/index.js", 'import "ai-v6";')),
		).toHaveLength(1);
		expect(aiPackageImportFailures("@rolebook/ai", file("README.md", 'import "ai";'))).toEqual([]);
		expect(aiPackageImportFailures("@rolebook/react", file("a.js", 'import "react";'))).toEqual([]);
	});

	test("a normal-peer recipe fails closed when a required package was not packed", async () => {
		const root = packageRoot(
			"@rolebook/sharing-postgres",
			{ ...validManifest, name: "@rolebook/sharing-postgres" },
			{
				"dist/index.js": "export const value = 1;\n",
				"dist/index.d.ts": "export declare const value: number;\nexport type Value = number;\n",
			},
		);
		const result = await verifyPackageConsumers({
			root,
			mode: { kind: "packages", names: ["@rolebook/sharing-postgres"] },
			matrixPath: join(root, "matrix.json"),
			fixtureRoot,
		});
		expect(result.ok).toBe(false);
		expect(result.failures.join("\n")).toContain(
			"recipe-sharing-postgres: @rolebook/core, @rolebook/sharing was not packed",
		);
		expect(result.failures.join("\n")).toContain(
			"recipe-sharing-postgres-guardrails: @rolebook/core, @rolebook/sharing, @rolebook/guardrails was not packed",
		);
	}, 120_000);
});

// The refused-version control installs Core, so it cannot see a wider range in the server package.
test("the server package declares the same hono peer range as Core", () => {
	const honoRange = (path: string) =>
		(
			JSON.parse(readFileSync(join(import.meta.dir, "..", path), "utf8")) as {
				peerDependencies: Record<string, string>;
			}
		).peerDependencies.hono;
	const core = honoRange("package.json");
	expect(core).toBeString();
	expect(honoRange("packages/server/package.json")).toBe(core);
});

function writeMatrix(root: string, name: string, extra: Record<string, unknown>): string {
	const path = join(root, name);
	writeFileSync(
		path,
		JSON.stringify({
			schemaVersion: 1,
			npmVersionFloor: "10.0.0",
			typesNode: "26.6.5",
			externalPeers: {},
			exports: {
				"synthetic-ok": { ".": { profile: "server", value: "value", type: "Value" } },
			},
			...extra,
		}),
	);
	return path;
}
