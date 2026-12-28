import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { assertBrowserSafe, bundleForBrowser } from "../.github/scripts/browser-bundle";
import {
	assertCoreResolved,
	assertEntriesResolved,
	assertGenericSqlite,
	assertInstalledHere,
	assertNodeChannel,
	assertPinnedBun,
	optionalPeerScenario,
	runScenario,
	classifySqlite,
	externalDependenciesFor,
	closure,
	exportedEntries,
	installPinnedNode,
	reachableFiles,
	readMatrix,
	selectedPackages,
	specifiersIn,
	verifyRuntimes,
} from "../.github/scripts/runtime-check";

describe("installed runtimes", () => {
	test("each AI package installs the engine and only its own framework", () => {
		const matrix = readMatrix();
		const engine = [
			"@rolebook/ai",
			"@rolebook/core",
			"@rolebook/guardrails",
			"@rolebook/sharing",
		] as const;
		expect([...closure(["@rolebook/ai"])].sort()).toEqual([...engine]);
		expect(externalDependenciesFor(["@rolebook/ai", "@rolebook/mcp"], matrix)).toEqual({});
		for (const [name, frameworks] of [
			["@rolebook/mcp", []],
			["@rolebook/tanstack-ai", ["@tanstack/ai"]],
			["@rolebook/vercel-ai-sdk", ["@ai-sdk/mcp", "ai", "zod"]],
		] as const) {
			expect([...closure([name])].sort()).toEqual([...engine, name].sort());
			expect(Object.keys(externalDependenciesFor([name], matrix)).sort()).toEqual([...frameworks]);
		}
		// The second run replaces pins of the first, so it cannot add a package that has none.
		for (const [name, versions] of Object.entries(matrix.externalVariants ?? {}))
			expect(Object.keys(matrix.externalDependencies?.[name] ?? {})).toEqual(
				expect.arrayContaining(Object.keys(versions)),
			);
		expect(matrix.externalVariants?.["@rolebook/vercel-ai-sdk"]?.ai).toStartWith("6.");
	});

	test("@rolebook/react installs its HTTP family and exactly pinned registry peers", () => {
		expect([...closure(["@rolebook/react"])].sort()).toEqual([
			"@rolebook/client",
			"@rolebook/core",
			"@rolebook/http",
			"@rolebook/react",
			"@rolebook/server",
			"@rolebook/sharing",
		]);
		expect(externalDependenciesFor(["@rolebook/react"], readMatrix())).toEqual({
			react: "19.3.1",
			"react-dom": "19.3.1",
		});
		expect(externalDependenciesFor(["@rolebook/client"], readMatrix())).toEqual({});
		expect(() =>
			externalDependenciesFor(["a"], { externalDependencies: { a: { react: "^19.0.0" } } }),
		).toThrow(/exact version/);
		expect(() =>
			externalDependenciesFor(["a", "b"], {
				externalDependencies: { a: { react: "19.3.1" }, b: { react: "19.3.0" } },
			}),
		).toThrow(/conflicting pins/);
	});

	test("@rolebook/better-auth is registered with its packed family, its mandatory peers and exact external pins", () => {
		const matrix = readMatrix();
		expect(matrix.packages).toContain("@rolebook/better-auth");
		expect(
			existsSync(
				join(import.meta.dir, "../.github/fixtures/package-consumers/runtime/better-auth.mjs"),
			),
		).toBe(true);
		expect([...closure(["@rolebook/better-auth"])].sort()).toEqual([
			"@rolebook/better-auth",
			"@rolebook/client",
			"@rolebook/core",
			"@rolebook/http",
			"@rolebook/react",
			"@rolebook/server",
			"@rolebook/sharing",
			"@rolebook/sharing-better-auth",
			"@rolebook/sharing-postgres",
		]);
		expect(externalDependenciesFor(["@rolebook/better-auth"], matrix)).toEqual({
			"better-auth": "1.7.29",
			nanostores: "1.5.5",
			react: "19.3.1",
			"react-dom": "19.3.1",
		});
		// Selected with @rolebook/react the shared pins agree.
		expect(
			externalDependenciesFor(["@rolebook/react", "@rolebook/better-auth"], matrix).react,
		).toBe("19.3.1");
		const directory = mkdtempSync(join(tmpdir(), "rolebook-selection-"));
		const file = join(directory, "selection.json");
		writeFileSync(file, JSON.stringify({ packages: ["@rolebook/better-auth"] }));
		expect(selectedPackages(file, matrix)).toEqual(["@rolebook/better-auth"]);
		// Without its scenario's resolutions, or with one outside the install, the check fails.
		const consumer = mkdtempSync(join(tmpdir(), "rolebook-consumer-"));
		const inside = join(consumer, "node_modules/@rolebook/better-auth/dist/index.js");
		mkdirSync(join(consumer, "node_modules/@rolebook/better-auth/dist"), { recursive: true });
		writeFileSync(inside, "");
		const url = (path: string) => new URL(`file://${path}`).href;
		expect(() =>
			assertEntriesResolved(JSON.stringify({ server: url(inside) }), consumer, ["server"]),
		).not.toThrow();
		expect(() => assertEntriesResolved("not json", consumer, ["server"])).toThrow(/no resolutions/);
		expect(() => assertEntriesResolved("{}", consumer, ["client"])).toThrow(/client reported no/);
		expect(() =>
			assertEntriesResolved(JSON.stringify({ react: url("/elsewhere/react.js") }), consumer, [
				"react",
			]),
		).toThrow(/outside the install/);
		rmSync(consumer, { recursive: true, force: true });
		rmSync(directory, { recursive: true, force: true });
	});

	test("an empty selection is an explicit skip", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-selection-"));
		const file = join(directory, "selection.json");
		writeFileSync(file, JSON.stringify({ packages: [] }));
		const packages = selectedPackages(file, readMatrix());
		const report = await verifyRuntimes({
			nodeBin: "/no/such/node",
			channel: readMatrix().floor,
			packages,
		});
		expect(report).toEqual({
			skipped: true,
			reason: "empty selection",
			scenarios: [],
			artifacts: [],
		});
	});

	test("a missing Node executable fails before any scenario", () => {
		expect(() => assertNodeChannel("/no/such/node", readMatrix().floor)).toThrow(/missing/);
		const falseBinary = Bun.which("false");
		if (falseBinary === null) throw new Error("test requires the false executable");
		expect(() => assertNodeChannel(falseBinary, readMatrix().floor)).toThrow(/did not start/);
		expect(() => assertNodeChannel(process.execPath, readMatrix().floor)).toThrow(
			/expected v24.0.0/,
		);
	});

	test("a browser bundle that cannot be built fails", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-bundle-"));
		const entry = join(directory, "entry.js");
		writeFileSync(entry, 'import "./missing.js";\n');
		try {
			await expect(bundleForBrowser(entry)).rejects.toThrow(/browser bundle failed/);
			await expect(bundleForBrowser("/no/such/entry.js")).rejects.toThrow(/browser bundle failed/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("an unknown package and a Node builtin in a bundle fail", async () => {
		const directory = mkdtempSync(join(tmpdir(), "rolebook-selection-"));
		const file = join(directory, "selection.json");
		writeFileSync(file, JSON.stringify({ packages: ["not-a-package"] }));
		expect(() => selectedPackages(file, readMatrix())).toThrow(/unknown package/);
		expect(() => assertBrowserSafe('import fs from "node:fs"')).toThrow(/node:/);
		const builtin = mkdtempSync(join(tmpdir(), "rolebook-builtin-"));
		const builtinEntry = join(builtin, "entry.js");
		writeFileSync(
			builtinEntry,
			'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n',
		);
		try {
			await expect(bundleForBrowser(builtinEntry)).rejects.toThrow(/node:fs/);
		} finally {
			rmSync(builtin, { recursive: true, force: true });
		}
		expect(specifiersIn('import { Database } from "bun:sqlite"')).toEqual(["bun:sqlite"]);
	});

	test("the connector packages are registered, and the server does not depend on them", () => {
		const matrix = readMatrix();
		for (const name of ["@rolebook/console-protocol", "@rolebook/console-connector"]) {
			expect(matrix.packages).toContain(name);
			const fixture = `${name.slice("@rolebook/".length)}.mjs`;
			expect(
				existsSync(join(import.meta.dir, "../.github/fixtures/package-consumers/runtime", fixture)),
			).toBe(true);
			expect(externalDependenciesFor([name], matrix)).toEqual({});
		}
		expect([...closure(["@rolebook/console-protocol"])].sort()).toEqual([
			"@rolebook/console-protocol",
			"@rolebook/core",
			"@rolebook/http",
			"@rolebook/sharing",
		]);
		expect([...closure(["@rolebook/console-connector"])].sort()).toEqual([
			"@rolebook/console-connector",
			"@rolebook/console-protocol",
			"@rolebook/core",
			"@rolebook/http",
			"@rolebook/sharing",
		]);
		const server = closure(["@rolebook/server"]);
		expect(server.has("@rolebook/console-connector")).toBe(false);
		expect(server.has("@rolebook/console-protocol")).toBe(false);
	});

	test("a client selection also installs the handler it calls", () => {
		const names = closure(["@rolebook/client"]);
		expect(names.has("@rolebook/server")).toBe(true);
		expect(names.has("@rolebook/http")).toBe(true);
		expect(names.has("@rolebook/core")).toBe(true);
		expect(closure(["@rolebook/teams"]).has("@rolebook/sharing-postgres")).toBe(true);
	});

	test("SQLite classification follows imports rather than file names", () => {
		const classes = classifySqlite(
			new Map([
				["index.js", "export const generic = true"],
				["bun.js", 'import { Database } from "bun:sqlite"'],
				["libsql.js", 'import { createClient } from "@libsql/client"'],
			]),
		);
		expect(classes).toEqual({
			generic: ["index.js"],
			bunDriver: ["bun.js"],
			libsqlDriver: ["libsql.js"],
		});
	});

	test("a Bun driver loaded through a constant specifier is classified, and only entries' imports count", () => {
		const files = new Map([
			["index.js", 'import "node:fs";\nexport { worker } from "./host.js";'],
			["host.js", 'export const worker = new URL("./worker.js", import.meta.url);'],
			["worker.js", 'const driver = "bun:sqlite";\nconst { Database } = await import(driver);'],
			["libsql.js", 'import { createClient } from "@libsql/client"'],
		]);
		expect(specifiersIn(files.get("worker.js") ?? "")).toEqual(["bun:sqlite"]);
		const classes = classifySqlite(files);
		expect(classes).toEqual({
			generic: ["index.js", "host.js"],
			bunDriver: ["worker.js"],
			libsqlDriver: ["libsql.js"],
		});
		const entries = exportedEntries({
			exports: {
				".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
				"./libsql": "./dist/libsql.js",
			},
		});
		expect(entries).toEqual(["index.js", "libsql.js"]);
		const reachable = reachableFiles(files, entries);
		expect([...reachable].sort()).toEqual(["host.js", "index.js", "libsql.js"]);
		expect(() => assertGenericSqlite(classes, reachable)).not.toThrow();
		expect(() => assertGenericSqlite(classes)).toThrow(/bun:sqlite/);
		expect(() => assertGenericSqlite(classes, new Set(["worker.js"]))).toThrow(/bun:sqlite/);
		expect(() => specifiersIn("const { x } = await import(location);")).toThrow(
			/cannot classify import\(location\)/,
		);
		expect(() => reachableFiles(files, ["missing.js"])).toThrow(/not in the package/);
		expect(() => reachableFiles(new Map([["a.js", 'import "../b.js";']]), ["a.js"])).toThrow(
			/outside dist/,
		);
		expect(exportedEntries({})).toEqual([]);
		expect(() => exportedEntries({ exports: { ".": "./index.js" } })).toThrow(/dist file/);
		expect(() => exportedEntries({ exports: { ".": { types: "./dist/index.d.ts" } } })).toThrow(
			/dist file/,
		);
	});

	test("the Node installer checks the archive hash before it extracts", () => {
		const cache = mkdtempSync(join(tmpdir(), "rolebook-node-hash-"));
		const file = "node.tar.xz";
		writeFileSync(join(cache, file), "not an archive");
		const channel = {
			version: "0.0.0",
			archives: {
				"linux-x64": { file, sha256: "0".repeat(64) },
				"linux-arm64": { file, sha256: "0".repeat(64) },
				"darwin-x64": { file, sha256: "0".repeat(64) },
				"darwin-arm64": { file, sha256: "0".repeat(64) },
			},
		};
		try {
			expect(() => installPinnedNode({ version: "0", archives: {} }, { cache })).toThrow(
				/no Node archive/,
			);
			expect(() => installPinnedNode(channel, { cache })).toThrow(/does not match/);
			expect(existsSync(join(cache, file))).toBe(false);
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});

	test("the Node installer can fetch and extract a local archive", () => {
		const cache = mkdtempSync(join(tmpdir(), "rolebook-node-extract-"));
		const source = mkdtempSync(join(tmpdir(), "rolebook-node-source-"));
		try {
			writeFileSync(join(source, "node"), "#!/bin/sh\n");
			const packed = join(cache, "packed");
			const archive = join(source, "node.tar.xz");
			Bun.spawnSync(["mkdir", "-p", join(source, "node-v", "bin")]);
			writeFileSync(join(source, "node-v", "bin", "node"), "#!/bin/sh\n");
			const tar = Bun.spawnSync(["tar", "-cJf", archive, "-C", source, "node-v"]);
			expect(tar.exitCode).toBe(0);
			const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
			const file = "node.tar.xz";
			const entry = { file, sha256 };
			const binary = installPinnedNode(
				{
					version: "0.0.0",
					archives: {
						"linux-x64": entry,
						"linux-arm64": entry,
						"darwin-x64": entry,
						"darwin-arm64": entry,
					},
				},
				{ cache: packed, archiveUrl: () => `file://${archive}` },
			);
			expect(existsSync(binary)).toBe(true);
			expect(() =>
				installPinnedNode(
					{
						version: "0.0.0",
						archives: {
							"linux-x64": entry,
							"linux-arm64": entry,
							"darwin-x64": entry,
							"darwin-arm64": entry,
						},
					},
					{ cache: join(cache, "bad-url"), archiveUrl: () => "http://127.0.0.1:1/missing" },
				),
			).toThrow(/curl/);
		} finally {
			rmSync(cache, { recursive: true, force: true });
			rmSync(source, { recursive: true, force: true });
		}
	});

	test("install and scenario guards fail closed", () => {
		const consumer = mkdtempSync(join(tmpdir(), "rolebook-guards-"));
		try {
			const installed = join(consumer, "node_modules/pkg/index.js");
			mkdirSync(join(consumer, "node_modules/pkg"), { recursive: true });
			writeFileSync(installed, "export {};\n");
			expect(() => assertInstalledHere("pkg", "/tmp/elsewhere/index.js", consumer)).toThrow(
				/outside the install/,
			);
			expect(() =>
				assertInstalledHere(
					"pkg",
					join(consumer, "node_modules/node-resolve-rolebook/index.js"),
					consumer,
				),
			).toThrow(/root resolver/);
			expect(() =>
				assertInstalledHere("pkg", join(consumer, "node_modules/missing.js"), consumer),
			).toThrow(/missing installed file/);
			expect(() => assertInstalledHere("pkg", installed, consumer)).not.toThrow();
			expect(() => assertCoreResolved(JSON.stringify({ rolebook: "/other" }), consumer)).toThrow(
				/core resolved/,
			);
			expect(() =>
				assertCoreResolved(JSON.stringify({ rolebook: join(consumer, "node_modules") }), consumer),
			).not.toThrow();
			expect(() => assertGenericSqlite({ bunDriver: ["bun.js"] })).toThrow(/bun:sqlite/);
			expect(() => assertGenericSqlite({ bunDriver: [] })).not.toThrow();
			const failing = join(consumer, "fail.mjs");
			writeFileSync(failing, "throw new Error('scenario failed');\n");
			expect(() => runScenario(process.execPath, consumer, failing)).toThrow(/scenario failed/);
			mkdirSync(join(consumer, "node_modules/better-auth"), { recursive: true });
			mkdirSync(join(consumer, "node_modules/@rolebook/sharing-better-auth"), { recursive: true });
			writeFileSync(
				join(consumer, "node_modules/better-auth/package.json"),
				JSON.stringify({ name: "better-auth", type: "module" }),
			);
			writeFileSync(
				join(consumer, "node_modules/better-auth/index.js"),
				"export const ok = true;\n",
			);
			writeFileSync(
				join(consumer, "node_modules/@rolebook/sharing-better-auth/package.json"),
				JSON.stringify({ name: "@rolebook/sharing-better-auth", type: "module" }),
			);
			writeFileSync(
				join(consumer, "node_modules/@rolebook/sharing-better-auth/index.js"),
				"export const ok = true;\n",
			);
			expect(
				optionalPeerScenario(process.execPath, consumer, "@rolebook/sharing-better-auth", [
					"better-auth-missing",
				]).status,
			).toBe("skipped");
			expect(
				optionalPeerScenario(process.execPath, consumer, "@rolebook/sharing-better-auth", [
					"better-auth",
				]).status,
			).toBe("passed");
		} finally {
			rmSync(consumer, { recursive: true, force: true });
		}
	});

	test("a Bun version other than the pinned one fails", () => {
		expect(() => assertPinnedBun("0.0.0")).toThrow(/Bun 1\.4\.3 is not the pinned 0\.0\.0/);
		expect(() => assertPinnedBun()).not.toThrow();
	});

	const floorCache = join(
		homedir(),
		".cache/rolebook-node",
		readMatrix().floor.version,
		"bin/node",
	);
	test.skipIf(!existsSync(floorCache) && process.env.ROLEBOOK_FETCH_NODE !== "1")(
		"an optional adapter whose peer is absent is skipped",
		async () => {
			const matrix = readMatrix();
			const report = await verifyRuntimes({
				nodeBin: installPinnedNode(matrix.floor),
				channel: matrix.floor,
				packages: ["@rolebook/sharing-better-auth"],
			});
			const scenario = report.scenarios.find(
				(item) => item.name === "@rolebook/sharing-better-auth",
			);
			if (!scenario) throw new Error("missing optional adapter scenario");
			expect(["passed", "skipped"]).toContain(scenario.status);
		},
		{ timeout: 180_000 },
	);

	test.skipIf(!existsSync(floorCache) && process.env.ROLEBOOK_FETCH_NODE !== "1")(
		"@rolebook/cli builds its optional dialect adapters without packing them as mandatory peers",
		async () => {
			const matrix = readMatrix();
			const nodeBin = installPinnedNode(matrix.floor);
			const report = await verifyRuntimes({
				nodeBin,
				channel: matrix.floor,
				packages: ["@rolebook/cli"],
			});
			expect(report.scenarios).toEqual([{ name: "cli", status: "passed" }]);
			const packed = report.artifacts.map((artifact) => artifact.name);
			expect(packed).toContain("@rolebook/cli");
			expect(packed).not.toContain("@rolebook/sharing-postgres");
			expect(packed).not.toContain("@rolebook/sharing-sqlite");
		},
		{ timeout: 180_000 },
	);

	test.skipIf(!existsSync(floorCache) && process.env.ROLEBOOK_FETCH_NODE !== "1")(
		"Clerk and WorkOS build both projection subpaths without packing either optional storage peer",
		async () => {
			const { floor } = readMatrix();
			const packages = ["@rolebook/sharing-clerk", "@rolebook/sharing-workos"];
			const report = await verifyRuntimes({
				nodeBin: installPinnedNode(floor),
				channel: floor,
				packages,
			});
			const packed = report.artifacts.map((artifact) => artifact.name);
			for (const provider of packages) expect(packed).toContain(provider);
			expect(packed).not.toContain("@rolebook/sharing-postgres");
			expect(packed).not.toContain("@rolebook/sharing-sqlite");
		},
		{ timeout: 180000 },
	);

	test("runtime matrix covers every public workspace package manifest", () => {
		const matrix = readMatrix();
		const repoRoot = join(import.meta.dir, "..");
		const publicPackages: string[] = [];
		const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
			name: string;
			private?: boolean;
		};
		if (rootManifest.private !== true) publicPackages.push(rootManifest.name);
		for (const entry of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const manifestPath = join(repoRoot, "packages", entry.name, "package.json");
			if (!existsSync(manifestPath)) continue;
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
				name: string;
				private?: boolean;
			};
			if (manifest.private !== true) publicPackages.push(manifest.name);
		}
		expect([...matrix.packages].sort()).toEqual([...publicPackages].sort());
	});

	test.skipIf(!existsSync(floorCache) && process.env.ROLEBOOK_FETCH_NODE !== "1")(
		"packed packages pass the Node floor, the Bun driver, and the browser bundle",
		async () => {
			const matrix = readMatrix();
			const nodeBin = installPinnedNode(matrix.floor);
			const report = await verifyRuntimes({
				nodeBin,
				channel: matrix.floor,
				packages: matrix.packages,
				// Root coverage has no database. The PostgreSQL workspace requires the live scenario.
				queryPostgres: "smoke",
			});
			expect(report.scenarios.find((s) => s.name === "query-postgres")?.detail).toBe("smoke");
			expect(report.scenarios.find((s) => s.name === "core-typed")?.detail).toMatch(
				/^node (\d+); bun \1$/,
			);
			expect(report.skipped).toBeUndefined();
			expect(report.node).toBe("v24.0.0");
			expect(report.scenarios.map((scenario) => scenario.status)).not.toContain("failed");
			expect(report.scenarios.map((scenario) => scenario.name)).toEqual([
				"core",
				"core-typed",
				"sharing",
				"http-client-server",
				"sqlite-bun",
				"cli",
				"migrate",
				"guardrails",
				"ai",
				"ai-mcp",
				"ai-tanstack",
				"ai-vercel",
				"ai-vercel-v6",
				"ai-adapters",
				"console-protocol",
				"console-connector",
				"scalars-p1",
				"decision-service",
				"offline",
				"query-testkit",
				"query-postgres",
				"react-core",
				"react",
				"react-admin",
				"@rolebook/teams",
				"@rolebook/sharing-testkit",
				"@rolebook/sharing-better-auth",
				"@rolebook/sharing-clerk",
				"@rolebook/sharing-workos",
				"@rolebook/sharing-postgres",
				"browser-rolebook",
				"browser-client",
				"browser-http-webhooks",
				"browser-react-core",
				"browser-react",
				"browser-react-admin",
				"better-auth",
				"browser-better-auth-client",
				"browser-better-auth-react",
			]);
			expect(
				report.artifacts.every((artifact) => artifact.installed.includes("node_modules")),
			).toBe(true);
		},
		{ timeout: 180_000 },
	);
});
