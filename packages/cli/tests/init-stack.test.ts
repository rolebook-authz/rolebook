import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../src/cli.js";
import { type PlannedPackage, runInit } from "../src/commands/init.js";
import type { CliIo } from "../src/io.js";
import {
	declaredDependencies,
	everyDeclaredDependency,
	everyDeclaredRange,
	type Manifest,
} from "../src/project.js";
import { PACKAGE_RANGES, SHARING_2_FLOORS, SHARING_2_ONLY_PEERS } from "../src/recipes.js";
import {
	detectAuth,
	detectDatabase,
	detectPackageManager,
	displayCommand,
	installCommands,
	packageManagerField,
} from "../src/stack.js";
import { project } from "./temp.js";

interface Exec {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly stdoutToStderr: boolean;
}

/** Runs init in-process with scripted answers and a recording package-manager runner. */
async function init(
	argv: readonly string[],
	options: {
		readonly cwd: string;
		readonly answers?: readonly string[];
		readonly status?: number;
		readonly exec?: boolean;
	},
) {
	let stdout = "";
	let stderr = "";
	const questions: string[] = [];
	const ran: Exec[] = [];
	const answers = [...(options.answers ?? [])];
	const io: CliIo = {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
		env: {},
		cwd: options.cwd,
		...(options.answers === undefined
			? {}
			: {
					ask: async (question: string) => {
						questions.push(question);
						return answers.shift();
					},
				}),
		...(options.exec === false
			? {}
			: {
					exec: async (command, args, { cwd, stdoutToStderr }) => {
						ran.push({ command, args, cwd, stdoutToStderr });
						return options.status ?? 0;
					},
				}),
	};
	const code = await runCli(["init", ...argv], io);
	return { code, stdout, stderr, questions, ran, json: () => JSON.parse(stdout) };
}

const readManifestFrom =
	(manifests: Readonly<Record<string, object>>) =>
	(dir: string): object | undefined =>
		manifests[dir];

describe("stack detection", () => {
	test("the packageManager field names the package manager", () => {
		expect(packageManagerField({ packageManager: "pnpm@9.1.0" } as object)).toBe("pnpm");
		expect(packageManagerField({ packageManager: "yarn@4.0.0+sha.1" } as object)).toBe("yarn");
		expect(packageManagerField({ packageManager: "deno@2" } as object)).toBeUndefined();
		expect(packageManagerField({ packageManager: 7 } as object)).toBeUndefined();
		expect(packageManagerField(undefined)).toBeUndefined();
	});

	test("each lockfile names its package manager, and the field wins at the same level", () => {
		for (const [file, manager] of [
			["bun.lock", "bun"],
			["bun.lockb", "bun"],
			["pnpm-lock.yaml", "pnpm"],
			["yarn.lock", "yarn"],
			["package-lock.json", "npm"],
		] as const) {
			const dir = project({ [file]: "" });
			expect(detectPackageManager(dir, () => undefined)).toEqual({
				name: manager,
				root: dir,
				evidence: [file],
				ambiguous: false,
				candidates: [manager],
			});
		}
		const dir = project({ "package-lock.json": "" });
		const field = readManifestFrom({ [dir]: { packageManager: "bun@1.4.3" } });
		expect(detectPackageManager(dir, field)).toMatchObject({
			name: "bun",
			evidence: ["packageManager field"],
		});
	});

	test("a workspace package is owned by the root lockfile, and two lockfiles are ambiguous", () => {
		const root = project({ "pnpm-lock.yaml": "", "packages/app/package.json": {} });
		expect(detectPackageManager(join(root, "packages/app"), () => undefined)).toMatchObject({
			name: "pnpm",
			root,
		});
		const both = project({ "yarn.lock": "", "package-lock.json": "" });
		expect(detectPackageManager(both, () => undefined)).toEqual({
			name: undefined,
			root: both,
			evidence: ["yarn.lock", "package-lock.json"],
			ambiguous: true,
			candidates: ["yarn", "npm"],
		});
	});

	test("a driver names the database; Prisma alone never does", () => {
		expect(detectDatabase({ dependencies: { pg: "*" } })).toEqual({
			value: "postgres",
			candidates: ["postgres"],
			evidence: ["pg"],
			orms: [],
		});
		expect(detectDatabase({ devDependencies: { "better-sqlite3": "*" } }).value).toBe("sqlite");
		expect(detectDatabase({ dependencies: { "@prisma/client": "*", prisma: "*" } })).toEqual({
			value: undefined,
			candidates: [],
			evidence: [],
			orms: ["prisma", "@prisma/client"],
		});
		expect(
			detectDatabase({ dependencies: { "@prisma/client": "*", pg: "*", "@libsql/client": "*" } }),
		).toMatchObject({ value: undefined, candidates: ["postgres", "sqlite"] });
	});

	test("a sign-in provider is detected from its packages; custom never is", () => {
		expect(detectAuth({ dependencies: { "better-auth": "*" } }).value).toBe("better-auth");
		expect(detectAuth({ dependencies: { "@clerk/nextjs": "*" } })).toEqual({
			value: "clerk",
			candidates: ["clerk"],
			evidence: ["@clerk/nextjs"],
		});
		expect(detectAuth({ dependencies: { "@workos-inc/authkit-nextjs": "*" } }).value).toBe(
			"workos",
		);
		expect(detectAuth({ dependencies: { "@clerk/backend": "*", "better-auth": "*" } })).toEqual({
			value: undefined,
			candidates: ["better-auth", "clerk"],
			evidence: ["better-auth", "@clerk/backend"],
		});
		expect(detectAuth({}).value).toBeUndefined();
	});

	test("install commands for each package manager, quoted for a shell when shown", () => {
		const deps = ["@rolebook/core@^1.0.0"];
		const dev = ["@rolebook/cli@^1.1.0"];
		expect(installCommands("bun", deps, dev, false).map(displayCommand)).toEqual([
			"bun add @rolebook/core@^1.0.0",
			"bun add --dev @rolebook/cli@^1.1.0",
		]);
		expect(installCommands("pnpm", deps, dev, false).map(displayCommand)).toEqual([
			"pnpm add @rolebook/core@^1.0.0",
			"pnpm add --save-dev @rolebook/cli@^1.1.0",
		]);
		expect(installCommands("npm", deps, dev, false).map(displayCommand)).toEqual([
			"npm install @rolebook/core@^1.0.0",
			"npm install --save-dev @rolebook/cli@^1.1.0",
		]);
		expect(installCommands("yarn", [], dev, false).map(displayCommand)).toEqual([
			"yarn add --dev @rolebook/cli@^1.1.0",
		]);
		expect(installCommands("npm", [], [], true)).toEqual([{ command: "npm", args: ["install"] }]);
		expect(installCommands("npm", [], [], false)).toEqual([]);
		expect(displayCommand({ command: "npm", args: ["install", "a@>=1 <2", "it's"] })).toBe(
			"npm install 'a@>=1 <2' 'it'\\''s'",
		);
	});
});

describe("init plans", () => {
	test("Core only is the default without a terminal: one runtime package, the CLI as a dev tool", async () => {
		const dir = project({ "package.json": { dependencies: { hono: "*" } }, "bun.lock": "" });
		const result = await init(["--json"], { cwd: dir });
		expect(result.code).toBe(0);
		const plan = result.json();
		expect(plan).toMatchObject({
			mode: "core",
			framework: "hono",
			projectDir: dir,
			workspaceRoot: dir,
			choices: {
				mode: { value: "core", source: "default" },
				framework: { value: "hono", source: "detected" },
				packageManager: { value: "bun", source: "detected", evidence: ["bun.lock"] },
			},
			dependencies: [{ name: "@rolebook/core", range: "^1.0.0", status: "add" }],
			devDependencies: [{ name: "@rolebook/cli", range: "^1.1.0", status: "add" }],
			install: {
				status: "skipped",
				commands: [
					{ command: "bun", args: ["add", "@rolebook/core@^1.0.0"] },
					{ command: "bun", args: ["add", "--dev", "@rolebook/cli@^1.1.0"] },
				],
			},
			files: [
				{ path: "lib/authz/policy.ts", status: "created" },
				{ path: "lib/authz/middleware.ts", status: "created" },
			],
			conflicts: [],
		});
		expect(plan.choices.db).toBeUndefined();
		expect(plan.nextSteps).toContain(
			"Install the packages: bun add @rolebook/core@^1.0.0 && bun add --dev @rolebook/cli@^1.1.0 (or run init again with --install)",
		);
		expect(result.ran).toEqual([]);
	});

	test("a sharing option chooses sharing; --mode core with one is a usage error", async () => {
		const dir = project({ "package.json": { dependencies: { pg: "*", "better-auth": "*" } } });
		const plan = (await init(["--json", "--dry-run", "--react"], { cwd: dir })).json();
		expect(plan.choices).toMatchObject({
			mode: { value: "sharing", source: "flag" },
			db: { value: "postgres", source: "detected", evidence: ["pg"] },
			auth: { value: "better-auth", source: "detected", evidence: ["better-auth"] },
			react: { value: true, source: "flag" },
			packageManager: { value: "npm", source: "default" },
		});
		expect(plan.dependencies.map((pkg: { name: string }) => pkg.name)).toEqual([
			"@rolebook/core",
			"@rolebook/sharing",
			"@rolebook/better-auth",
			"better-auth",
			"@rolebook/sharing-postgres",
			"pg",
			"@rolebook/client",
			"@rolebook/react",
			"nanostores",
		]);
		expect(plan.dependencies[3]).toEqual({
			name: "better-auth",
			range: "*",
			status: "not-installed",
		});
		expect(plan.notes[0]).toContain("organization plugin");
		const refused = await init(["--mode", "core", "--db", "sqlite"], { cwd: dir });
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("--db is a resource sharing option: use --mode sharing");
	});

	test("PostgreSQL refuses incompatible peer plans before writing files or installing", async () => {
		const args = ["--json", "--mode", "sharing", "--db", "postgres", "--auth", "custom"];
		for (const [manifest, pin] of [
			[{ dependencies: { "@rolebook/server": "1.1.0" } }, "@rolebook/server@1.1.0"],
			[{ devDependencies: { "@rolebook/cli": "~1.0.0" } }, "@rolebook/cli@~1.0.0"],
			[
				{ dependencies: { "@rolebook/server": "1.1.0", "@rolebook/sharing": "^2.0.0" } },
				"@rolebook/server@1.1.0",
			],
			[{ dependencies: { "@rolebook/sharing": "1.1.0" } }, "@rolebook/sharing@1.1.0"],
			[{ peerDependencies: { "@rolebook/sharing": "~1.1.0" } }, "@rolebook/sharing@~1.1.0"],
			[
				{ dependencies: { "@rolebook/sharing-postgres": "1.1.0" } },
				"@rolebook/sharing-postgres@1.1.0",
			],
			[
				{
					dependencies: { "@rolebook/sharing": "^2.0.0" },
					optionalDependencies: { "@rolebook/sharing": "1.1.0" },
				},
				"@rolebook/sharing@1.1.0",
			],
		] as const) {
			const cwd = project({ "package.json": manifest });
			for (const flag of ["--dry-run", "--install"]) {
				const result = await init([...args, flag], { cwd });
				expect(result.code).toBe(2);
				expect(result.stderr).toContain(pin);
				expect(result.stderr).toContain("^1.2.0");
				expect(result.ran).toEqual([]);
				expect(existsSync(join(cwd, "lib", "authz"))).toBe(false);
			}
		}
		const withAdapter = await init(
			["--json", "--dry-run", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"],
			{
				cwd: project({
					"package.json": {
						dependencies: { "@rolebook/server": "1.1.0", "@rolebook/sharing-postgres": "^1.2.0" },
					},
				}),
			},
		);
		expect(withAdapter.stderr).toContain("@rolebook/server@1.1.0");
		const installed = await init([...args, "--dry-run"], {
			cwd: project({
				"package.json": { dependencies: { "@rolebook/sharing": "^1.0.0" } },
				"node_modules/@rolebook/sharing/package.json": {
					name: "@rolebook/sharing",
					version: "1.1.0",
				},
			}),
		});
		expect(installed.stderr).toContain("@rolebook/sharing@1.1.0");
		for (const dependencies of [
			{},
			{ "@rolebook/sharing": "^2.0.0" },
			{ "@rolebook/sharing": "1.2.0", "@rolebook/server": "1.1.0" },
		]) {
			const result = await init([...args, "--dry-run"], {
				cwd: project({ "package.json": { dependencies } }),
			});
			expect(result.code).toBe(0);
			expect(result.json().install.commands[0].args).toContain("@rolebook/sharing-postgres@^1.2.0");
		}
	});

	test("SQLite: Sharing is added at ^2.0.0 for a new project, at 1.x beside a declared companion that predates Sharing 2", async () => {
		const sharing = (plan: { dependencies: PlannedPackage[] }) =>
			plan.dependencies.find((pkg) => pkg.name === "@rolebook/sharing");
		const plan = async (files: Record<string, string | object>) =>
			(
				await init(
					["--json", "--dry-run", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"],
					{
						cwd: project(files),
					},
				)
			).json();
		// A new project: Sharing 2 and every companion at its first release that accepts it.
		const fresh = await plan({ "package.json": { dependencies: {} } });
		expect(sharing(fresh)).toEqual({ name: "@rolebook/sharing", range: "^2.0.0", status: "add" });
		expect(fresh.notes.some((note: string) => note.includes("@rolebook/sharing is added"))).toBe(
			false,
		);
		// A companion pinned at 1.1.0 (installed), and one whose declared range starts there.
		for (const files of [
			{
				"package.json": { dependencies: { "@rolebook/server": "1.1.0" } },
				"node_modules/@rolebook/server/package.json": {
					name: "@rolebook/server",
					version: "1.1.0",
				},
			},
			{ "package.json": { dependencies: { "@rolebook/server": "~1.1.0" } } },
			// A range init cannot read counts as one that may predate Sharing 2.
			{ "package.json": { dependencies: { "@rolebook/server": "latest" } } },
		]) {
			const pinned = await plan(files);
			expect(sharing(pinned)).toEqual({
				name: "@rolebook/sharing",
				range: "^1.1.0",
				status: "add",
			});
			const note = pinned.notes.find((text: string) => text.includes("@rolebook/sharing is added"));
			expect(note).toContain(
				"@rolebook/sharing is added at ^1.1.0, not ^2.0.0, because @rolebook/server@",
			);
			expect(pinned.install.commands[0].args).toContain("@rolebook/sharing@^1.1.0");
		}
		// The CLI as a dev dependency below its floor counts too.
		const cli = await plan({ "package.json": { devDependencies: { "@rolebook/cli": "^1.0.0" } } });
		expect(sharing(cli)?.range).toBe("^1.1.0");
		// Companions on a release that accepts Sharing 2 (installed, declared, or a later major).
		for (const files of [
			{
				"package.json": { dependencies: { "@rolebook/server": "^1.1.0" } },
				"node_modules/@rolebook/server/package.json": {
					name: "@rolebook/server",
					version: "1.2.0",
				},
			},
			{ "package.json": { dependencies: { "@rolebook/sharing-postgres": "^1.3.0" } } },
			{ "package.json": { dependencies: { "@rolebook/server": "2.0.0" } } },
		]) {
			expect(sharing(await plan(files))?.range).toBe("^2.0.0");
		}
		// Sharing already declared is left as it is, whatever the companions.
		const declared = await plan({
			"package.json": {
				dependencies: { "@rolebook/sharing": "^1.0.0", "@rolebook/server": "1.0.0" },
			},
		});
		expect(sharing(declared)).toEqual({
			name: "@rolebook/sharing",
			range: "^1.0.0",
			status: "not-installed",
		});
		// Declared in an optional or peer dependency section, Sharing is the project's own too: no
		// ^2.0.0 install is planned beside it.
		for (const section of ["optionalDependencies", "peerDependencies"]) {
			const elsewhere = await plan({
				"package.json": { [section]: { "@rolebook/sharing": "^1.1.0" } },
			});
			expect({ section, sharing: sharing(elsewhere) }).toEqual({
				section,
				sharing: { name: "@rolebook/sharing", range: "^1.1.0", status: "not-installed" },
			});
			expect(JSON.stringify(elsewhere.install.commands)).not.toContain("@rolebook/sharing@");
		}
		// Declared in two sections, in either order, Sharing is never planned again, and the range
		// shown is the one npm installs (optionalDependencies over dependencies).
		for (const [manifest, range] of [
			[
				{
					dependencies: { "@rolebook/sharing": "^2.0.0" },
					optionalDependencies: { "@rolebook/sharing": "^1.1.0" },
				},
				"^1.1.0",
			],
			[
				{
					optionalDependencies: { "@rolebook/sharing": "^2.0.0" },
					dependencies: { "@rolebook/sharing": "^1.1.0" },
				},
				"^2.0.0",
			],
		] as const) {
			const both = await plan({ "package.json": manifest });
			expect(sharing(both)).toEqual({ name: "@rolebook/sharing", range, status: "not-installed" });
			expect(JSON.stringify(both.install.commands)).not.toContain("@rolebook/sharing@");
		}
	});

	test("SQLite refuses pinned or installed companions before writes, even outside the recipe", async () => {
		const args = ["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"];
		for (const [name, old, required, section] of [
			["@rolebook/better-auth", "1.2.1", "^1.3.0", "dependencies"],
			["@rolebook/cli", "1.1.0", "^1.2.0", "devDependencies"],
			["@rolebook/sharing-clerk", "1.1.0", "^1.2.0", "optionalDependencies"],
			["@rolebook/sharing-workos", "1.1.0", "^1.2.0", "dependencies"],
			["@rolebook/teams", "1.1.0", "^1.2.0", "peerDependencies"],
		] as const) {
			for (const [spec, installed] of [
				[old, false],
				[`~${old}`, false],
				[`^${old}`, true],
				["workspace:*", true],
			] as const) {
				const manifest = { [section]: { [name]: spec } };
				const cwd = project({
					"package.json": manifest,
					...(installed
						? {
								"package-lock.json": {
									lockfileVersion: 3,
									packages: { [`node_modules/${name}`]: { version: old } },
								},
								[`node_modules/${name}/package.json`]: { name, version: old },
							}
						: {}),
				});
				const before = readdirSync(cwd, { recursive: true }).sort();
				const result = await init([...args, "--install"], { cwd });
				expect({ name, spec, code: result.code }).toEqual({ name, spec, code: 2 });
				expect(result.stderr).toContain(`${name}@${installed ? old : spec}`);
				expect(result.stderr).toContain(`Update ${name} to ${required}`);
				expect(result.ran).toEqual([]);
				expect(readdirSync(cwd, { recursive: true }).sort()).toEqual(before);
				expect(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))).toEqual(manifest);
			}
		}
	});

	test("SQLite checks all companion declarations and the project's hoisted installation", async () => {
		const args = [
			"--json",
			"--mode",
			"sharing",
			"--db",
			"sqlite",
			"--auth",
			"custom",
			"--no-install",
		];
		const name = "@rolebook/teams";
		for (const files of [
			{
				"app/package.json": {
					dependencies: { [name]: "^1.2.0" },
					peerDependencies: { [name]: "npm:@rolebook/teams@<1.2.0" },
				},
			},
			{ "app/package.json": { dependencies: { [name]: null } } },
			{
				"app/package.json": { dependencies: { [name]: "^1.1.0" } },
				"node_modules/@rolebook/teams/package.json": { name, version: "1.1.0" },
			},
			{
				"app/package.json": { dependencies: { [name]: "latest" } },
				"node_modules/@rolebook/teams/package.json": { name },
			},
		]) {
			const cwd = join(project(files), "app");
			const result = await init(args, { cwd });
			expect(result.code).toBe(2);
			expect(result.stderr).toContain(name);
			expect(result.stderr).toContain("^1.2.0");
			expect(existsSync(join(cwd, "lib"))).toBe(false);
		}
	});

	test("SQLite reports all required companion upgrades in one dry run", async () => {
		const cwd = project({
			"package.json": {
				dependencies: { "@rolebook/better-auth": "1.2.1" },
				devDependencies: { "@rolebook/cli": "1.1.0" },
			},
		});
		const result = await init(
			["--json", "--dry-run", "--mode", "sharing", "--auth", "better-auth", "--db", "sqlite"],
			{ cwd },
		);
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("Update @rolebook/better-auth to ^1.3.0");
		expect(result.stderr).toContain("Update @rolebook/cli to ^1.2.0");
		expect(result.stderr).toContain("@rolebook/sharing-sqlite ^2.0.0");
	});

	test("SQLite keeps compatible and opaque companion specs and notes unverified installations", async () => {
		const args = [
			"--json",
			"--mode",
			"sharing",
			"--db",
			"sqlite",
			"--auth",
			"clerk",
			"--package-manager",
			"bun",
			"--dry-run",
		];
		const name = "@rolebook/sharing-clerk";
		for (const spec of [
			"^1.1.0",
			"~1.1.0 || ^1.2.0",
			"latest",
			"workspace:*",
			"git+https://example.org/repo.git",
		]) {
			for (const installed of [false, true]) {
				const cwd = project({
					"package.json": { dependencies: { [name]: spec } },
					...(installed
						? { [`node_modules/${name}/package.json`]: { name, version: "1.2.0" } }
						: {}),
				});
				const result = await init(args, { cwd });
				expect(result.code).toBe(0);
				const plan = result.json();
				expect(plan.dependencies).toContainEqual({
					name,
					range: spec,
					status: installed ? "declared" : "not-installed",
				});
				expect(
					plan.notes.some((note: string) => note.includes(name) && note.includes("^1.2.0")),
				).toBe(!installed);
			}
		}
	});

	test("SQLite checks later companion majors against the adapter without recommending a downgrade", async () => {
		const args = [
			"--json",
			"--mode",
			"sharing",
			"--db",
			"sqlite",
			"--auth",
			"custom",
			"--no-install",
		];
		const adapter = "@rolebook/sharing-sqlite";
		for (const name of ["@rolebook/teams", "@rolebook/better-auth"]) {
			for (const [installed, peer, expected] of [
				[false, undefined, "note"],
				[true, undefined, "note"],
				[true, "^2.0.0 || ^3.0.0", "accept"],
				[true, "^3.0.0", "refuse"],
				[true, ">2.0.0 <2.0.1", "refuse"],
			] as const) {
				const cwd = project({
					"package.json": { dependencies: { [name]: "^2.0.0" } },
					...(installed
						? {
								[`node_modules/${name}/package.json`]: {
									name,
									version: "2.0.0",
									peerDependencies: { [adapter]: peer },
								},
							}
						: {}),
				});
				const result = await init(args, { cwd });
				expect({ name, installed, peer, code: result.code }).toEqual({
					name,
					installed,
					peer,
					code: expected === "refuse" ? 2 : 0,
				});
				expect(existsSync(join(cwd, "lib", "authz"))).toBe(expected !== "refuse");
				if (expected === "refuse") {
					expect(result.stderr).toContain(`${name}@2.0.0`);
					expect(result.stderr).toContain(adapter);
					expect(result.stderr).not.toContain("to ^1.");
				} else {
					expect(result.json().notes.some((note: string) => note.includes(name))).toBe(
						expected === "note",
					);
				}
			}
		}
	});

	test("SQLite checks client declarations, installed optional peers and the imports visible to generated code", async () => {
		const client = "@libsql/client";
		const clerk = "@rolebook/sharing-clerk";
		const args = [
			"--json",
			"--mode",
			"sharing",
			"--db",
			"sqlite",
			"--auth",
			"custom",
			"--package-manager",
		];
		for (const [manager, name, version, files] of [
			["npm", client, "^0.18.0", { "package.json": { dependencies: { [client]: "^0.18.0" } } }],
			[
				"npm",
				client,
				"0.18.0",
				{
					"package.json": { dependencies: { [client]: "^0.17.0" } },
					"node_modules/@libsql/client/package.json": { version: "0.17.4" },
					"src/node_modules/@libsql/client/package.json": { version: "0.18.0" },
				},
			],
			[
				"bun",
				client,
				"0.18.0",
				{ "package.json": {}, "node_modules/@libsql/client/package.json": { version: "0.18.0" } },
			],
			[
				"bun",
				clerk,
				"1.1.0",
				{
					"package.json": { dependencies: { [clerk]: "^1.2.0" } },
					"node_modules/@rolebook/sharing-clerk/package.json": { version: "1.2.0" },
					"src/node_modules/@rolebook/sharing-clerk/package.json": { version: "1.1.0" },
				},
			],
		] as const) {
			const cwd = project(files);
			const result = await init(
				[
					...args.map((arg) => (name === clerk && arg === "custom" ? "clerk" : arg)),
					manager,
					"--install",
				],
				{ cwd },
			);
			expect(result.code).toBe(2);
			expect(result.stderr).toContain(`${name}@${version}`);
			expect(result.ran).toEqual([]);
			expect(existsSync(join(cwd, "src/authz")) || existsSync(join(cwd, "lib/authz"))).toBe(false);
		}
		const cwd = project({
			"package.json": {
				dependencies: {
					"better-sqlite3": "*",
					[client]: "^0.17.0",
					"@rolebook/sharing-sqlite": "^1 || ^2",
				},
			},
			"node_modules/@libsql/client/package.json": { version: "0.17.4" },
		});
		const result = await init([...args, "npm", "--dry-run"], { cwd });
		expect(result.code).toBe(0);
		const notes = result.json().notes.join(" ");
		expect(notes).toContain("Found better-sqlite3. This recipe uses @libsql/client");
		expect(notes).toContain("stale data");
		expect(notes).toContain("lockfile resolves to a stable 2.x");
	});

	test("SQLite checks the companion peer against the adapter the generated files resolve", async () => {
		const adapter = "@rolebook/sharing-sqlite";
		const name = "@rolebook/teams";
		for (const version of ["2.0.0", "2.1.0"]) {
			const cwd = project({
				"package.json": { dependencies: { [name]: "^2.0.0", [adapter]: "^2.0.0" } },
				[`node_modules/${name}/package.json`]: {
					name,
					version: "2.0.0",
					peerDependencies: { [adapter]: "^2.1.0" },
				},
				[`node_modules/${adapter}/package.json`]: { name: adapter, version: "2.1.0" },
				[`lib/node_modules/${adapter}/package.json`]: { name: adapter, version },
			});
			const result = await init(
				["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom", "--no-install"],
				{ cwd },
			);
			const compatible = version === "2.1.0";
			expect(result.code).toBe(compatible ? 0 : 2);
			expect(existsSync(join(cwd, "lib", "authz"))).toBe(compatible);
			if (!compatible) {
				expect(result.stderr).toContain(`${name}@2.0.0`);
				expect(result.stderr).toContain(`${adapter}@2.0.0`);
				expect(result.stderr).toContain("^2.1.0");
			}
		}
	});

	test("only SQLite recipes raise the install floors for the CLI and sign-in integrations", async () => {
		for (const [auth, name, sqlite, postgres] of [
			["better-auth", "@rolebook/better-auth", "^1.3.0", "^1.2.0"],
			["clerk", "@rolebook/sharing-clerk", "^1.2.0", "^1.1.0"],
			["workos", "@rolebook/sharing-workos", "^1.2.0", "^1.1.0"],
		] as const) {
			for (const db of ["sqlite", "postgres"]) {
				const cwd = project({ "package.json": {} });
				const result = await init(
					[
						"--json",
						"--dry-run",
						"--mode",
						"sharing",
						"--auth",
						auth,
						"--db",
						db,
						"--package-manager",
						"bun",
					],
					{ cwd },
				);
				expect(result.code).toBe(0);
				const plan = result.json();
				expect(plan.dependencies).toContainEqual({
					name,
					range: db === "sqlite" ? sqlite : postgres,
					status: "add",
				});
				expect(plan.install.commands[0].args).toContain(
					`${name}@${db === "sqlite" ? sqlite : postgres}`,
				);
				expect(plan.install.commands[1].args).toContain(
					db === "sqlite" ? "@rolebook/cli@^1.2.0" : "@rolebook/cli@^1.1.0",
				);
			}
		}
	});

	test("SQLite listing providers require Bun before scaffolding or installing", async () => {
		for (const auth of ["clerk", "workos"])
			for (const flag of ["--dry-run", "--install"]) {
				const cwd = project({ "package.json": {} });
				const result = await init(
					[
						"--json",
						"--mode",
						"sharing",
						"--db",
						"sqlite",
						"--auth",
						auth,
						"--package-manager",
						"npm",
						flag,
					],
					{ cwd },
				);
				expect(result.code).toBe(2);
				expect(result.stderr).toContain("--package-manager bun");
				expect(result.stderr).toContain("--db postgres");
				expect(result.ran).toEqual([]);
				expect(readdirSync(cwd)).toEqual(["package.json"]);
			}
	});

	test("Better Auth preserves an existing 1.2 worker pair, checking the actual peer and client", async () => {
		const adapter = "@rolebook/sharing-sqlite";
		const plugin = "@rolebook/better-auth";
		const args = [
			"--json",
			"--mode",
			"sharing",
			"--db",
			"sqlite",
			"--auth",
			"better-auth",
			"--no-install",
		];
		for (const [spec, installed, peer, client, ok] of [
			["^1.2.0", "1.2.1", "^1", "^0.17", true],
			["1.2.1", undefined, "^1", "^0.17", true],
			["NPM:@rolebook/sharing-sqlite@^1.2.0", undefined, "^1", "^0.17", true],
			["^1.2.0 || >=2.1.0-rc.1 <2.1.0", undefined, "^1", "^0.17", true],
			["^1.2.0 || >2.0.0 <2.0.1", undefined, "^1", "^0.17", true],
			["^1 || ^2", "1.2.1", "^1", "^0.17", true],
			["workspace:*", "1.2.1", "^1", "^0.17", true],
			["^1.2.0", "1.2.1", "^2", "^0.17", false],
			["^1.2.0", "1.2.1", "^1", "^0.18", false],
			["^2", "1.2.1", "^1", "^0.17", false],
			["^2 || >=1.3.0-rc.1 <1.3.0", "1.2.1", "^1", "^0.17", false],
			["^1", "1.1.0", "^1", "^0.17", false],
			["^1.2.0", "2.0.0", "^1", "^0.17", false],
			["01.2.1", "1.2.1", "^1", "^0.17", false],
		] as const) {
			const cwd = project({
				"package.json": {
					dependencies: { [adapter]: spec, [plugin]: "1.2.1", "@libsql/client": client },
					devDependencies: { "@rolebook/cli": "^1.1.0" },
				},
				...(installed ? { [`node_modules/${adapter}/package.json`]: { version: installed } } : {}),
				[`node_modules/${plugin}/package.json`]: {
					version: "1.2.1",
					peerDependencies: { [adapter]: peer },
				},
				"node_modules/@rolebook/cli/package.json": {
					version: "1.1.0",
					peerDependencies: { [adapter]: "^1" },
				},
			});
			const result = await init(args, { cwd });
			expect({ spec, installed, peer, client, code: result.code }).toEqual({
				spec,
				installed,
				peer,
				client,
				code: ok ? 0 : 2,
			});
			expect(existsSync(join(cwd, "lib/authz"))).toBe(ok);
			if (spec === "01.2.1") {
				expect(result.stderr).toContain("Invalid version range");
				expect(result.stderr).toContain(`Install ${adapter} ^2.0.0`);
			}
			if (spec.startsWith("^2")) {
				expect(result.stderr).toContain(`Update ${adapter} to ^2.0.0`);
				expect(result.stderr).not.toContain(`Update ${adapter} to ^1.2.0`);
			}
			if (ok) {
				expect(result.json().notes.join(" ")).toContain(
					"upgrade to @rolebook/sharing-sqlite ^2.0.0",
				);
				expect(result.json().nextSteps.join(" ")).toContain("bun lib/authz/migrate.ts");
			}
		}
	});

	test("Better Auth adds the compatible worker range for a hoisted SQLite 1.2 project", async () => {
		const adapter = "@rolebook/sharing-sqlite";
		const plugin = "@rolebook/better-auth";
		const root = project({
			"package.json": { workspaces: ["app"], dependencies: { [adapter]: "1.2.1" } },
			"app/package.json": {
				dependencies: { [plugin]: "1.2.1" },
				devDependencies: { "@rolebook/cli": "^1.1.0" },
			},
			[`node_modules/${adapter}/package.json`]: { version: "1.2.1" },
			[`node_modules/${plugin}/package.json`]: {
				version: "1.2.1",
				peerDependencies: { [adapter]: "^1" },
			},
		});
		const result = await init(
			[
				"--json",
				"--mode",
				"sharing",
				"--db",
				"sqlite",
				"--auth",
				"better-auth",
				"--package-manager",
				"bun",
				"--install",
			],
			{ cwd: join(root, "app") },
		);
		expect(result.code).toBe(0);
		expect(result.json().dependencies).toContainEqual({
			name: adapter,
			range: "^1.2.0",
			status: "add",
		});
		expect(result.ran[0]?.args).toContain(`${adapter}@^1.2.0`);
		expect(result.json().notes.join(" ")).toContain("upgrade to @rolebook/sharing-sqlite ^2.0.0");
	});

	test("SQLite validates npm aliases and accepts directory sources before installation", async () => {
		const name = "@rolebook/sharing-sqlite";
		for (const [spec, ok] of [
			["NPM:@rolebook/sharing-sqlite@^1.2.0", false],
			["npm:@example/sqlite@1", false],
			["nPm:@example/sqlite@^2", true],
			["vendor/sqlite adapter", true],
			["file:../sqlite adapter", true],
			["npm:@example/sqlite@next", true],
		] as const)
			for (const installed of [false, true]) {
				const root = project({
					"app/package.json": { dependencies: { [name]: spec } },
					...(installed ? { [`node_modules/${name}/package.json`]: { version: "2.0.0" } } : {}),
				});
				const cwd = join(root, "app");
				const result = await init(
					["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom", "--install"],
					{ cwd },
				);
				expect({ spec, installed, code: result.code }).toEqual({
					spec,
					installed,
					code: ok ? 0 : 2,
				});
				if (!ok) {
					expect(result.ran).toEqual([]);
					expect(readdirSync(cwd)).toEqual(["package.json"]);
				}
			}
	});

	test("SQLite rejects malformed ranges even with a compatible hoisted installation", async () => {
		const name = "@rolebook/sharing-sqlite";
		for (const spec of [
			"2.0.0 <bad",
			">=banana",
			"2.x || not a range",
			"2.0.0 banana",
			"not a range || ^2",
			"npm:@rolebook/sharing-sqlite@>=banana",
			"npm:@example/sqlite@>=banana",
			"2.0.0=2.0.1",
			"npm:npm:sqlite@2",
			"02.0.0",
			"~2.00.0",
			"2.0.01",
			"v02.0.0",
			"npm:@rolebook/sharing-sqlite@02.0.0",
		])
			for (const installed of [false, true]) {
				const cwd = join(
					project({
						"app/package.json": { dependencies: { [name]: spec } },
						...(installed ? { [`node_modules/${name}/package.json`]: { version: "2.0.0" } } : {}),
					}),
					"app",
				);
				const result = await init(
					["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom", "--install"],
					{ cwd },
				);
				expect(result.code).toBe(2);
				expect(result.stderr).toContain("Invalid version range");
				expect(result.ran).toEqual([]);
				expect(readdirSync(cwd)).toEqual(["package.json"]);
			}
	});

	test("SQLite needs a stable adapter version in each declared range", async () => {
		const args = ["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"];
		const name = "@rolebook/sharing-sqlite";
		for (const [range, compatible] of [
			[">2.0.0 <2.0.1", false],
			[">=2.1.0-rc.1 <2.1.0", false],
			["^1 || 2.1.0-rc.1", false],
			[">2.0.0 <2.0.1 || ^2.2.0", true],
			[">=2.1.0-rc.1 <=2.1.0", true],
			["2.0.0 - 2.1.0", true],
			["*", true],
			["2.1.0-rc.1", false],
			["^3", false],
			["^2.0.0-rc.1", true],
			["npm:@rolebook/sharing-sqlite@^1.2.0", false],
			["npm:@rolebook/sharing-sqlite@^2", true],
		] as const) {
			const cwd = project({ "package.json": { peerDependencies: { [name]: range } } });
			const result = await init([...args, "--no-install"], { cwd });
			expect({ range, code: result.code }).toEqual({ range, code: compatible ? 0 : 2 });
			expect(existsSync(join(cwd, "lib", "authz"))).toBe(compatible);
			if (!compatible) expect(result.stderr).toContain(`${name}@${range}`);
		}
	});

	test("SQLite checks the installed adapter even when undeclared or hoisted", async () => {
		const args = ["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"];
		const name = "@rolebook/sharing-sqlite";
		const installed = "node_modules/@rolebook/sharing-sqlite/package.json";
		for (const prefix of ["", "app/", "app/lib/", "app/src/", "app/lib/authz/"]) {
			const cwd = join(
				project({
					"app/package.json": {},
					...(prefix.startsWith("app/") && prefix !== "app/"
						? { [`app/${installed}`]: { name, version: "2.0.0" } }
						: {}),
					[`${prefix}${installed}`]: { name, version: "1.2.1" },
				}),
				"app",
			);
			const before = readdirSync(cwd, { recursive: true }).sort();
			const result = await init([...args, "--no-install"], { cwd });
			expect({ prefix, code: result.code }).toEqual({ prefix, code: 2 });
			expect(result.stderr).toContain(`${name}@1.2.1`);
			expect(readdirSync(cwd, { recursive: true }).sort()).toEqual(before);
		}
	});

	test("SQLite refuses invalid declarations and unverifiable installed copies before installing", async () => {
		const args = ["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"];
		const name = "@rolebook/sharing-sqlite";
		const installed = "node_modules/@rolebook/sharing-sqlite/package.json";
		for (const files of [
			{ "app/package.json": { dependencies: "invalid" } },
			{ "app/package.json": { dependencies: { [name]: "^2.0.0 banana" } } },
			{ "app/package.json": { dependencies: { [name]: 1 } } },
			{ "app/package.json": { dependencies: { [name]: "latest" } }, [`app/${installed}`]: "{" },
			{ "app/package.json": {}, [`app/${installed}`]: { name, version: "2.0.0-rc.1" } },
			...["{", { name }, { name, version: null }, { name, version: 2 }].map((contents) => ({
				"app/package.json": { dependencies: { [name]: "^2" } },
				[`app/${installed}`]: contents,
				[installed]: { name, version: "2.0.0" },
			})),
		]) {
			const cwd = join(project(files), "app");
			const result = await init([...args, "--install"], { cwd });
			expect(result.code).toBe(2);
			expect(result.stderr).toContain(name);
			expect(result.stderr).toContain("^2.0.0");
			expect(result.ran).toEqual([]);
			expect(existsSync(join(cwd, "lib", "authz"))).toBe(false);
		}
	});

	test("SQLite refuses a declared @rolebook/sharing-sqlite that excludes 2.x before writing files or installing, and notes a spec it cannot check", async () => {
		const args = ["--json", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"];
		const adapter = (plan: { dependencies: PlannedPackage[] }) =>
			plan.dependencies.find((pkg) => pkg.name === "@rolebook/sharing-sqlite");
		for (const [files, found] of [
			[{ "package.json": { dependencies: { "@rolebook/sharing-sqlite": "^1.2.0" } } }, "^1.2.0"],
			[{ "package.json": { dependencies: { "@rolebook/sharing-sqlite": "1.2.1" } } }, "1.2.1"],
			[{ "package.json": { devDependencies: { "@rolebook/sharing-sqlite": "~1.2.0" } } }, "~1.2.0"],
			[
				{
					"package.json": {
						dependencies: { "@rolebook/sharing-sqlite": "^2.0.0" },
						optionalDependencies: { "@rolebook/sharing-sqlite": "^1.2.0" },
					},
				},
				"^1.2.0",
			],
			// A spec semver cannot read, with a 1.x copy installed: the installed copy decides.
			[
				{
					"package.json": { dependencies: { "@rolebook/sharing-sqlite": "latest" } },
					"node_modules/@rolebook/sharing-sqlite/package.json": {
						name: "@rolebook/sharing-sqlite",
						version: "1.2.1",
					},
				},
				"1.2.1",
			],
			// The range allows 2.x, but the installed copy is 1.x.
			[
				{
					"package.json": { dependencies: { "@rolebook/sharing-sqlite": "^1.0.0 || ^2.0.0" } },
					"node_modules/@rolebook/sharing-sqlite/package.json": {
						name: "@rolebook/sharing-sqlite",
						version: "1.2.1",
					},
				},
				"1.2.1",
			],
		] as const) {
			for (const driver of [[], ["--package-manager", "npm"]]) {
				const cwd = project(files);
				for (const flag of ["--dry-run", "--install"]) {
					const result = await init([...args, ...driver, flag], { cwd });
					expect({ found, code: result.code }).toEqual({ found, code: 2 });
					expect(result.stderr).toContain(
						`Cannot scaffold the SQLite executor with @rolebook/sharing-sqlite@${found}`,
					);
					expect(result.stderr).toContain("Update @rolebook/sharing-sqlite to ^2.0.0");
					expect(result.ran).toEqual([]);
					expect(existsSync(join(cwd, "lib", "authz"))).toBe(false);
				}
				expect(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))).toEqual(
					files["package.json"],
				);
			}
		}
		// A range that allows 2.x is kept as declared; an absent adapter is added at ^2.0.0.
		for (const range of ["^2.0.0", "^1.0.0 || ^2.0.0"]) {
			const result = await init([...args, "--dry-run"], {
				cwd: project({ "package.json": { dependencies: { "@rolebook/sharing-sqlite": range } } }),
			});
			expect({ range, code: result.code }).toEqual({ range, code: 0 });
			expect(adapter(result.json())).toEqual({
				name: "@rolebook/sharing-sqlite",
				range,
				status: "not-installed",
			});
		}
		const installed = await init([...args, "--dry-run"], {
			cwd: project({
				"package.json": { dependencies: { "@rolebook/sharing-sqlite": "^1.0.0 || ^2.0.0" } },
				"node_modules/@rolebook/sharing-sqlite/package.json": {
					name: "@rolebook/sharing-sqlite",
					version: "2.0.0",
				},
			}),
		});
		expect(installed.code).toBe(0);
		// A spec init cannot judge (a dist-tag, a git URL, a workspace or a file path) and no copy
		// installed: scaffolded, with a note that the generated code needs a stable 2.x release.
		for (const spec of [
			"latest",
			"github:example/sharing-sqlite#main",
			"git+https://example.com/sharing-sqlite.git",
			"workspace:*",
			"file:../sharing-sqlite",
		]) {
			const cwd = project({
				"package.json": { dependencies: { "@rolebook/sharing-sqlite": spec } },
			});
			const result = await init([...args, "--yes"], { cwd });
			expect({ spec, code: result.code }).toEqual({ spec, code: 0 });
			const notes: string[] = result.json().notes;
			expect(notes).toContain(
				`@rolebook/sharing-sqlite@${spec} in package.json is not a version range init can check, and no copy is installed: the generated SQLite code needs a stable 2.x release of @rolebook/sharing-sqlite (^2.0.0). Make sure it resolves to such a release.`,
			);
			expect(adapter(result.json())).toEqual({
				name: "@rolebook/sharing-sqlite",
				range: spec,
				status: "not-installed",
			});
			expect(existsSync(join(cwd, "lib", "authz"))).toBe(true);
			expect(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))).toEqual({
				dependencies: { "@rolebook/sharing-sqlite": spec },
			});
		}
		// The same spec with a 2.x copy installed: the installed copy decides, and there is no note.
		const tagged = await init([...args, "--dry-run"], {
			cwd: project({
				"package.json": { dependencies: { "@rolebook/sharing-sqlite": "latest" } },
				"node_modules/@rolebook/sharing-sqlite/package.json": {
					name: "@rolebook/sharing-sqlite",
					version: "2.0.0",
				},
			}),
		});
		expect(tagged.code).toBe(0);
		expect(tagged.json().notes.some((note: string) => note.includes("not a version range"))).toBe(
			false,
		);
		const fresh = await init([...args, "--dry-run"], {
			cwd: project({ "package.json": { dependencies: {} } }),
		});
		expect(fresh.code).toBe(0);
		expect(adapter(fresh.json())).toEqual({
			name: "@rolebook/sharing-sqlite",
			range: "^2.0.0",
			status: "add",
		});
		expect(fresh.json().install.commands[0].args).toContain("@rolebook/sharing-sqlite@^2.0.0");
	});

	test("every declared @rolebook/* package with a Sharing peer is checked against its floor, whatever the recipe and dependency section", async () => {
		const sharing = (plan: { dependencies: PlannedPackage[] }) =>
			plan.dependencies.find((pkg) => pkg.name === "@rolebook/sharing");
		const plan = async (files: Record<string, string | object>) =>
			(
				await init(
					["--json", "--dry-run", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"],
					{ cwd: project(files) },
				)
			).json();
		// Server 1.1.0 only accepts Sharing 1.x. Packages outside the recipe can also hold
		// Sharing back in any section.
		for (const [manifest, pin] of [
			[{ dependencies: { "@rolebook/server": "1.1.0" } }, "@rolebook/server@1.1.0"],
			[{ dependencies: { "@rolebook/teams": "^1.0.0" } }, "@rolebook/teams@^1.0.0"],
			[{ optionalDependencies: { "@rolebook/http": "~1.1.0" } }, "@rolebook/http@~1.1.0"],
			[{ peerDependencies: { "@rolebook/connector": "1.0.1" } }, "@rolebook/connector@1.0.1"],
			[
				{ peerDependencies: { "@rolebook/console-connector": "1.1.0" } },
				"@rolebook/console-connector@1.1.0",
			],
		] as const) {
			const pinned = await plan({ "package.json": manifest });
			expect({ pin, sharing: sharing(pinned) }).toEqual({
				pin,
				sharing: { name: "@rolebook/sharing", range: "^1.1.0", status: "add" },
			});
			const note = pinned.notes.find((text: string) => text.includes("@rolebook/sharing is added"));
			expect(note).toContain(`because ${pin} in package.json may only accept Sharing 1.x`);
		}
		// At or past their floors they accept Sharing 2.
		for (const manifest of [
			{ dependencies: { "@rolebook/better-auth": "^1.2.0" } },
			{ dependencies: { "@rolebook/teams": "^1.1.0" } },
			{ peerDependencies: { "@rolebook/connector": "^1.1.0" } },
			{ peerDependencies: { "@rolebook/console-connector": "^1.2.0" } },
		]) {
			expect(sharing(await plan({ "package.json": manifest }))?.range).toBe("^2.0.0");
		}
		// Declared in two sections, a companion is held to both declarations, in either order: npm
		// resolves the optionalDependencies entry over the dependencies one, so a range below the
		// floor in either section holds Sharing at ^1.1.0.
		for (const [manifest, pin] of [
			[
				{
					dependencies: { "@rolebook/http": "1.2.0" },
					optionalDependencies: { "@rolebook/http": "1.1.0" },
				},
				"@rolebook/http@1.1.0",
			],
			[
				{
					dependencies: { "@rolebook/http": "1.1.0" },
					optionalDependencies: { "@rolebook/http": "1.2.0" },
				},
				"@rolebook/http@1.1.0",
			],
			[
				{
					devDependencies: { "@rolebook/teams": "^1.1.0" },
					peerDependencies: { "@rolebook/teams": "^1.0.0" },
				},
				"@rolebook/teams@^1.0.0",
			],
		] as const) {
			const pinned = await plan({ "package.json": manifest });
			expect({ pin, sharing: sharing(pinned)?.range }).toEqual({ pin, sharing: "^1.1.0" });
			const note = pinned.notes.find((text: string) => text.includes("@rolebook/sharing is added"));
			expect(note).toContain(`because ${pin} in package.json may only accept Sharing 1.x`);
		}
		// Both declarations at or past the floor: Sharing 2.
		expect(
			sharing(
				await plan({
					"package.json": {
						dependencies: { "@rolebook/http": "1.2.0" },
						optionalDependencies: { "@rolebook/http": "^1.2.0" },
					},
				}),
			)?.range,
		).toBe("^2.0.0");
		// A package without a Sharing peer is not a reason to hold Sharing back.
		expect(
			sharing(await plan({ "package.json": { dependencies: { "@rolebook/guardrails": "1.0.0" } } }))
				?.range,
		).toBe("^2.0.0");
		// Every workspace package with a Sharing peer is in exactly one of the two maps.
		for (const name of Object.keys(SHARING_2_ONLY_PEERS))
			expect({ name, floor: Object.hasOwn(SHARING_2_FLOORS, name) }).toEqual({
				name,
				floor: false,
			});
		const packagesDir = join(import.meta.dir, "..", "..");
		interface Manifest {
			name: string;
			private?: boolean;
			peerDependencies?: Record<string, string>;
		}
		const manifests = readdirSync(packagesDir)
			.map((directory) => join(packagesDir, directory, "package.json"))
			.filter((path) => existsSync(path))
			.map((path) => JSON.parse(readFileSync(path, "utf8")) as Manifest)
			.filter((manifest) => manifest.private !== true);
		/** The package's own Sharing peer, or the one of a peer whose every release needs Sharing 2.x. */
		const sharingPeer = ({ peerDependencies = {} }: Manifest): string | undefined =>
			peerDependencies["@rolebook/sharing"] ??
			manifests
				.filter(
					({ name }) =>
						Object.hasOwn(peerDependencies, name) && Object.hasOwn(SHARING_2_ONLY_PEERS, name),
				)
				.map(sharingPeer)[0];
		for (const manifest of manifests) {
			const peer = sharingPeer(manifest);
			if (peer === undefined) continue;
			expect({
				name: manifest.name,
				covered:
					Object.hasOwn(SHARING_2_FLOORS, manifest.name) ||
					Object.hasOwn(SHARING_2_ONLY_PEERS, manifest.name),
			}).toEqual({ name: manifest.name, covered: true });
			if (Object.hasOwn(SHARING_2_ONLY_PEERS, manifest.name))
				expect(SHARING_2_ONLY_PEERS[manifest.name]).toBe(peer);
		}
		// The floors agree with the ranges a recipe adds; only sharing-sqlite is added at a later
		// major (2.0.0, whose executor forms the scaffold generates), which also accepts Sharing 2.
		for (const [name, floor] of Object.entries(SHARING_2_FLOORS))
			if (Object.hasOwn(PACKAGE_RANGES, name))
				expect({ name, floor }).toEqual({
					name,
					floor: name === "@rolebook/sharing-sqlite" ? "^1.2.0" : (PACKAGE_RANGES[name] as string),
				});
		expect(PACKAGE_RANGES["@rolebook/sharing-sqlite"]).toBe("^2.0.0");
	});

	describe("a declared package that only works with Sharing 2.x", () => {
		const ai = "@rolebook/ai";
		const sharing = "@rolebook/sharing";
		const databases = ["sqlite", "postgres"] as const;
		const plan = (
			db: string,
			manifest: object,
			extra: readonly string[] = ["--auth", "custom"],
			files: Record<string, object> = {},
		) =>
			init(["--json", "--dry-run", "--mode", "sharing", "--db", db, ...extra], {
				cwd: project({ "package.json": manifest, ...files }),
			});
		/** The code of the error that `runCli` prints only as its message. */
		const errorCode = (db: string, manifest: object) =>
			runInit(["--json", "--dry-run", "--mode", "sharing", "--db", db, "--auth", "custom"], {
				stdout: () => {},
				stderr: () => {},
				env: {},
				cwd: project({ "package.json": manifest }),
			}).then(
				() => undefined,
				(error: { code?: string }) => error.code,
			);
		const planned = (result: Awaited<ReturnType<typeof init>>) =>
			result.json().dependencies.find((pkg: PlannedPackage) => pkg.name === sharing);

		test("counts each AI package alone, and all of them together", async () => {
			const adapters = ["@rolebook/mcp", "@rolebook/tanstack-ai", "@rolebook/vercel-ai-sdk"];
			expect(Object.keys(SHARING_2_ONLY_PEERS)).toEqual([ai, ...adapters]);
			// An adapter counts even if the project does not list the engine that it needs.
			for (const names of [...[ai, ...adapters].map((name) => [name]), adapters, [ai, ...adapters]])
				for (const db of databases) {
					const declared = Object.fromEntries(names.map((name) => [name, "^1.0.0"]));
					const added = await plan(db, { dependencies: declared });
					expect({ db, names, code: added.code }).toEqual({ db, names, code: 0 });
					expect(planned(added)).toEqual({ name: sharing, range: "^2.1.0", status: "add" });

					const old = { dependencies: { ...declared, [sharing]: "^2.0.0" } };
					const refused = await plan(db, old);
					expect({ db, names, code: refused.code }).toEqual({ db, names, code: 2 });
					expect(await errorCode(db, old)).toBe("INCOMPATIBLE_SHARING_PEERS");
					expect(refused.stderr).toContain(
						`${names.join(", ")} in package.json ${names.length === 1 ? "requires" : "require"} ${sharing} ^2.1.0. Update ${sharing}@^2.0.0 to a version matching ^2.1.0`,
					);
					// The update that the message asks for is enough.
					const updated = await plan(db, {
						dependencies: { ...declared, [sharing]: "^2.1.0" },
					});
					expect({ db, names, code: updated.code }).toEqual({ db, names, code: 0 });

					const mixed = await plan(db, {
						dependencies: { ...declared, "@rolebook/server": "1.1.0" },
					});
					expect({ db, names, code: mixed.code }).toEqual({ db, names, code: 2 });
					expect(mixed.stderr).toContain("Update @rolebook/server@1.1.0 to support Sharing 2");
				}
		});

		test("raises the added Sharing range, whatever its own range and section", async () => {
			for (const db of databases)
				for (const range of ["1", "latest", "^1.0.0"])
					for (const section of [
						"dependencies",
						"devDependencies",
						"optionalDependencies",
						"peerDependencies",
					]) {
						const result = await plan(db, { [section]: { [ai]: range } });
						expect({ db, range, section, code: result.code }).toEqual({
							db,
							range,
							section,
							code: 0,
						});
						expect(planned(result)).toEqual({ name: sharing, range: "^2.1.0", status: "add" });
						expect(result.json().notes.join()).not.toContain("Sharing 1.x");
					}
		});

		test("raises the range for individual accounts too", async () => {
			const args = ["--accounts", "individual", "--auth", "clerk"];
			const manifest = { dependencies: { [ai]: "^1.0.0" } };
			const added = await plan("postgres", manifest, args);
			expect(added.stderr).toBe("");
			expect(planned(added)).toEqual({ name: sharing, range: "^2.1.0", status: "add" });
			expect(planned(await plan("postgres", {}, args))?.range).toBe("^2.0.1");
			const old = { dependencies: { [ai]: "^1.0.0", [sharing]: "^2.0.1" } };
			const refused = await plan("postgres", old, args);
			expect(refused.code).toBe(2);
			expect(refused.stderr).toContain(`Update ${sharing}@^2.0.1 to a version matching ^2.1.0`);
		});

		test("refuses a declared Sharing below its peer unless a newer copy is installed", async () => {
			const manifest = { dependencies: { [ai]: "^1.0.0", [sharing]: "^2.0.0" } };
			const installed = (version: string) => ({
				[`node_modules/${sharing}/package.json`]: { name: sharing, version },
			});
			for (const db of databases) {
				for (const [files, found] of [
					[{}, "^2.0.0"],
					[installed("2.0.1"), "2.0.1"],
				] as const) {
					const refused = await plan(db, manifest, undefined, files);
					expect({ db, found, code: refused.code }).toEqual({ db, found, code: 2 });
					expect(refused.stderr).toContain(
						`${ai} in package.json requires ${sharing} ^2.1.0. Update ${sharing}@${found} to a version matching ^2.1.0`,
					);
				}
				const accepted = await plan(db, manifest, undefined, installed("2.1.0"));
				expect({ db, code: accepted.code }).toEqual({ db, code: 0 });
				expect(planned(accepted)).toEqual({ name: sharing, range: "^2.0.0", status: "declared" });
			}
		});

		test("an installed copy counts only if the single declared range admits it", async () => {
			const copy = (name: string, version: string) => ({
				[`node_modules/${name}/package.json`]: { name, version },
			});
			for (const db of databases) {
				for (const range of [
					"2.0.1",
					"^1.1.0",
					"~2.0.1",
					`npm:${sharing}@2.0.1`,
					"^2.1.0 nope(",
					"^02.1.0",
					"^2.01.0",
					"02.0.1",
					"02.00.01",
					"2.0.01",
					"~2.00.1",
					"~02.0.1",
					"v02.0.1",
					"02.1.0",
					`npm:${sharing}@02.0.1`,
					`npm:${sharing}@~2.00.1`,
				]) {
					const manifest = { dependencies: { [ai]: "^1.0.0", [sharing]: range } };
					const refused = await plan(db, manifest, undefined, copy(sharing, "2.1.0"));
					expect({ db, range, code: refused.code }).toEqual({ db, range, code: 2 });
					expect(refused.stderr).toContain(
						`Update ${sharing}@${range} to a version matching ^2.1.0`,
					);
				}
				for (const range of [
					"^2.0.0",
					"workspace:*",
					"file:../sharing",
					"latest",
					"next",
					"beta",
					"rc-1",
					"v2-beta",
					"1.2.3.4",
					`npm:${sharing}@next`,
				]) {
					const manifest = { dependencies: { [ai]: "^1.0.0", [sharing]: range } };
					const accepted = await plan(db, manifest, undefined, copy(sharing, "2.1.0"));
					expect({ db, range, code: accepted.code }).toEqual({ db, range, code: 0 });
				}
				for (const [range, code] of [
					["1.1.0", 2],
					["^1.1.0", 0],
				] as const) {
					const manifest = { dependencies: { [ai]: "^1.0.0", "@rolebook/server": range } };
					const result = await plan(db, manifest, undefined, copy("@rolebook/server", "1.2.0"));
					expect({ db, range, code: result.code }).toEqual({ db, range, code });
					if (code === 2)
						expect(result.stderr).toContain("Update @rolebook/server@1.1.0 to support Sharing 2");
				}
			}
		});

		test("SQLite reports an outdated adapter or companion before the Sharing peer", async () => {
			for (const [name, range, target] of [
				["@rolebook/sharing-sqlite", "1.1.0", "^2.0.0"],
				["@rolebook/teams", "1.0.0", "^1.2.0"],
			] as const) {
				const manifest = { dependencies: { [ai]: "^1.0.0", [sharing]: "2.0.1", [name]: range } };
				const sqlite = await plan("sqlite", manifest);
				expect({ name, code: sqlite.code }).toEqual({ name, code: 2 });
				expect(await errorCode("sqlite", manifest)).toBe("INCOMPATIBLE_SHARING_SQLITE");
				expect(sqlite.stderr).toContain(`Update ${name} to ${target} in package.json`);
				expect(sqlite.stderr).not.toContain("2.0.1");
				const postgres = await plan("postgres", manifest);
				expect({ name, code: postgres.code }).toEqual({ name, code: 2 });
				expect(await errorCode("postgres", manifest)).toBe("INCOMPATIBLE_SHARING_PEERS");
				expect(postgres.stderr).toContain(`Update ${sharing}@2.0.1 to a version matching ^2.1.0`);
			}
		});

		test("refuses a mix with a package that may need Sharing 1.x", async () => {
			for (const db of databases)
				for (const extra of [{}, { [sharing]: "^2.1.0" }]) {
					const manifest = {
						dependencies: { [ai]: "^1.0.0", "@rolebook/server": "1.1.0", ...extra },
					};
					const result = await plan(db, manifest);
					expect({ db, code: result.code }).toEqual({ db, code: 2 });
					expect(result.stderr).toContain("Update @rolebook/server@1.1.0 to support Sharing 2");
				}
		});

		test("changes nothing in core mode", async () => {
			const result = await init(["--json", "--dry-run", "--mode", "core"], {
				cwd: project({
					"package.json": {
						dependencies: { [ai]: "^1.0.0", [sharing]: "^1.1.0", "@rolebook/server": "1.1.0" },
					},
				}),
			});
			expect(result.code).toBe(0);
			expect(planned(result)).toBeUndefined();
		});
	});

	test("Better Auth notes its requirements, and --adapter-tests adds the testkit", async () => {
		const dir = project({ "package.json": { dependencies: { "better-auth": "*", prisma: "*" } } });
		const plan = (
			await init(["--json", "--dry-run", "--db", "sqlite", "--adapter-tests"], { cwd: dir })
		).json();
		expect(plan.notes).toEqual([
			expect.stringContaining("ORM adapters such as Prisma and Drizzle are refused at startup"),
			"Found prisma: give Better Auth the database connection itself, not an ORM adapter, or Rolebook refuses to start.",
			"Better Auth on SQLite runs on Bun: Rolebook checks Better Auth's bun:sqlite Database and opens its own connections to the same file.",
			expect.stringContaining("same SQLite library instance"),
		]);
		expect(plan.devDependencies.at(-1)).toMatchObject({ name: "@rolebook/sharing-testkit" });
		expect(plan.nextSteps).toContain(
			"Scaffold a storage adapter contract test: npx --no rolebook sharing add <resource>",
		);
		expect(plan.nextSteps).toContain(
			'Mount Better Auth at /api/auth/*: with Hono, app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw)); with Express or Fastify, toNodeHandler(auth) from better-auth/node',
		);
	});

	test("the database is never guessed from Prisma, and a missing choice names its flag", async () => {
		const prisma = project({
			"package.json": { dependencies: { "@prisma/client": "*", "@clerk/nextjs": "*" } },
		});
		const result = await init(["--mode", "sharing"], { cwd: prisma });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain(
			"Found @prisma/client, which works with PostgreSQL and SQLite, so the database is not guessed: choose --db postgres or --db sqlite",
		);
		const chosen = (
			await init(
				["--mode", "sharing", "--db", "sqlite", "--json", "--dry-run", "--package-manager", "bun"],
				{
					cwd: prisma,
				},
			)
		).json();
		expect(chosen.choices.db).toEqual({ value: "sqlite", source: "flag" });
		expect(chosen.choices.auth.value).toBe("clerk");
		const both = project({ "package.json": { dependencies: { pg: "*", sqlite3: "*" } } });
		expect((await init(["--mode", "sharing"], { cwd: both })).stderr).toContain(
			"Found drivers for PostgreSQL and SQLite (pg, sqlite3)",
		);
		const none = project({ "package.json": {} });
		expect((await init(["--mode", "sharing"], { cwd: none })).stderr).toContain(
			"No database driver found",
		);
		expect((await init(["--mode", "sharing", "--db", "postgres"], { cwd: none })).stderr).toContain(
			"No sign-in provider found: choose --auth better-auth, clerk, workos or custom",
		);
		const two = project({
			"package.json": { dependencies: { "better-auth": "*", "@clerk/backend": "*" } },
		});
		expect((await init(["--db", "postgres"], { cwd: two })).stderr).toContain(
			"Found more than one sign-in provider (better-auth, @clerk/backend)",
		);
	});

	test("bad and contradictory flags are usage errors", async () => {
		const dir = project({ "package.json": {} });
		for (const [argv, message] of [
			[["--db", "mysql"], "--db must be postgres or sqlite"],
			[["--auth", "auth0"], "--auth must be better-auth, clerk, workos or custom"],
			[["--mode", "full"], "--mode must be core or sharing"],
			[["--package-manager", "deno"], "--package-manager must be bun, pnpm, npm or yarn"],
			[["--react", "--no-react"], "--react and --no-react cannot be used together"],
			[["--install", "--no-install"], "--install and --no-install cannot be used together"],
		] as const) {
			const result = await init(argv, { cwd: dir });
			expect({ argv, code: result.code }).toEqual({ argv, code: 2 });
			expect(result.stderr).toContain(message);
		}
	});

	test("an existing file is a reported conflict and is never changed", async () => {
		const dir = project({
			"package.json": { dependencies: { "@workos-inc/node": "*", pg: "*" } },
			"src/authz/context.ts": "// mine\n",
		});
		const result = await init(["--json", "--mode", "sharing", "--framework", "hono"], { cwd: dir });
		expect(result.code).toBe(0);
		const plan = result.json();
		expect(plan.conflicts).toEqual(["src/authz/context.ts"]);
		expect(plan.files).toContainEqual({ path: "src/authz/context.ts", status: "exists" });
		expect(plan.files).toContainEqual({ path: "src/authz/identity.ts", status: "created" });
		expect(readFileSync(join(dir, "src/authz/context.ts"), "utf8")).toBe("// mine\n");
	});

	test("--dry-run writes and installs nothing, and says what --install would run", async () => {
		const dir = project({ "package.json": { dependencies: { next: "*", "@clerk/nextjs": "*" } } });
		const result = await init(
			["--dry-run", "--install", "--json", "--db", "postgres", "--package-manager", "pnpm"],
			{ cwd: dir },
		);
		const plan = result.json();
		expect(plan.install.status).toBe("would-run");
		expect(plan.files.every((file: { status: string }) => file.status === "would-create")).toBe(
			true,
		);
		expect(plan.files.map((file: { path: string }) => file.path)).toContain(
			"app/api/sharing/[...rolebook]/route.ts",
		);
		expect(existsSync(join(dir, "lib"))).toBe(false);
		expect(existsSync(join(dir, "app"))).toBe(false);
		expect(result.ran).toEqual([]);
		const text = await init(["--dry-run", "--install", "--db", "postgres"], { cwd: dir });
		expect(text.stdout).toContain("Dry run: the install commands were not run.");
		expect(text.stdout).toContain("Sign-in: clerk (detected from @clerk/nextjs)");
		expect(text.stdout).toContain("Database: postgres\n");
	});

	test("--install runs exactly the planned commands in the project, then a re-run is a no-op", async () => {
		const root = project({
			"pnpm-lock.yaml": "",
			"apps/web/package.json": { dependencies: { express: "*" } },
		});
		const dir = join(root, "apps/web");
		const first = await init(["--install", "--json"], { cwd: dir });
		expect(first.code).toBe(0);
		expect(first.json().workspaceRoot).toBe(root);
		expect(first.json().install.status).toBe("ran");
		expect(first.ran).toEqual([
			{ command: "pnpm", args: ["add", "@rolebook/core@^1.0.0"], cwd: dir, stdoutToStderr: true },
			{
				command: "pnpm",
				args: ["add", "--save-dev", "@rolebook/cli@^1.1.0"],
				cwd: dir,
				stdoutToStderr: true,
			},
		]);
		// What the package manager would have done.
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({
				dependencies: { express: "*", "@rolebook/core": "^1.0.0" },
				devDependencies: { "@rolebook/cli": "^1.0.0" },
			}),
		);
		for (const name of ["@rolebook/core", "@rolebook/cli"]) {
			mkdirSync(join(root, "node_modules", name), { recursive: true });
			writeFileSync(join(root, "node_modules", name, "package.json"), JSON.stringify({ name }));
		}
		const again = await init(["--install", "--json"], { cwd: dir });
		const plan = again.json();
		expect(plan.install).toEqual({ status: "not-needed", commands: [] });
		expect(plan.files.map((file: { status: string }) => file.status)).toEqual(["exists", "exists"]);
		expect(plan.nextSteps[0]).toContain("Rename the resources");
		expect(again.ran).toEqual([]);
		const text = await init([], { cwd: dir });
		expect(text.stdout).not.toContain("Install commands");
		expect(text.stdout).toContain("@rolebook/core@^1.0.0  declared");
	});

	test("an interrupted install resumes: declared but missing packages are installed again", async () => {
		const dir = project({
			"package.json": {
				dependencies: { "@rolebook/core": "^1.0.0" },
				devDependencies: { "@rolebook/cli": "^1.0.0" },
			},
			"bun.lock": "",
		});
		const result = await init(["--install"], { cwd: dir });
		expect(result.ran.map((exec) => [exec.command, ...exec.args])).toEqual([["bun", "install"]]);
		expect(result.ran[0]?.stdoutToStderr).toBe(false);
		expect(result.stdout).toContain("@rolebook/core@^1.0.0  declared, not installed");
		expect(result.stdout).toContain("Installed the packages.");
	});

	test("a failed install is reported, exits 2, and keeps the files for a retry", async () => {
		const dir = project({ "package.json": {} });
		const result = await init(["--install", "--json"], { cwd: dir, status: 7 });
		expect(result.code).toBe(2);
		const plan = result.json();
		expect(plan.install.status).toBe("failed");
		expect(plan.install.error).toBe("npm install @rolebook/core@^1.0.0 exited with 7");
		expect(result.ran).toHaveLength(1);
		expect(existsSync(join(dir, "lib/authz/policy.ts"))).toBe(true);
		const text = await init(["--install"], { cwd: dir, status: 1 });
		expect(text.stdout).toContain(
			"Install failed: npm install @rolebook/core@^1.0.0 exited with 1.",
		);
		const unavailable = await init(["--install"], { cwd: dir, exec: false });
		expect(unavailable.code).toBe(2);
		expect(unavailable.stderr).toContain("cannot run a package manager");
	});

	test("a partial scaffold is completed on the next run", async () => {
		const dir = project({ "package.json": { dependencies: { "better-auth": "*", pg: "*" } } });
		expect((await init(["--mode", "sharing"], { cwd: dir })).code).toBe(0);
		rmSync(join(dir, "lib/authz/auth.ts"));
		const again = (await init(["--mode", "sharing", "--json"], { cwd: dir })).json();
		const created = again.files.filter((file: { status: string }) => file.status === "created");
		expect(created).toEqual([{ path: "lib/authz/auth.ts", status: "created" }]);
	});

	test("two lockfiles: the plan notes the choice, and --install needs --package-manager", async () => {
		const dir = project({ "package.json": {}, "yarn.lock": "", "package-lock.json": "" });
		const plan = (await init(["--json", "--dry-run"], { cwd: dir })).json();
		expect(plan.choices.packageManager).toEqual({ value: "yarn", source: "default" });
		expect(plan.notes[0]).toBe(
			"Found yarn.lock and package-lock.json; the commands use yarn. Pass --package-manager to choose.",
		);
		const refused = await init(["--install"], { cwd: dir });
		expect(refused.code).toBe(2);
		expect(refused.stderr).toContain("choose --package-manager yarn or npm");
		const asked = await init(["--dry-run"], { cwd: dir, answers: ["", "npm"] });
		expect(asked.questions[1]).toBe(
			"Found yarn.lock and package-lock.json. Which package manager? (yarn, npm): ",
		);
		expect(asked.stdout).toContain("Package manager: npm (chosen)");
	});
});

describe("package names that are Object.prototype members", () => {
	// JSON text, not an object literal: `{ "__proto__": ... }` in a literal would set a prototype.
	const NAMES = ["constructor", "__proto__", "toString", "hasOwnProperty"] as const;
	const manifestText = (sections: readonly string[], name: string, extra = "") =>
		`{${sections.map((section) => `"${section}": {"${name}": "1.0.0"${extra}}`).join(", ")}}`;
	const SECTIONS = [
		["dependencies"],
		["devDependencies"],
		["peerDependencies"],
		["optionalDependencies"],
		["dependencies", "optionalDependencies"],
		["devDependencies", "peerDependencies"],
	] as const;

	test("are ordinary entries: every range read, never an inherited member or the record's prototype", () => {
		for (const name of NAMES)
			for (const sections of SECTIONS) {
				const manifest = JSON.parse(manifestText(sections, name)) as Manifest;
				const ranges = everyDeclaredRange(manifest);
				expect({ name, sections, keys: Object.keys(ranges), ranges: ranges[name] }).toEqual({
					name,
					sections,
					keys: [name],
					ranges: sections.map(() => "1.0.0"),
				});
				const declared = everyDeclaredDependency(manifest);
				expect({ name, keys: Object.keys(declared), range: declared[name] }).toEqual({
					name,
					keys: [name],
					range: "1.0.0",
				});
				const direct = declaredDependencies(manifest);
				const directly = sections.some(
					(section) => section === "dependencies" || section === "devDependencies",
				);
				expect({ name, keys: Object.keys(direct) }).toEqual({ name, keys: directly ? [name] : [] });
			}
		// A name not declared is not found through the prototype either.
		const empty = everyDeclaredRange({ dependencies: { "@rolebook/core": "^1.0.0" } });
		for (const name of NAMES)
			expect(Object.hasOwn(empty, name) || empty[name] !== undefined).toBe(false);
	});

	test("rolebook init plans for a project that declares them, in one section or two", async () => {
		for (const name of NAMES)
			for (const sections of SECTIONS) {
				const result = await init(
					["--json", "--dry-run", "--mode", "sharing", "--db", "sqlite", "--auth", "custom"],
					{
						cwd: project({
							"package.json": manifestText(sections, name, ', "@rolebook/server": "1.1.0"'),
						}),
					},
				);
				expect({ name, sections, code: result.code, stderr: result.stderr }).toEqual({
					name,
					sections,
					code: 0,
					stderr: "",
				});
				// The project's own declarations are still read: Server 1.1.0 holds Sharing back.
				const sharing = (result.json().dependencies as PlannedPackage[]).find(
					(pkg) => pkg.name === "@rolebook/sharing",
				);
				expect(sharing?.range).toBe("^1.1.0");
			}
	});
});

describe("init at a terminal", () => {
	test("asks the mode, then what it cannot detect, then confirms the files and the install", async () => {
		const dir = project({ "package.json": { dependencies: { "@prisma/client": "*", next: "*" } } });
		const result = await init(["--package-manager", "bun"], {
			cwd: dir,
			answers: ["sharing", "mysql", "SQLite", "workos", "", "y"],
		});
		expect(result.code).toBe(0);
		expect(result.questions).toEqual([
			"Set up Core only, or Core with resource sharing? (core, sharing) [core]: ",
			"Found @prisma/client, which works with PostgreSQL and SQLite, so the database is not guessed. Which database? (postgres, sqlite): ",
			"Found @prisma/client, which works with PostgreSQL and SQLite, so the database is not guessed. Which database? (postgres, sqlite): ",
			"No sign-in provider found. Which sign-in? (better-auth, clerk, workos, custom): ",
			"Write these files? [Y/n] ",
			"Run the install commands now? [y/N] ",
		]);
		expect(result.stdout).toContain("Mode: sharing (chosen)");
		expect(result.stdout).toContain("Database: sqlite (chosen)");
		expect(result.stdout).toContain("Sign-in: workos (chosen)");
		expect(result.stdout).toContain("lib/authz/identity.ts  would create");
		expect(result.stdout).toContain("lib/authz/identity.ts  created");
		expect(result.ran.map((exec) => exec.args[0])).toEqual(["add", "add"]);
		expect(readFileSync(join(dir, "lib/authz/identity.ts"), "utf8")).toContain(
			"createWorkOSSqliteIdentityProjectionKit",
		);
	});

	test("declining writes nothing; declining the install only shows it", async () => {
		const dir = project({ "package.json": {} });
		const declined = await init([], { cwd: dir, answers: ["core", "n"] });
		expect(declined.code).toBe(1);
		expect(declined.stdout).toContain("Nothing was written.");
		expect(existsSync(join(dir, "lib"))).toBe(false);
		const shown = await init([], { cwd: dir, answers: ["", "yes", "no"] });
		expect(shown.code).toBe(0);
		expect(shown.ran).toEqual([]);
		expect(shown.stdout).toContain("(or run init again with --install)");
		// Everything exists now: no file question, only the install question, and the end of input is no.
		const ended = await init(["--mode", "core"], { cwd: dir, answers: [] });
		expect(ended.questions).toEqual(["Run the install commands now? [y/N] "]);
		expect(ended.ran).toEqual([]);
	});

	test("the end of input, or three bad answers, stop with a usage error", async () => {
		const dir = project({ "package.json": {} });
		const ended = await init([], { cwd: dir, answers: [] });
		expect(ended.code).toBe(2);
		expect(ended.stderr).toContain("No answer for: Set up Core only");
		const bad = await init(["--mode", "sharing", "--db", "postgres"], {
			cwd: dir,
			answers: ["okta", "auth0", "?"],
		});
		expect(bad.code).toBe(2);
		expect(bad.questions).toHaveLength(3);
	});

	test("--yes and --json ask nothing: an undetectable choice is an error", async () => {
		const dir = project({ "package.json": { dependencies: { "drizzle-orm": "*" } } });
		for (const flag of ["--yes", "--json"]) {
			const result = await init(["--mode", "sharing", flag], { cwd: dir, answers: ["postgres"] });
			expect({ flag, code: result.code }).toEqual({ flag, code: 2 });
			expect(result.questions).toEqual([]);
			expect(result.stderr).toContain("Found drizzle-orm, which works with PostgreSQL and SQLite");
		}
		const yes = await init(["--yes", "--install"], { cwd: dir, answers: [] });
		expect(yes.questions).toEqual([]);
		expect(yes.ran).toHaveLength(2);
	});
});
