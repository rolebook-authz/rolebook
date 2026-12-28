import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { PACKAGE_RANGES, recipePackages, SQLITE_PACKAGE_RANGES } from "../src/recipes.js";
import { run } from "./harness.js";
import { generateRouteTree, linkBuiltPackages, startApp, typecheck } from "./scaffold-check.js";
import { project } from "./temp.js";

const REPO = resolve(import.meta.dir, "../../..");
const scratch: string[] = [];
afterAll(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** The @rolebook/* packages in this repository and the subpaths each one exports. */
const EXPORTS = new Map<string, readonly string[]>([
	[
		"@rolebook/core",
		Object.keys(JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).exports),
	],
	...readdirSync(join(REPO, "packages")).flatMap((entry): [string, string[]][] => {
		try {
			const manifest = JSON.parse(
				readFileSync(join(REPO, "packages", entry, "package.json"), "utf8"),
			);
			return [[manifest.name, Object.keys(manifest.exports ?? { ".": "" })]];
		} catch {
			return [];
		}
	}),
]);

/** Packages an application brings with its framework, which init never adds. */
const FRAMEWORK_PACKAGES = new Set([
	"react",
	"next",
	"hono",
	"@tanstack/react-router",
	"@tanstack/react-start",
]);

function filesUnder(dir: string, base = dir): Map<string, string> {
	const files = new Map<string, string>();
	for (const entry of readdirSync(dir)) {
		if (entry === "node_modules") continue;
		const path = join(dir, entry);
		if (statSync(path).isDirectory())
			for (const [key, value] of filesUnder(path, base)) files.set(key, value);
		else if (/\.tsx?$/.test(entry))
			files.set(path.slice(base.length + 1), readFileSync(path, "utf8"));
	}
	return files;
}

function specifiers(contents: string): string[] {
	return [...contents.matchAll(/(?:from|import)\s+"([^"]+)"/g)].map((match) => match[1] as string);
}

function packageOf(specifier: string): { name: string; subpath: string } {
	const parts = specifier.split("/");
	const length = specifier.startsWith("@") ? 2 : 1;
	const rest = parts.slice(length).join("/");
	return { name: parts.slice(0, length).join("/"), subpath: rest === "" ? "." : `./${rest}` };
}

/** Every generated import names a real export of the packages the plan adds, and never `rolebook`. */
function checkImports(files: Map<string, string>, dependencies: readonly string[]) {
	for (const [path, contents] of files) {
		expect({ path, unscoped: /["']rolebook(?:\/[^"']*)?["']/.test(contents) }).toEqual({
			path,
			unscoped: false,
		});
		for (const specifier of specifiers(contents)) {
			if (specifier.startsWith(".") || /^(node|bun):/.test(specifier)) continue;
			const { name, subpath } = packageOf(specifier);
			// Generated projects support Core 1.0, which predates the query analysis entry.
			expect(specifier).not.toBe("@rolebook/core/query-analysis");
			if (name.startsWith("@rolebook/"))
				expect({ specifier, exported: EXPORTS.get(name)?.includes(subpath) }).toEqual({
					specifier,
					exported: true,
				});
			if (FRAMEWORK_PACKAGES.has(name)) continue;
			expect({ path, name, added: dependencies.includes(name) }).toEqual({
				path,
				name,
				added: true,
			});
		}
	}
}

/** Browser entries only: what a client component may import. */
const BROWSER = new Set([
	"react",
	"@rolebook/client",
	"@rolebook/react",
	"@rolebook/better-auth/react",
	"@rolebook/better-auth/client",
	"better-auth/client",
	"better-auth/client/plugins",
]);

/** Browser code imports browser packages and types only: no driver, SDK, secret or server file. */
function checkClientBoundary(path: string, contents: string, framework: string) {
	// TanStack Start has no such directive, and Vite would warn about it.
	if (path.endsWith(".tsx"))
		expect(contents.startsWith('"use client";\n')).toBe(framework !== "tanstack-start");
	if (framework === "tanstack-start") expect(contents).not.toContain("use client");
	expect(contents).not.toContain("process.env");
	for (const specifier of specifiers(contents)) {
		const allowed = BROWSER.has(specifier) || /^\.\/auth-client(\.js)?$/.test(specifier);
		expect({ path, specifier, allowed }).toEqual({ path, specifier, allowed: true });
	}
}

interface Recipe {
	readonly auth: "better-auth" | "clerk" | "workos" | "custom";
	readonly db: "postgres" | "sqlite";
	readonly framework: "next" | "tanstack-start" | "hono" | "express" | "fastify" | "node";
	readonly react: boolean;
	readonly manager: "bun" | "npm";
}

const RECIPES: Recipe[] = [];
for (const auth of ["better-auth", "clerk", "workos", "custom"] as const)
	for (const db of ["postgres", "sqlite"] as const)
		for (const framework of [
			"next",
			"tanstack-start",
			"hono",
			"express",
			"fastify",
			"node",
		] as const)
			RECIPES.push({
				auth,
				db,
				framework,
				react: framework === "next" || framework === "tanstack-start" || framework === "hono",
				// Provider listing on SQLite needs the Bun worker. Custom also supports local libSQL.
				manager: db === "sqlite" && auth === "custom" ? "npm" : "bun",
			});

// SQLite under Bun uses bun:sqlite for every sign-in provider.
RECIPES.push({ auth: "custom", db: "sqlite", framework: "node", react: false, manager: "bun" });

async function scaffold(recipe: Recipe) {
	// Run init before linking the workspace. Its source manifest still has the previous
	// adapter version until release preparation, even when dist contains the new executor.
	const dir = project({
		"package.json": { type: "module", packageManager: `${recipe.manager}@1.0.0` },
	});
	scratch.push(dir);
	const argv = [
		"init",
		"--json",
		"--mode",
		"sharing",
		"--auth",
		recipe.auth,
		"--db",
		recipe.db,
		"--framework",
		recipe.framework,
		recipe.react ? "--react" : "--no-react",
	];
	const result = await run(argv, { cwd: dir });
	expect({ recipe, code: result.code, stderr: result.stderr }).toEqual({
		recipe,
		code: 0,
		stderr: "",
	});
	return { dir, plan: JSON.parse(result.stdout), files: filesUnder(dir) };
}

describe("init recipes", () => {
	test("each recipe adds exactly the packages its files import, and only scoped Rolebook ones", async () => {
		for (const recipe of RECIPES) {
			const { plan, files } = await scaffold(recipe);
			const names = (key: string) => plan[key].map((pkg: { name: string }) => pkg.name);
			const dependencies: string[] = names("dependencies");
			const devDependencies: string[] = names("devDependencies");
			expect(dependencies[0]).toBe("@rolebook/core");
			expect(devDependencies[0]).toBe("@rolebook/cli");
			expect([...dependencies, ...devDependencies].every((name) => name in PACKAGE_RANGES)).toBe(
				true,
			);
			expect(dependencies).toContain(
				recipe.db === "sqlite" ? "@rolebook/sharing-sqlite" : "@rolebook/sharing-postgres",
			);
			expect(dependencies.includes("@rolebook/react")).toBe(recipe.react);
			expect(dependencies.includes("@rolebook/server")).toBe(recipe.auth !== "better-auth");
			checkImports(files, [...dependencies, ...devDependencies]);
			for (const [path, contents] of files)
				if (path.endsWith(".tsx") || path.endsWith("auth-client.ts"))
					checkClientBoundary(path, contents, recipe.framework);
			expect([...files.keys()].some((path) => path.endsWith("rolebook-provider.tsx"))).toBe(
				recipe.react,
			);
		}
	}, 120_000);

	test("the provider recipes wire the verified session, explicit roles and the Sharing handler", async () => {
		const clerk = await scaffold({
			auth: "clerk",
			db: "postgres",
			framework: "next",
			react: true,
			manager: "bun",
		});
		const route = clerk.files.get("app/api/sharing/[...rolebook]/route.ts") as string;
		expect(route).toContain('import { createSharingRouteHandlers } from "@rolebook/server/next";');
		expect(route).toContain("export const { POST, OPTIONS } = createSharingRouteHandlers({");
		expect(route).toContain('from "../../../../lib/authz/sharing"');
		const context = clerk.files.get("lib/authz/context.ts") as string;
		expect(context).toContain("clerk.authenticateRequest(request, { authorizedParties })");
		expect(context).toContain("if (!userId || !orgId) return undefined;");
		expect(context).toContain('request.headers.get("x-rolebook-tenant")');
		expect(context).toContain('requiredEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY")');
		const identity = clerk.files.get("lib/authz/identity.ts") as string;
		expect(identity).toContain("createClerkPostgresIdentityProjectionKit");
		expect(identity).toContain(
			'{ "org:admin": "workspace_member", "org:member": "workspace_member" }',
		);
		expect(clerk.files.get("app/api/webhooks/clerk/route.ts")).toContain(
			"export const POST = handleIdentityWebhook;",
		);
		expect(clerk.files.get("lib/authz/sharing-options.ts")).toContain(
			'requireCapabilities: ["listing"]',
		);
		expect(clerk.plan.nextSteps).toContain(
			"Set these server secrets: DATABASE_URL, CLERK_WEBHOOK_SECRET, ROLEBOOK_INVITATION_KEY, ROLEBOOK_LISTING_CURSOR_KEY, CLERK_SECRET_KEY, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, CLERK_AUTHORIZED_PARTIES",
		);
		expect(clerk.plan.nextSteps).toContain(
			"Create your resource tables, then apply the Rolebook migrations as their own deploy step: bun lib/authz/migrate.ts (add --print to review the SQL first)",
		);

		const workos = await scaffold({
			auth: "workos",
			db: "sqlite",
			framework: "hono",
			react: false,
			manager: "bun",
		});
		expect(workos.files.get("lib/authz/context.ts")).toContain(
			"workos.userManagement.loadSealedSession({ sessionData, cookiePassword })",
		);
		expect(workos.files.get("lib/authz/sharing-route.ts")).toContain("createSharingHonoHandler");
		expect(workos.files.get("lib/authz/sqlite-worker.ts")).toContain(
			"createBunSqliteQueryExecutor({ filename })",
		);
		expect(workos.plan.nextSteps).toContain(
			'Mount sharingRoute from lib/authz/sharing-route.ts: app.all("/api/sharing/*", sharingRoute)',
		);
		expect(
			workos.plan.nextSteps.some((step: string) => step.includes("bun lib/authz/migrate.ts")),
		).toBe(true);

		const custom = await scaffold({
			auth: "custom",
			db: "postgres",
			framework: "express",
			react: false,
			manager: "bun",
		});
		expect(custom.files.get("lib/authz/context.ts")).toContain("return undefined;");
		expect(custom.files.get("lib/authz/sharing-options.ts")).toContain("eligible: false");
		expect(custom.files.get("lib/authz/sharing-route.ts")).toContain("PUBLIC_ORIGIN");
		expect(custom.plan.notes[0]).toContain("start closed");

		const betterAuth = await scaffold({
			auth: "better-auth",
			db: "sqlite",
			framework: "next",
			react: true,
			manager: "bun",
		});
		expect(betterAuth.files.get("lib/authz/auth.ts")).toContain(
			"plugins: [organization(), rolebook(kit)]",
		);
		expect(betterAuth.files.get("lib/authz/sharing.ts")).toContain(
			'storage: { dialect: "sqlite", database }',
		);
		expect(betterAuth.files.get("app/api/auth/[...all]/route.ts")).toContain(
			"toNextJsHandler(auth)",
		);
		expect(betterAuth.files.has("lib/authz/context.ts")).toBe(false);
	}, 60_000);

	test('a migration step that runs under tsx says when package.json lacks "type": "module"', async () => {
		const plan = async (type: string | undefined, flags: readonly string[]) => {
			const dir = project({
				"package.json": { name: "my-app", private: true, ...(type === undefined ? {} : { type }) },
			});
			scratch.push(dir);
			const argv = ["init", "--dry-run", "--mode", "sharing", "--framework", "next", ...flags];
			const text = await run(argv, { cwd: dir });
			const json = await run([...argv, "--json"], { cwd: dir });
			expect({ code: text.code, stderr: text.stderr }).toEqual({ code: 0, stderr: "" });
			const { notes, nextSteps } = JSON.parse(json.stdout) as Record<string, string[]>;
			const step = nextSteps?.find((line) => line.includes("migrate.ts")) ?? "";
			return { text: text.stdout, step, note: notes?.find((line) => line.includes('"type"')) };
		};
		const postgres = (manager: string) => [
			"--db",
			"postgres",
			"--auth",
			"custom",
			"--package-manager",
			manager,
		];
		for (const manager of ["npm", "pnpm", "yarn"])
			for (const type of [undefined, "commonjs"]) {
				const { text, step, note } = await plan(type, postgres(manager));
				expect(note).toStartWith('Add "type": "module" to package.json before you run');
				expect(step).toContain("npx tsx lib/authz/migrate.ts");
				expect(step).toContain('it fails until package.json has "type": "module"');
				expect(text).toContain(note as string);
				expect(text).toContain(step);
			}
		// Nothing to add: the project is a module already, or Bun runs the file.
		const bunOnly = ["--db", "sqlite", "--auth", "better-auth", "--package-manager", "npm"];
		for (const [type, flags, command] of [
			["module", postgres("npm"), "npx tsx lib/authz/migrate.ts"],
			[undefined, postgres("bun"), "bun lib/authz/migrate.ts"],
			[undefined, bunOnly, "bun lib/authz/migrate.ts"],
		] as const) {
			const { text, step, note } = await plan(type, flags);
			expect(note).toBeUndefined();
			expect(step).toContain(`${command} (add --print to review the SQL first)`);
			expect(text).not.toContain('"type": "module"');
		}
	});

	test("--adapter-tests adds the testkit as a dev dependency and points at sharing add", () => {
		const packages = recipePackages({
			mode: "sharing",
			framework: "node",
			packageManager: "npm",
			db: "postgres",
			auth: "custom",
			adapterTests: true,
		});
		expect(packages.devDependencies).toEqual([
			"@rolebook/cli",
			"@types/pg",
			"@rolebook/sharing-testkit",
		]);
	});

	test("every recipe's files type-check against the built packages", async () => {
		for (const recipe of RECIPES) {
			const { dir } = await scaffold(recipe);
			if (recipe.framework === "tanstack-start") {
				startApp(dir);
				await generateRouteTree(dir);
			}
			linkBuiltPackages(dir);
			expect({ recipe, output: typecheck(dir, { bun: recipe.manager === "bun" }) }).toEqual({
				recipe,
				output: "",
			});
		}
	}, 180_000);
});

/**
 * The release planner lives outside the package. It runs in its own Bun process, so this package's
 * coverage measures only the package. Run the semver checks there too, using the planner's
 * range semantics and the repository's semver dependency.
 */
const PLANNER = join(REPO, ".github/scripts/release-plan.ts");
function inPlanner<T>(body: string, input: unknown = null): T {
	const run = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`const planner = await import(${JSON.stringify(PLANNER)}); const input = JSON.parse(process.argv.at(-1)); ${body}`,
			JSON.stringify(input),
		],
		{ cwd: REPO, stdout: "pipe", stderr: "pipe", env: process.env },
	);
	if (run.exitCode !== 0) throw new Error(`the release planner failed: ${run.stderr.toString()}`);
	return JSON.parse(run.stdout.toString()) as T;
}
interface PlannedRelease {
	readonly name: string;
	readonly newVersion: string;
	readonly peerUpdates: Readonly<Record<string, string>>;
}

describe("init recipe ranges", () => {
	test("every recipe's Rolebook packages accept each other at the planned release", async () => {
		const releases = inPlanner<readonly PlannedRelease[]>(
			`const { rmSync } = await import("node:fs"); const { document, staging } = await planner.loadReleasePlan(${JSON.stringify(REPO)}); rmSync(staging, { recursive: true, force: true }); console.log(JSON.stringify(document.releases.map(({ name, newVersion, peerUpdates }) => ({ name, newVersion, peerUpdates }))));`,
		);
		const planned = new Map(releases.map((release) => [release.name, release]));
		// An unrelated compatible release need not change init. A recipe can resolve to its
		// minimum or a compatible published version as well as the planned version.
		const candidatesFor = (ranges: Readonly<Record<string, string>>) =>
			inPlanner<Record<string, string[]>>(
				`const { minVersion } = await import("semver");
			const { packages } = await Bun.file(".github/ci/release-inventory.json").json();
			const published = new Map(packages.map(p => [p.name, p.latestPublished]));
			console.log(JSON.stringify(Object.fromEntries(Object.entries(input).map(([name, range]) => {
				const versions = [minVersion(range).version];
				const latest = published.get(name);
				if (latest && planner.rangeCovers(range, latest)) versions.push(latest);
				return [name, versions];
			}))));`,
				ranges,
			);
		const candidates = {
			sqlite: candidatesFor(SQLITE_PACKAGE_RANGES),
			postgres: candidatesFor(PACKAGE_RANGES),
		};
		/** Each package's version and published peers once the planned release is out. */
		const released = new Map<string, { version: string; peers: Record<string, string> }>();
		for (const entry of readdirSync(join(REPO, "packages"))) {
			let manifest: {
				name: string;
				version: string;
				peerDependencies?: Record<string, string>;
				publishConfig?: { peerDependencies?: Record<string, string> };
			};
			try {
				manifest = JSON.parse(readFileSync(join(REPO, "packages", entry, "package.json"), "utf8"));
			} catch {
				continue;
			}
			const release = planned.get(manifest.name);
			released.set(manifest.name, {
				version: release?.newVersion ?? manifest.version,
				peers: {
					...manifest.peerDependencies,
					...manifest.publishConfig?.peerDependencies,
					...release?.peerUpdates,
				},
			});
		}
		const core = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
		released.set("@rolebook/core", {
			version: planned.get("@rolebook/core")?.newVersion ?? core.version,
			peers: {},
		});
		const problems: string[] = [];
		const checks: { pair: readonly [string, string]; problem: string }[] = [];
		for (const auth of ["better-auth", "clerk", "workos", "custom"] as const)
			for (const db of ["postgres", "sqlite"] as const)
				for (const react of [false, true])
					for (const adapterTests of [false, true]) {
						const { dependencies, devDependencies } = recipePackages({
							mode: "sharing",
							framework: "hono",
							packageManager: "npm",
							auth,
							db,
							react,
							adapterTests,
						});
						const names = [...dependencies, ...devDependencies].filter((name) =>
							name.startsWith("@rolebook/"),
						);
						for (const name of names) {
							const range = (db === "sqlite" ? SQLITE_PACKAGE_RANGES : PACKAGE_RANGES)[
								name
							] as string;
							const target = released.get(name);
							if (target === undefined) {
								problems.push(`${name} is not in this repository`);
								continue;
							}
							checks.push({
								pair: [range, target.version],
								problem: `${name} ${range} does not cover the planned ${target.version}`,
							});
							for (const [peer, peerRange] of Object.entries(target.peers)) {
								if (!names.includes(peer)) continue;
								const installed = released.get(peer)?.version as string;
								for (const version of new Set([installed, ...(candidates[db][peer] ?? [])]))
									checks.push({
										pair: [peerRange, version],
										problem: `${name}@${target.version} needs ${peer} ${peerRange}, but the recipe allows ${version}`,
									});
							}
						}
					}
		const answers = inPlanner<readonly boolean[]>(
			"console.log(JSON.stringify(input.map(([range, version]) => planner.rangeCovers(range, version))));",
			checks.map((check) => check.pair),
		);
		expect(answers.length).toBe(checks.length);
		checks.forEach((check, index) => {
			if (!answers[index]) problems.push(check.problem);
		});
		expect([...new Set(problems)]).toEqual([]);
	});
});
