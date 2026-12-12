import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { run } from "./harness.js";
import { project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");
const AS_ROOT = process.getuid?.() === 0;
const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("init", () => {
	test("detects the framework and writes the policy and its wiring", async () => {
		for (const [framework, wiring] of [
			["next", "authorizer.ts"],
			["hono", "middleware.ts"],
			["express", "middleware.ts"],
			["fastify", "middleware.ts"],
		] as const) {
			const dir = project({
				"package.json": { dependencies: { [framework]: "*" } },
				"src/app.ts": "",
			});
			const result = await run(["init"], { cwd: dir });
			expect(result.code).toBe(0);
			expect(result.stdout).toContain("rolebook doctor --policy src/authz/policy.ts");
			expect(result.stdout).toContain(`Framework: ${framework} (detected)`);
			expect(result.stdout).toContain(`src/authz/${wiring}  created`);
			expect(result.stdout).toContain(
				'Rolebook packages are on npm under the @rolebook scope: install @rolebook/core (and @rolebook/sharing for Sharing). Do not install the npm package named "rolebook": it is unrelated.',
			);
			const contents = readFileSync(join(dir, "src/authz", wiring), "utf8");
			expect(contents).toContain(framework === "next" ? 'from "./policy"' : 'from "./policy.js"');
			if (wiring === "middleware.ts")
				expect(contents).toContain(`@rolebook/core/middleware/${framework}`);
		}
	});

	test("uses lib/ without src/, and plain node without a framework", async () => {
		const dir = project({
			"package.json": { dependencies: { "@rolebook/core": "^1.0.0" } },
			"bun.lock": "",
		});
		const result = await run(["init", "--json"], { cwd: dir });
		const json = JSON.parse(result.stdout);
		expect(json).toMatchObject({
			framework: "node",
			dryRun: false,
			files: [
				{ path: "lib/authz/policy.ts", status: "created" },
				{ path: "lib/authz/authorizer.ts", status: "created" },
			],
		});
		// Declared but not installed: the next install would fetch from npm, so the warning stays.
		expect(json.nextSteps[0]).toContain("Rolebook packages are on npm under the @rolebook scope");
		expect(json.nextSteps[1]).toContain("Rename the resources");
	});

	test("says nothing about npm once @rolebook/core is installed", async () => {
		const dir = project({
			"package.json": { dependencies: { "@rolebook/core": "^1.0.0" } },
			"node_modules/@rolebook/core/package.json": { name: "@rolebook/core", version: "1.0.0" },
		});
		const result = await run(["init", "--json"], { cwd: dir });
		expect(JSON.parse(result.stdout).nextSteps[0]).toContain("Rename the resources");
	});

	test("never overwrites an existing file", async () => {
		const dir = project({ "package.json": {}, "src/authz/policy.ts": "// mine\n" });
		const result = await run(["init", "--framework", "hono"], { cwd: dir });
		expect(result.stdout).toContain("src/authz/policy.ts  exists, left unchanged");
		expect(result.stdout).toContain("src/authz/middleware.ts  created");
		expect(result.stdout).not.toContain("(detected)");
		expect(readFileSync(join(dir, "src/authz/policy.ts"), "utf8")).toBe("// mine\n");
		const again = await run(["init", "--framework", "hono"], { cwd: dir });
		expect(again.stdout).toContain("src/authz/middleware.ts  exists, left unchanged");
	});

	test("--dry-run writes nothing", async () => {
		const dir = project({ "package.json": {}, "src/authz/policy.ts": "x", "pnpm-lock.yaml": "" });
		const result = await run(["init", "--dry-run"], { cwd: dir });
		expect(result.stdout).toContain("src/authz/policy.ts  exists, left unchanged");
		expect(result.stdout).toContain("src/authz/authorizer.ts  would create");
		expect(result.stdout).toContain("Dry run: nothing was written.");
		expect(result.stdout).toContain("Rolebook packages are on npm under the @rolebook scope");
		expect(existsSync(join(dir, "src/authz/authorizer.ts"))).toBe(false);
		// The plan names exact commands, and none would fetch the unrelated unscoped package.
		expect(result.stdout).toContain("pnpm add @rolebook/core@^1.0.0");
		expect(result.stdout).not.toMatch(/\b(add|install)\b[^\n]*\srolebook(@|\s|$)/m);
	});

	test("refuses a directory without package.json, an unknown framework, and an unwritable directory", async () => {
		const empty = project({});
		const result = await run(["init"], { cwd: empty });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("No package.json");
		const dir = project({ "package.json": {} });
		expect((await run(["init", "--framework", "rails"], { cwd: dir })).code).toBe(2);
		// Root ignores directory permissions, so this part needs an ordinary user.
		if (AS_ROOT) return;
		const locked = project({ "package.json": {}, "src/authz/.keep": "" });
		chmodSync(join(locked, "src/authz"), 0o500);
		try {
			const denied = await run(["init"], { cwd: locked });
			expect(denied.code).toBe(2);
			expect(denied.stderr).toContain("Could not create");
		} finally {
			chmodSync(join(locked, "src/authz"), 0o700);
		}
	});

	test("a symbolic link anywhere on the way is refused, and nothing is written outside the project", async () => {
		const outside = project({});
		for (const layout of ["src", "authz"] as const) {
			const dir = project({ "package.json": {} });
			if (layout === "src") symlinkSync(outside, join(dir, "src"));
			else {
				mkdirSync(join(dir, "src"));
				symlinkSync(outside, join(dir, "src", "authz"));
			}
			const result = await run(["init"], { cwd: dir });
			expect({ layout, code: result.code }).toEqual({ layout, code: 2 });
			expect(result.stderr).toContain("is a symbolic link");
			expect(readdirSync(outside)).toEqual([]);
		}
	});

	test("a dangling link at a file's name counts as existing and is not followed", async () => {
		const outside = project({});
		const dir = project({ "package.json": {}, "src/authz/.keep": "" });
		symlinkSync(join(outside, "planted.ts"), join(dir, "src/authz/policy.ts"));
		const result = await run(["init"], { cwd: dir });
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("src/authz/policy.ts  exists, left unchanged");
		expect(existsSync(join(outside, "planted.ts"))).toBe(false);
		expect((await run(["init", "--dry-run"], { cwd: dir })).stdout).toContain(
			"src/authz/policy.ts  exists",
		);
	});

	test("src that is a file is a clean error", async () => {
		const dir = project({ "package.json": {}, src: "not a directory" });
		const result = await run(["init"], { cwd: dir });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("src exists and is not a directory");
		expect(
			(await run(["init", "--dry-run"], { cwd: project({ "package.json": {} }) })).stdout,
		).toContain("lib/authz/policy.ts  would create");
	});

	// Root ignores directory permissions.
	test.skipIf(AS_ROOT)(
		"a failed write leaves no file, and a retry writes the whole file",
		async () => {
			const dir = project({ "package.json": {}, "src/authz/.keep": "" });
			chmodSync(join(dir, "src/authz"), 0o500);
			try {
				expect((await run(["init"], { cwd: dir })).code).toBe(2);
			} finally {
				chmodSync(join(dir, "src/authz"), 0o700);
			}
			expect(readdirSync(join(dir, "src/authz"))).toEqual([".keep"]);
			const retry = await run(["init"], { cwd: dir });
			expect(retry.stdout).toContain("src/authz/policy.ts  created");
			expect(readFileSync(join(dir, "src/authz/policy.ts"), "utf8")).toContain("definePolicy({");
			expect(readdirSync(join(dir, "src/authz")).sort()).toEqual([
				".keep",
				"authorizer.ts",
				"policy.ts",
			]);
		},
	);

	test("the generated files type-check against the built packages", () => {
		for (const framework of ["next", "hono", "express", "fastify", "node"] as const) {
			// Inside the repository, so hono, express and fastify resolve from its node_modules.
			const dir = mkdtempSync(join(import.meta.dir, `.init-${framework}-`));
			scratch.push(dir);
			writeFileSync(join(dir, "package.json"), "{}");
			const created = Bun.spawnSync(
				[
					process.execPath,
					join(import.meta.dir, "../src/bin.ts"),
					"init",
					"--framework",
					framework,
				],
				{ cwd: dir },
			);
			expect(created.exitCode).toBe(0);
			// Fill in the session hook the way an application would, so the hook's type is checked too.
			const wiring = join(
				dir,
				"lib/authz",
				framework === "next" || framework === "node" ? "authorizer.ts" : "middleware.ts",
			);
			writeFileSync(
				wiring,
				readFileSync(wiring, "utf8").replace(
					"return undefined;",
					`return {
			subject: { type: "user", id: "u1" },
			assignments: [
				{
					subject: { type: "user", id: "u1" },
					role: "project_viewer",
					scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
				},
			],
		};`,
				),
			);
			writeFileSync(
				join(dir, "tsconfig.json"),
				JSON.stringify({
					compilerOptions: {
						target: "ES2022",
						module: "ESNext",
						moduleResolution: "bundler",
						strict: true,
						exactOptionalPropertyTypes: true,
						noUncheckedIndexedAccess: true,
						noUnusedLocals: true,
						noUnusedParameters: true,
						noEmit: true,
						skipLibCheck: true,
						lib: ["ES2022", "DOM"],
						types: ["node"],
						paths: {
							"@rolebook/core": [join(REPO, "dist/index.d.ts")],
							"@rolebook/core/middleware/*": [join(REPO, "dist/middleware/*")],
						},
					},
					include: ["lib/**/*.ts"],
				}),
			);
			const checked = Bun.spawnSync([join(REPO, "node_modules/.bin/tsc"), "-p", "tsconfig.json"], {
				cwd: dir,
			});
			expect({ framework, output: checked.stdout.toString() + checked.stderr.toString() }).toEqual({
				framework,
				output: "",
			});
		}
	}, 60_000);
});
