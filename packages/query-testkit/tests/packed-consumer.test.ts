import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Merge case 16. The packed tarball itself is installed and executed on the Node floor by
// `bun run verify:runtimes` and type-checked by `bun run verify:packages`; this test runs the same
// Node ESM fixture against the built package and checks the manifest and output stay free of the
// Bun test runtime and of any database driver.

const packageRoot = join(import.meta.dir, "..");
const repoRoot = join(packageRoot, "../..");
const fixture = join(repoRoot, ".github/fixtures/package-consumers/runtime/query-testkit.mjs");
const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
	name: string;
	version: string;
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, unknown>;
	exports: Record<string, unknown>;
	files: string[];
};

function specifiers(source: string): string[] {
	return [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
		(match) => match[1] ?? "",
	);
}

describe("packed-consumer (merge case 16)", () => {
	test("the manifest has one export, the Core peer and no runtime or driver dependency", () => {
		expect(manifest.name).toBe("@rolebook/query-testkit");
		expect(manifest.version).toBe("1.0.0");
		expect(Object.keys(manifest.exports)).toEqual(["."]);
		expect(manifest.exports["."]).toEqual({
			types: "./dist/index.d.ts",
			import: "./dist/index.js",
		});
		expect(manifest.peerDependencies).toEqual({ "@rolebook/core": "^1.0.0" });
		expect(manifest.dependencies).toBeUndefined();
		expect(manifest.peerDependenciesMeta).toBeUndefined();
	});

	test("the built package imports only Core, node:util and its own modules", () => {
		const dist = join(packageRoot, "dist");
		expect(existsSync(join(dist, "index.js"))).toBe(true);
		for (const file of readdirSync(dist).filter((name) => /\.(js|d\.ts)$/.test(name))) {
			for (const specifier of specifiers(readFileSync(join(dist, file), "utf8"))) {
				// node:util supplies the internal-slot type checks of the capture module only.
				const allowed =
					specifier === "@rolebook/core" ||
					specifier.startsWith("./") ||
					(specifier === "node:util" && file === "capture.js");
				expect(allowed).toBe(true);
			}
		}
	});

	test("the source oracle imports only Core and the capture module, which imports only node:util", () => {
		const source = readFileSync(join(packageRoot, "src/oracle.ts"), "utf8");
		expect(specifiers(source).sort()).toEqual(["./capture.js", "@rolebook/core"]);
		const capture = readFileSync(join(packageRoot, "src/capture.ts"), "utf8");
		// The runtime's internal-slot type checks classify records without running adapter code.
		expect(specifiers(capture)).toEqual(["node:util"]);
	});

	test("the Node ESM fixture implements both interfaces with its own policy", () => {
		const source = readFileSync(fixture, "utf8");
		expect(specifiers(source).sort()).toEqual(["@rolebook/core", "@rolebook/query-testkit"]);
		const node = Bun.which("node");
		if (!node) throw new Error("node is required to run the Node ESM consumer fixture");
		const work = mkdtempSync(join(realpathSync(tmpdir()), "rolebook-query-testkit-"));
		try {
			const scope = join(work, "node_modules/@rolebook");
			mkdirSync(scope, { recursive: true });
			symlinkSync(repoRoot, join(scope, "core"), "dir");
			// Node resolves a symlink relative to the workspace, where Bun's installed
			// Core copy can predate the build. Resolve the peer in this consumer instead.
			const kit = join(scope, "query-testkit");
			mkdirSync(kit);
			cpSync(join(packageRoot, "package.json"), join(kit, "package.json"));
			cpSync(join(packageRoot, "dist"), join(kit, "dist"), { recursive: true });
			cpSync(fixture, join(work, "consumer.mjs"));
			const result = spawnSync(node, ["consumer.mjs"], { cwd: work, encoding: "utf8" });
			expect(result.stderr).toBe("");
			expect(result.status).toBe(0);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});

	test("the tarball ships the whole corpus, and a copied example runs on Node against it", () => {
		const node = Bun.which("node");
		if (!node) throw new Error("node is required to run the copied broken example");
		const work = mkdtempSync(join(realpathSync(tmpdir()), "rolebook-query-testkit-pack-"));
		try {
			const packed = spawnSync(process.execPath, ["pm", "pack", "--destination", work, "--quiet"], {
				cwd: packageRoot,
				encoding: "utf8",
			});
			expect(packed.status).toBe(0);
			const tarball = readdirSync(work).find((name) => name.endsWith(".tgz"));
			if (!tarball) throw new Error("bun pm pack wrote no tarball");
			const listed = spawnSync("tar", ["-tzf", join(work, tarball)], { encoding: "utf8" });
			expect(listed.status).toBe(0);
			const corpus = listed.stdout
				.split("\n")
				.filter((path) => path.startsWith("package/fixtures/"))
				.sort();
			expect(corpus).toEqual(
				[
					"application",
					"collapse-presence",
					"count-join-duplicates",
					"drop-field-deny",
					"drop-tenant",
					"ignore-invalid-assignment",
					"lost-inheritance",
					"skip-lookahead",
					"stale-authority",
					"swap-owner-actor",
				].map((name) => `package/fixtures/broken/${name}.ts`),
			);

			// Install the unpacked tarball, copy the corpus out of node_modules as the guide says, and
			// run the same consumer script `bun run verify:runtimes` runs on the Node floor.
			const scope = join(work, "node_modules/@rolebook");
			mkdirSync(scope, { recursive: true });
			const extracted = spawnSync("tar", ["-xzf", join(work, tarball), "-C", work]);
			expect(extracted.status).toBe(0);
			cpSync(join(work, "package"), join(scope, "query-testkit"), { recursive: true });
			rmSync(join(work, "package"), { recursive: true, force: true });
			symlinkSync(repoRoot, join(scope, "core"), "dir");
			cpSync(join(scope, "query-testkit/fixtures/broken"), join(work, "query-testkit-broken"), {
				recursive: true,
			});
			cpSync(
				join(repoRoot, ".github/fixtures/package-consumers/runtime/query-testkit-examples.mjs"),
				join(work, "examples.mjs"),
			);
			const result = spawnSync(node, ["examples.mjs"], { cwd: work, encoding: "utf8" });
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("mutant reported UNEXPECTED_KEY");
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	});
});
