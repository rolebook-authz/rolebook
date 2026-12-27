import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name)
	.sort();

/** The keys a bunfig.toml sets at top level, before its first table header. */
function topLevelKeys(source: string): ReadonlyMap<string, string> {
	const keys = new Map<string, string>();
	for (const line of source.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) break;
		const match = /^([A-Za-z_][\w-]*)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(trimmed);
		if (match?.[1] && match[2]) keys.set(match[1], match[2]);
	}
	return keys;
}

describe("workspace Bun configuration", () => {
	test("finds the first-party workspaces", () => {
		expect(packages).toEqual(expect.arrayContaining(["sharing", "sharing-sqlite", "teams"]));
	});

	// Bun loads .env files from the directory it runs in, so every workspace must opt out itself;
	// the root bunfig.toml does not apply to `bun run --cwd packages/<name>`.
	test.each(["", "skills", ...packages.map((name) => join("packages", name))])(
		"%s sets env = false at top level",
		(directory) => {
			const file = join(root, directory, "bunfig.toml");
			expect(existsSync(file)).toBe(true);
			expect(topLevelKeys(readFileSync(file, "utf8")).get("env")).toBe("false");
		},
	);

	// Bun links every package into its fallback directory, so without the exclusion either major can
	// win there. A fresh install can still pick the right one, so check the setting and the link.
	test.each([
		["hono-v4", "hono", "node_modules/hono"],
		["drizzle-orm-v1", "drizzle-orm", "packages/better-auth/node_modules/drizzle-orm"],
		["ai-v6", "ai", "packages/vercel-ai-sdk/node_modules/ai"],
		["@ai-sdk/mcp-v1", "@ai-sdk/mcp", "packages/vercel-ai-sdk/node_modules/@ai-sdk/mcp"],
	])("keeps the %s alias out of Bun's fallback directory", (alias, name, installed) => {
		const config = Bun.TOML.parse(readFileSync(join(root, "bunfig.toml"), "utf8")) as {
			install?: { hoistPattern?: string[] };
		};
		expect(config.install?.hoistPattern).toContain(`!${alias}`);
		// Compared by version: Bun keeps one copy per set of peers.
		const version = (directory: string) =>
			JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8")).version;
		expect(version(join("node_modules/.bun/node_modules", name))).toBe(version(installed));
	});
});

function withWorkspace(check: (cwd: string) => void) {
	const cwd = mkdtempSync(join(tmpdir(), "rolebook-workspace-"));
	try {
		for (const dir of [".github/ci", "pkg/tests", "pkg/src", "temp files"])
			mkdirSync(join(cwd, dir), { recursive: true });
		writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "root", workspaces: ["pkg"] }));
		writeFileSync(
			join(cwd, "pkg/package.json"),
			JSON.stringify({
				name: "pkg",
				scripts: {
					build: "echo built > built",
					verify: 'cat "$ROLEBOOK_COVERAGE_CONFIG" > verified',
				},
			}),
		);
		const apart = [
			{
				files: ["tests/apart.test.ts"],
				coverageTests: ["tests/shared.test.ts"],
				seconds: 2,
				owns: ["src/owned.ts"],
			},
		];
		writeFileSync(
			join(cwd, ".github/ci/test-parts.json"),
			JSON.stringify({ pkg: { seconds: 1, apart } }),
		);
		writeFileSync(join(cwd, "pkg/bunfig.toml"), "[test]\ncoveragePathIgnorePatterns = []\n");
		writeFileSync(join(cwd, "pkg/src/owned.ts"), "");
		writeFileSync(join(cwd, "pkg/src/other.ts"), "");
		writeFileSync(join(cwd, "pkg/tests/sources-loaded.test.ts"), 'import "../src/owned.ts";');
		writeFileSync(
			join(cwd, "pkg/tests/apart.test.ts"),
			'import { test } from "bun:test"; test("apart", () => Bun.write("tested", "yes"));',
		);
		writeFileSync(
			join(cwd, "pkg/tests/shared.test.ts"),
			'import { test } from "bun:test"; test("shared", () => Bun.write("repeated", "yes"));',
		);
		check(cwd);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

function workspace(cwd: string, command: "plan" | "verify", shard: string, ...args: string[]) {
	const script = join(root, ".github/scripts/workspaces.ts");
	const result = Bun.spawnSync(
		[process.execPath, script, command, "--package", "pkg", "--shard", shard, "--json", ...args],
		{ cwd, env: { ...process.env, TMPDIR: join(cwd, "temp files"), GITHUB_STEP_SUMMARY: "" } },
	);
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	const output = JSON.parse(result.stdout.toString());
	return (output.plan ?? output).tasks.map(({ task }: { task: string }) => task);
}

describe("sharded workspace tasks", () => {
	test("build-only balances packages without assigning test parts to any shard", () => {
		withWorkspace((cwd) => {
			// The separate test outweighs its package and would take the first shard on its own.
			expect(workspace(cwd, "plan", "1/2")).toEqual(["build", "test"]);
			expect(workspace(cwd, "plan", "1/2", "--build-only")).toEqual(["build"]);
			expect(workspace(cwd, "plan", "2/2", "--build-only")).toEqual([]);
		});
	});

	test("build-only verify runs the build and skips both kinds of tests", () => {
		withWorkspace((cwd) => {
			expect(workspace(cwd, "verify", "1/1", "--build-only")).toEqual(["build"]);
			expect(existsSync(join(cwd, "pkg/built"))).toBe(true);
			expect(existsSync(join(cwd, "pkg/verified"))).toBe(false);
			expect(existsSync(join(cwd, "pkg/tested"))).toBe(false);
		});
	});

	test("removes temporary coverage configs after package and separate test runs", () => {
		withWorkspace((cwd) => {
			expect(workspace(cwd, "verify", "1/1")).toEqual(["build", "verify", "test"]);
			expect(readFileSync(join(cwd, "pkg/verified"), "utf8")).toContain('"src/owned.ts"');
			expect(existsSync(join(cwd, "pkg/tested"))).toBe(true);
			expect(existsSync(join(cwd, "pkg/repeated"))).toBe(true);
			expect(readdirSync(join(cwd, "temp files"))).toEqual([]);

			writeFileSync(join(cwd, "pkg/tests/apart.test.ts"), 'throw new Error("failed part");');
			expect(() => workspace(cwd, "verify", "1/2")).toThrow("failed part");
			rmSync(join(cwd, "pkg/tests/shared.test.ts"));
			expect(() => workspace(cwd, "verify", "1/2")).toThrow("missing files: tests/shared.test.ts");
			expect(readdirSync(join(cwd, "temp files"))).toEqual([]);
		});
	});
});
