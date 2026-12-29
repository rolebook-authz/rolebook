import { spawnSync } from "node:child_process";
/**
 * Installs packed tarballs and runs them on a pinned Node, plus the Bun SQLite driver.
 * Fixtures are plain JavaScript. Nothing here loads TypeScript or the old root resolver.
 */
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertBrowserSafe, bundleForBrowser } from "./browser-bundle";
import { queryCoreVersion, stageCorePeer } from "./query-consumer";

type Matrix = {
	bun: string;
	floor: Channel;
	current: Channel;
	packages: string[];
	/**
	 * Registry packages a selected package needs beside its packed Rolebook closure, at exact
	 * versions: peers such as `react` that no Rolebook tarball provides.
	 */
	externalDependencies?: Record<string, Record<string, string>>;
	/** Versions that replace some of those pins in a second run, such as an earlier major. */
	externalVariants?: Record<string, Record<string, string>>;
};

type Channel = {
	version: string;
	archives: Record<string, { file: string; sha256: string }>;
};

type Report = {
	skipped?: boolean;
	reason?: string;
	node?: string;
	channel?: string;
	scenarios: Array<{ name: string; status: string; detail?: string }>;
	artifacts: Array<{ name: string; sha256: string; installed: string }>;
};

const root = join(import.meta.dir, "../..");
const fixtures = join(root, ".github/fixtures/package-consumers/runtime");
const directories: Record<string, string> = {
	"@rolebook/core": ".",
	"@rolebook/sharing": "packages/sharing",
	"@rolebook/http": "packages/http",
	"@rolebook/server": "packages/server",
	"@rolebook/client": "packages/client",
	"@rolebook/console-protocol": "packages/console-protocol",
	"@rolebook/console-connector": "packages/console-connector",
	"@rolebook/cli": "packages/cli",
	"@rolebook/sharing-sqlite": "packages/sharing-sqlite",
	"@rolebook/sharing-postgres": "packages/sharing-postgres",
	"@rolebook/sharing-better-auth": "packages/sharing-better-auth",
	"@rolebook/sharing-clerk": "packages/sharing-clerk",
	"@rolebook/sharing-workos": "packages/sharing-workos",
	"@rolebook/teams": "packages/teams",
	"@rolebook/sharing-testkit": "packages/sharing-testkit",
	"@rolebook/query-testkit": "packages/query-testkit",
	"@rolebook/query-postgres": "packages/query-postgres",
	"@rolebook/migrate": "packages/migrate",
	"@rolebook/guardrails": "packages/guardrails",
	"@rolebook/ai": "packages/ai",
	"@rolebook/vercel-ai-sdk": "packages/vercel-ai-sdk",
	"@rolebook/tanstack-ai": "packages/tanstack-ai",
	"@rolebook/mcp": "packages/mcp",
	"@rolebook/scalars-p1": "packages/scalars-p1",
	"@rolebook/decision-service": "packages/decision-service",
	"@rolebook/offline": "packages/offline",
	"@rolebook/react": "packages/react",
	"@rolebook/better-auth": "packages/better-auth",
};

const httpScenario = new Set(["@rolebook/http", "@rolebook/client", "@rolebook/server"]);
const httpFamilyUsers = new Set(["@rolebook/react", "@rolebook/cli"]);

const requiredPeers: Record<string, readonly string[]> = {
	"@rolebook/sharing": ["@rolebook/core"],
	"@rolebook/http": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/server": ["@rolebook/core", "@rolebook/sharing", "@rolebook/http"],
	"@rolebook/client": ["@rolebook/core", "@rolebook/sharing", "@rolebook/http"],
	"@rolebook/console-protocol": ["@rolebook/http"],
	"@rolebook/console-connector": [
		"@rolebook/core",
		"@rolebook/sharing",
		"@rolebook/console-protocol",
	],
	"@rolebook/sharing-sqlite": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/sharing-postgres": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/sharing-better-auth": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/sharing-clerk": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/sharing-workos": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/teams": ["@rolebook/core", "@rolebook/sharing", "@rolebook/sharing-postgres"],
	"@rolebook/sharing-testkit": ["@rolebook/core", "@rolebook/sharing"],
	"@rolebook/migrate": ["@rolebook/core"],
	"@rolebook/guardrails": ["@rolebook/core"],
	"@rolebook/ai": ["@rolebook/core", "@rolebook/guardrails", "@rolebook/sharing"],
	"@rolebook/vercel-ai-sdk": ["@rolebook/ai"],
	"@rolebook/tanstack-ai": ["@rolebook/ai"],
	"@rolebook/mcp": ["@rolebook/ai"],
	"@rolebook/query-testkit": ["@rolebook/core"],
	"@rolebook/query-postgres": ["@rolebook/core"],
	"@rolebook/decision-service": ["@rolebook/core", "@rolebook/scalars-p1"],
	"@rolebook/offline": ["@rolebook/core", "@rolebook/scalars-p1"],
	// `@rolebook/client` and `@rolebook/sharing` are its peers; its fixtures serve the client from an
	// in-process `@rolebook/server`, so the whole HTTP family is installed with it.
	"@rolebook/react": ["@rolebook/client", "@rolebook/sharing"],
	// `@rolebook/core` and `@rolebook/sharing` are its peers; its fixture runs the bin against an
	// in-process `@rolebook/server`, so the whole HTTP family is installed with it.
	"@rolebook/cli": ["@rolebook/core", "@rolebook/sharing", "@rolebook/http", "@rolebook/client"],
	// The plugin bundles `@rolebook/server/core`, `@rolebook/http` and the Better Auth identity
	// adapter; the application supplies Sharing (a mandatory peer), the PostgreSQL adapter its
	// fixture constructs, and the browser entries' `@rolebook/client` and `@rolebook/react`.
	"@rolebook/better-auth": [
		"@rolebook/core",
		"@rolebook/sharing",
		"@rolebook/http",
		"@rolebook/server",
		"@rolebook/sharing-better-auth",
		"@rolebook/sharing-postgres",
		"@rolebook/client",
		"@rolebook/react",
	],
};

export function closure(selected: readonly string[]): Set<string> {
	const needed = new Set(selected);
	if (selected.some((name) => httpScenario.has(name) || httpFamilyUsers.has(name))) {
		for (const name of httpScenario) needed.add(name);
	}
	const queue = Array.from(needed);
	while (queue.length > 0) {
		const name = queue.pop();
		if (!name) continue;
		for (const peer of requiredPeers[name] ?? []) {
			if (needed.has(peer)) continue;
			needed.add(peer);
			queue.push(peer);
		}
	}
	return needed;
}

const peers: Record<string, string[]> = {
	"@rolebook/teams": [],
	"@rolebook/sharing-testkit": [],
	"@rolebook/sharing-better-auth": ["better-auth"],
	"@rolebook/sharing-clerk": ["@clerk/backend"],
	"@rolebook/sharing-workos": ["@workos-inc/node"],
	"@rolebook/sharing-postgres": ["pg"],
};

const buildDependencies: Record<string, readonly string[]> = {
	"@rolebook/sharing-sqlite": ["@rolebook/guardrails"],
	"@rolebook/sharing-postgres": ["@rolebook/guardrails"],
	"@rolebook/sharing-workos": ["@rolebook/sharing-sqlite", "@rolebook/sharing-postgres"],
	"@rolebook/sharing-clerk": ["@rolebook/sharing-sqlite", "@rolebook/sharing-postgres"],
	"@rolebook/cli": ["@rolebook/sharing-sqlite", "@rolebook/sharing-postgres"],
};

const buildOrder = [
	"@rolebook/core",
	"@rolebook/sharing",
	"@rolebook/http",
	"@rolebook/console-protocol",
	"@rolebook/console-connector",
	"@rolebook/server",
	"@rolebook/client",
	"@rolebook/guardrails",
	"@rolebook/ai",
	"@rolebook/vercel-ai-sdk",
	"@rolebook/tanstack-ai",
	"@rolebook/mcp",
	"@rolebook/sharing-sqlite",
	"@rolebook/sharing-postgres",
	"@rolebook/cli",
	"@rolebook/sharing-better-auth",
	"@rolebook/sharing-clerk",
	"@rolebook/sharing-workos",
	"@rolebook/teams",
	"@rolebook/sharing-testkit",
	"@rolebook/query-testkit",
	"@rolebook/query-postgres",
	"@rolebook/migrate",
	"@rolebook/scalars-p1",
	"@rolebook/decision-service",
	"@rolebook/offline",
	"@rolebook/react",
	"@rolebook/better-auth",
];

/**
 * The AI scenarios. Each has an install of its own with only the packages it names, so an import of
 * another framework cannot go unnoticed.
 */
const aiScenarios: readonly {
	readonly name: string;
	readonly fixture: string;
	readonly packages: readonly string[];
	/** Use the pins in `externalVariants` for this package. */
	readonly variantOf?: string;
}[] = [
	{ name: "ai", fixture: "ai.mjs", packages: ["@rolebook/ai"] },
	{ name: "ai-mcp", fixture: "ai-mcp.mjs", packages: ["@rolebook/mcp"] },
	{ name: "ai-tanstack", fixture: "ai-tanstack.mjs", packages: ["@rolebook/tanstack-ai"] },
	{ name: "ai-vercel", fixture: "ai-vercel.mjs", packages: ["@rolebook/vercel-ai-sdk"] },
	{
		name: "ai-vercel-v6",
		fixture: "ai-vercel.mjs",
		packages: ["@rolebook/vercel-ai-sdk"],
		variantOf: "@rolebook/vercel-ai-sdk",
	},
	{
		name: "ai-adapters",
		fixture: "ai-adapters.mjs",
		packages: ["@rolebook/mcp", "@rolebook/tanstack-ai", "@rolebook/vercel-ai-sdk"],
	},
];

export function readMatrix(): Matrix {
	return JSON.parse(readFileSync(join(root, ".github/ci/runtimes.json"), "utf8")) as Matrix;
}

export function selectedPackages(file: string | undefined, matrix: Matrix): string[] {
	if (!file) return matrix.packages;
	const parsed = JSON.parse(readFileSync(file, "utf8")) as { packages?: string[] };
	const names = parsed.packages ?? [];
	for (const name of names) {
		if (!directories[name]) throw new Error(`runtime check failed: unknown package ${name}`);
	}
	return names;
}

/**
 * The module specifiers a built file loads: static imports and re-exports, `import("x")`, and
 * `import(name)` where `name` is a string constant of the same file (the SQLite query worker loads
 * `bun:sqlite` that way so the package type-checks without Bun types). A dynamic import of any
 * other expression cannot be classified and fails the check.
 */
export function specifiersIn(source: string): string[] {
	const literal = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
		(match) => match[1] ?? "",
	);
	const constants = new Map(
		[...source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+)["']/g)].map(
			(match) => [match[1] ?? "", match[2] ?? ""],
		),
	);
	const dynamic = [...source.matchAll(/\bimport\s*\(\s*([^\s"'`)][^)]*?)\s*\)/g)].map((match) => {
		const expression = match[1] ?? "";
		const value = constants.get(expression);
		if (value === undefined)
			throw new Error(`runtime check failed: cannot classify import(${expression})`);
		return value;
	});
	return [...literal, ...dynamic];
}

/** The files of a flat dist directory that the given entry files reach through relative imports. */
export function reachableFiles(
	files: ReadonlyMap<string, string>,
	entries: readonly string[],
): Set<string> {
	const reached = new Set<string>();
	const pending = [...entries];
	while (pending.length > 0) {
		const file = pending.pop() ?? "";
		if (reached.has(file)) continue;
		const source = files.get(file);
		if (source === undefined)
			throw new Error(`runtime check failed: ${file} is imported but not in the package`);
		reached.add(file);
		for (const specifier of specifiersIn(source))
			if (specifier.startsWith("./")) pending.push(specifier.slice(2));
			else if (specifier.startsWith("."))
				throw new Error(`runtime check failed: ${file} imports ${specifier} outside dist`);
	}
	return reached;
}

/** The dist files a package's `exports` load, relative to `dist/`. */
export function exportedEntries(manifest: { exports?: Record<string, unknown> }): string[] {
	return Object.values(manifest.exports ?? {}).map((target) => {
		const file =
			typeof target === "string" ? target : (target as { import?: unknown } | null)?.import;
		if (typeof file !== "string" || !file.startsWith("./dist/"))
			throw new Error("runtime check failed: an export does not load a dist file");
		return file.slice("./dist/".length);
	});
}

export function classifySqlite(files: ReadonlyMap<string, string>): {
	generic: string[];
	bunDriver: string[];
	libsqlDriver: string[];
} {
	const generic: string[] = [];
	const bunDriver: string[] = [];
	const libsqlDriver: string[] = [];
	for (const [file, source] of files) {
		const specifiers = specifiersIn(source);
		if (specifiers.includes("bun:sqlite")) bunDriver.push(file);
		else if (specifiers.includes("@libsql/client")) libsqlDriver.push(file);
		else generic.push(file);
	}
	return { generic, bunDriver, libsqlDriver };
}

function run(
	command: string,
	args: string[],
	cwd: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const result = spawnSync(command, args, { cwd, encoding: "utf8", env });
	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed\n${result.stdout}\n${result.stderr}`);
	}
	return result.stdout;
}

function nodeVersion(binary: string): string {
	if (!existsSync(binary))
		throw new Error(`runtime check failed: Node executable is missing at ${binary}`);
	const result = spawnSync(binary, ["-p", "process.version"], { encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`runtime check failed: ${binary} did not start\n${result.stderr}`);
	}
	return result.stdout.trim();
}

export function assertPinnedBun(expected = readMatrix().bun): void {
	if (Bun.version !== expected) {
		throw new Error(`runtime check failed: Bun ${Bun.version} is not the pinned ${expected}`);
	}
}

export function assertNodeChannel(binary: string, channel: Channel): string {
	const version = nodeVersion(binary);
	if (version !== `v${channel.version}`) {
		throw new Error(`runtime check failed: ${binary} is ${version}, expected v${channel.version}`);
	}
	return version;
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pack(name: string, destination: string): string {
	const directory = join(root, directories[name] ?? "");
	run(process.execPath, ["run", "build"], directory);
	mkdirSync(destination, { recursive: true });
	const packageDir = join(destination, name.replaceAll("/", "__"));
	mkdirSync(packageDir, { recursive: true });
	run(process.execPath, ["pm", "pack", "--destination", packageDir], directory);
	const file = readdirSync(packageDir).find((entry) => entry.endsWith(".tgz"));
	if (!file) throw new Error(`runtime check failed: ${name} produced no tarball`);
	return join(packageDir, file);
}

/** Exact registry versions the selected packages need beside their tarballs. */
export function externalDependenciesFor(
	selected: Iterable<string>,
	matrix: Pick<Matrix, "externalDependencies">,
): Record<string, string> {
	const found: Record<string, string> = {};
	for (const name of selected) {
		for (const [dependency, version] of Object.entries(matrix.externalDependencies?.[name] ?? {})) {
			if (!/^\d+\.\d+\.\d+$/.test(version)) {
				throw new Error(`runtime check failed: ${name} needs ${dependency} at an exact version`);
			}
			if (found[dependency] !== undefined && found[dependency] !== version) {
				throw new Error(`runtime check failed: conflicting pins for ${dependency}`);
			}
			found[dependency] = version;
		}
	}
	return found;
}

function installConsumer(
	directory: string,
	tarballs: Record<string, string>,
	external: Record<string, string> = {},
): void {
	const dependencies: Record<string, string> = { ...external };
	for (const [name, file] of Object.entries(tarballs)) dependencies[name] = `file:${file}`;
	writeFileSync(
		join(directory, "package.json"),
		`${JSON.stringify(
			{
				name: "rolebook-runtime-consumer",
				private: true,
				type: "module",
				dependencies,
				overrides: Object.fromEntries(
					Object.entries(dependencies).filter(([name]) => tarballs[name] !== undefined),
				),
			},
			null,
			2,
		)}\n`,
	);
	run(process.execPath, ["install"], directory);
}

function scenarioEnv(consumer: string): NodeJS.ProcessEnv {
	const env = { ...process.env };
	delete env.NODE_PATH;
	env.npm_config_prefix = consumer;
	return env;
}

export function runScenario(
	binary: string,
	consumer: string,
	file: string,
	...args: string[]
): string {
	const env = scenarioEnv(consumer);
	const result = spawnSync(binary, [file, ...args], { cwd: consumer, encoding: "utf8", env });
	if (result.status !== 0) {
		throw new Error(`runtime check failed: ${file}\n${result.stdout}\n${result.stderr}`);
	}
	return result.stdout.trim().split("\n").at(-1) ?? "";
}

function installedPath(consumer: string, specifier: string): string {
	const listed = run(
		process.execPath,
		["-e", `console.log(import.meta.resolve(${JSON.stringify(specifier)}))`],
		consumer,
	);
	return listed.trim();
}

export function peerPresent(consumer: string, name: string): boolean {
	const result = spawnSync(process.execPath, ["-e", `await import(${JSON.stringify(name)})`], {
		cwd: consumer,
		encoding: "utf8",
	});
	return result.status === 0;
}

export function assertInstalledHere(name: string, resolved: string, consumer: string): void {
	if (!resolved.startsWith(join(consumer, "node_modules"))) {
		throw new Error(`runtime check failed: ${name} resolved outside the install at ${resolved}`);
	}
	if (resolved.includes("node-resolve-rolebook")) {
		throw new Error(`runtime check failed: ${name} still uses the root resolver`);
	}
	if (!existsSync(resolved)) {
		throw new Error(`runtime check failed: missing installed file ${resolved}`);
	}
}

/** Every named entry a fixture reports (`{ entry: file URL }`) resolved inside this install. */
export function assertEntriesResolved(
	output: string,
	consumer: string,
	entries: readonly string[],
): void {
	let parsed: Record<string, unknown>;
	try {
		parsed = JSON.parse(output) as Record<string, unknown>;
	} catch {
		throw new Error(`runtime check failed: the fixture reported no resolutions: ${output}`);
	}
	for (const entry of entries) {
		const url = parsed[entry];
		if (typeof url !== "string" || !url.startsWith("file:"))
			throw new Error(`runtime check failed: ${entry} reported no resolution`);
		assertInstalledHere(entry, fileURLToPath(url), consumer);
	}
}

export function assertCoreResolved(output: string, consumer: string): void {
	const parsed = JSON.parse(output) as { rolebook: string };
	if (!parsed.rolebook.includes(consumer)) {
		throw new Error(`runtime check failed: core resolved ${parsed.rolebook}`);
	}
}

/**
 * No file an entry point reaches may load `bun:sqlite`. With `reachable`, a file outside every
 * entry's import graph (the query worker module, which only `new Worker()` starts on Bun) may; without
 * it, every Bun driver file fails.
 */
export function assertGenericSqlite(
	classes: { bunDriver: readonly string[] },
	reachable?: ReadonlySet<string>,
): void {
	const imported = reachable
		? classes.bunDriver.filter((file) => reachable.has(file))
		: classes.bunDriver;
	if (imported.length > 0) {
		throw new Error("runtime check failed: the generic SQLite build imports bun:sqlite");
	}
}

export function optionalPeerScenario(
	nodeBin: string,
	consumer: string,
	name: string,
	required: readonly string[],
): { name: string; status: "passed" | "skipped"; detail?: string } {
	const present = required.every((peer) => peerPresent(consumer, peer));
	if (!present) {
		return { name, status: "skipped", detail: `peer not installed: ${required.join(", ")}` };
	}
	run(nodeBin, ["-e", `await import(${JSON.stringify(name)})`], consumer, scenarioEnv(consumer));
	return { name, status: "passed" };
}

export async function verifyRuntimes(options: {
	nodeBin: string;
	channel: Channel;
	packages: readonly string[];
	queryPostgres?: "smoke" | "required";
}): Promise<Report> {
	if (options.packages.length === 0) {
		return { skipped: true, reason: "empty selection", scenarios: [], artifacts: [] };
	}
	const version = assertNodeChannel(options.nodeBin, options.channel);
	assertPinnedBun();
	// Match module resolution, which canonicalizes OS temporary-directory aliases.
	const work = join(realpathSync(tmpdir()), `rolebook-runtime-${process.pid}`);
	rmSync(work, { recursive: true, force: true });
	const packed = join(work, "tarballs");
	const consumer = join(work, "consumer");
	mkdirSync(consumer, { recursive: true });
	const report: Report = {
		node: version,
		channel: options.channel.version,
		scenarios: [],
		artifacts: [],
	};
	try {
		const tarballs: Record<string, string> = {};
		const needed = closure(options.packages);
		const candidate = await queryCoreVersion(root, needed);
		const toBuild = new Set(needed);
		const buildQueue = Array.from(toBuild);
		while (buildQueue.length > 0) {
			const name = buildQueue.pop();
			if (!name) continue;
			for (const dep of buildDependencies[name] ?? []) {
				if (toBuild.has(dep)) continue;
				toBuild.add(dep);
				buildQueue.push(dep);
			}
		}
		for (const name of buildOrder) {
			if (!toBuild.has(name)) continue;
			if (!needed.has(name)) {
				run(process.execPath, ["run", "build"], join(root, directories[name] ?? ""));
				continue;
			}
			const archive = pack(name, packed);
			const file =
				candidate && name === "@rolebook/core" ? stageCorePeer(archive, candidate) : archive;
			tarballs[name] = file;
			report.artifacts.push({ name, sha256: sha256(file), installed: "" });
		}
		installConsumer(consumer, tarballs, externalDependenciesFor(options.packages, readMatrix()));
		const localFixtures = join(consumer, "fixtures");
		cpSync(fixtures, localFixtures, { recursive: true });
		for (const artifact of report.artifacts) {
			const resolved = fileURLToPath(installedPath(consumer, artifact.name));
			assertInstalledHere(artifact.name, resolved, consumer);
			artifact.installed = resolved;
		}

		const selected = new Set(options.packages);
		if (selected.has("@rolebook/core")) {
			const output = runScenario(options.nodeBin, consumer, join(localFixtures, "core.mjs"));
			assertCoreResolved(output, consumer);
			report.scenarios.push({ name: "core", status: "passed" });
			// The typed entry answers the reduced acceptance cases on Node and on the pinned Bun.
			cpSync(
				join(root, "verification/acceptance/reduced.json"),
				join(localFixtures, "reduced.json"),
			);
			const runs = [options.nodeBin, process.execPath].map((binary) => {
				const typed = runScenario(binary, consumer, join(localFixtures, "core-typed.mjs"));
				assertCoreResolved(typed, consumer);
				const { runtime, answers } = JSON.parse(typed) as { runtime: string; answers: number };
				return `${runtime} ${answers}`;
			});
			report.scenarios.push({ name: "core-typed", status: "passed", detail: runs.join("; ") });
		}
		if (selected.has("@rolebook/sharing")) {
			runScenario(options.nodeBin, consumer, join(localFixtures, "sharing.mjs"));
			report.scenarios.push({ name: "sharing", status: "passed" });
		}
		if (
			selected.has("@rolebook/http") ||
			selected.has("@rolebook/client") ||
			selected.has("@rolebook/server")
		) {
			runScenario(options.nodeBin, consumer, join(localFixtures, "http-client-server.mjs"));
			report.scenarios.push({ name: "http-client-server", status: "passed" });
		}
		if (selected.has("@rolebook/sharing-sqlite")) {
			const files = new Map<string, string>();
			const installed = join(consumer, "node_modules/@rolebook/sharing-sqlite");
			const dist = join(installed, "dist");
			for (const file of readdirSync(dist).filter((entry) => entry.endsWith(".js"))) {
				files.set(file, readFileSync(join(dist, file), "utf8"));
			}
			const classes = classifySqlite(files);
			const manifest = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as {
				exports?: Record<string, unknown>;
			};
			const reachable = reachableFiles(files, exportedEntries(manifest));
			assertGenericSqlite(classes, reachable);
			runScenario(process.execPath, consumer, join(localFixtures, "sqlite-bun.mjs"));
			runScenario(process.execPath, consumer, join(localFixtures, "sqlite-bun-query.mjs"));
			report.scenarios.push({
				name: "sqlite-bun",
				status: "passed",
				detail: `generic ${classes.generic.join(",")}; bun driver embedded ${classes.bunDriver.filter((file) => reachable.has(file)).length}; bun worker ${classes.bunDriver.filter((file) => !reachable.has(file)).join(",")}`,
			});
		}
		if (selected.has("@rolebook/cli")) {
			// The bin npm linked from the tarball, on this Node, against a loopback Sharing server.
			runScenario(options.nodeBin, consumer, join(localFixtures, "cli.mjs"));
			report.scenarios.push({ name: "cli", status: "passed" });
		}
		if (selected.has("@rolebook/migrate")) {
			runScenario(options.nodeBin, consumer, join(localFixtures, "migrate.mjs"));
			report.scenarios.push({ name: "migrate", status: "passed" });
		}
		if (selected.has("@rolebook/guardrails")) {
			runScenario(options.nodeBin, consumer, join(localFixtures, "guardrails.mjs"));
			report.scenarios.push({ name: "guardrails", status: "passed" });
		}
		for (const { name, fixture, packages, variantOf } of aiScenarios) {
			if (!packages.every((entry) => selected.has(entry))) continue;
			const isolated = join(work, `consumer-${name}`);
			const needs = closure(packages);
			const matrix = readMatrix();
			mkdirSync(isolated);
			installConsumer(
				isolated,
				Object.fromEntries(Object.entries(tarballs).filter(([entry]) => needs.has(entry))),
				{
					...externalDependenciesFor(packages, matrix),
					...externalDependenciesFor(variantOf ? [variantOf] : [], {
						externalDependencies: matrix.externalVariants ?? {},
					}),
				},
			);
			for (const entry of packages)
				assertInstalledHere(entry, fileURLToPath(installedPath(isolated, entry)), isolated);
			cpSync(fixtures, join(isolated, "fixtures"), { recursive: true });
			runScenario(options.nodeBin, isolated, join(isolated, "fixtures", fixture));
			report.scenarios.push({ name, status: "passed" });
		}
		// `@rolebook/console-protocol/testing` needs `bun:test` and `Bun.serve`; it is Bun-only test
		// tooling and is not executed on Node.
		for (const name of [
			"console-protocol",
			"console-connector",
			"scalars-p1",
			"decision-service",
			"offline",
			"query-testkit",
		]) {
			if (!selected.has(`@rolebook/${name}`)) continue;
			runScenario(options.nodeBin, consumer, join(localFixtures, `${name}.mjs`));
			if (name === "query-testkit") {
				// The broken examples ship as TypeScript, which Node strips only outside node_modules:
				// copy the corpus from the installed tarball, as the guide says, and run one example's
				// control and mutant against the installed entry point.
				cpSync(
					join(consumer, "node_modules/@rolebook/query-testkit/fixtures/broken"),
					join(localFixtures, "query-testkit-broken"),
					{ recursive: true },
				);
				runScenario(options.nodeBin, consumer, join(localFixtures, "query-testkit-examples.mjs"));
			}
			report.scenarios.push({ name, status: "passed" });
		}
		if (selected.has("@rolebook/query-postgres")) {
			const args = options.queryPostgres ? [`--${options.queryPostgres}`] : [];
			const detail = runScenario(
				options.nodeBin,
				consumer,
				join(localFixtures, "query-postgres.mjs"),
				...args,
			);
			report.scenarios.push({ name: "query-postgres", status: "passed", detail });
		}
		if (selected.has("@rolebook/react")) {
			// Every entry on Node from the installed tarball, against the real HTTP handler.
			runScenario(options.nodeBin, consumer, join(localFixtures, "react-core.mjs"));
			report.scenarios.push({ name: "react-core", status: "passed" });
			runScenario(options.nodeBin, consumer, join(localFixtures, "react.mjs"));
			report.scenarios.push({ name: "react", status: "passed" });
			runScenario(options.nodeBin, consumer, join(localFixtures, "react-admin.mjs"));
			report.scenarios.push({ name: "react-admin", status: "passed" });
		}
		for (const [name, required] of Object.entries(peers)) {
			if (!selected.has(name)) continue;
			report.scenarios.push(optionalPeerScenario(options.nodeBin, consumer, name, required));
		}
		if (selected.has("@rolebook/core")) {
			const entry = report.artifacts.find((item) => item.name === "@rolebook/core")?.installed;
			if (!entry) throw new Error("runtime check failed: @rolebook/core was not installed");
			await bundleForBrowser(entry);
			report.scenarios.push({ name: "browser-rolebook", status: "passed" });
		}
		if (selected.has("@rolebook/client")) {
			const entry = report.artifacts.find((item) => item.name === "@rolebook/client")?.installed;
			if (!entry) throw new Error("runtime check failed: @rolebook/client was not installed");
			await bundleForBrowser(entry, ["@rolebook/sharing"]);
			report.scenarios.push({ name: "browser-client", status: "passed" });
		}
		if (selected.has("@rolebook/http")) {
			// The receiver's verification helper runs in browsers and edge runtimes: Web Crypto only,
			// and no Sharing runtime.
			const webhooks = fileURLToPath(installedPath(consumer, "@rolebook/http/webhooks"));
			assertInstalledHere("@rolebook/http/webhooks", webhooks, consumer);
			await bundleForBrowser(webhooks, ["@rolebook/sharing"]);
			report.scenarios.push({ name: "browser-http-webhooks", status: "passed" });
		}
		if (selected.has("@rolebook/react")) {
			const root = report.artifacts.find((item) => item.name === "@rolebook/react")?.installed;
			if (!root) throw new Error("runtime check failed: @rolebook/react was not installed");
			const core = fileURLToPath(installedPath(consumer, "@rolebook/react/core"));
			assertInstalledHere("@rolebook/react/core", core, consumer);
			// Neither entry may carry Sharing, the server, or a runtime builtin into a browser, and
			// `./core` carries neither React (its element symbol) nor the fetch client.
			await bundleForBrowser(core, [
				"@rolebook/sharing",
				"createSharingClient",
				"react.transitional.element",
			]);
			report.scenarios.push({ name: "browser-react-core", status: "passed" });
			await bundleForBrowser(root, ["@rolebook/sharing"]);
			report.scenarios.push({ name: "browser-react", status: "passed" });
			const adminEntry = fileURLToPath(installedPath(consumer, "@rolebook/react/admin"));
			assertInstalledHere("@rolebook/react/admin", adminEntry, consumer);
			// `./admin` takes injected transports: it carries neither Sharing nor the fetch client.
			await bundleForBrowser(adminEntry, ["@rolebook/sharing", "createSharingClient"]);
			report.scenarios.push({ name: "browser-react-admin", status: "passed" });
		}
		if (selected.has("@rolebook/better-auth")) {
			const browserEntries: Record<string, string> = {};
			for (const entry of ["client", "react"]) {
				const specifier = `@rolebook/better-auth/${entry}`;
				const resolved = fileURLToPath(installedPath(consumer, specifier));
				assertInstalledHere(specifier, resolved, consumer);
				browserEntries[entry] = resolved;
			}
			// All six entries on Node from the installed tarballs, against a real Better Auth.
			const resolved = runScenario(
				options.nodeBin,
				consumer,
				join(localFixtures, "better-auth.mjs"),
			);
			assertEntriesResolved(resolved, consumer, [
				"server",
				"core",
				"postgres",
				"sqlite",
				"client",
				"react",
			]);
			report.scenarios.push({ name: "better-auth", status: "passed" });
			// The browser entries carry no server, Sharing, or plugin-endpoint code. The bundler writes
			// each module's path as a comment, and this package's own name contains the forbidden
			// `better-auth`; the installed dist is bundled from a byte-identical copy in a neutral
			// directory, so every forbidden needle still applies to the bundled code.
			const staged = join(consumer, "browser-entries", "rolebook-plugin");
			cpSync(join(dirname(dirname(browserEntries.client ?? "")), "."), staged, { recursive: true });
			for (const entry of ["client", "react"]) {
				const installedEntry = browserEntries[entry] ?? "";
				const copy = join(staged, entry, "index.js");
				if (readFileSync(copy, "utf8") !== readFileSync(installedEntry, "utf8"))
					throw new Error(`runtime check failed: staged ${entry} entry differs from the install`);
				await bundleForBrowser(copy, [
					"@rolebook/sharing",
					"createSharingCore",
					"createAuthEndpoint",
					"createBetterAuthSharing",
				]);
				report.scenarios.push({ name: `browser-better-auth-${entry}`, status: "passed" });
			}
		}
		return report;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

export function installPinnedNode(
	channel: Channel,
	options: { cache?: string; archiveUrl?: (file: string) => string } = {},
): string {
	const key = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
	const archive = channel.archives[key];
	if (!archive) throw new Error(`runtime check failed: no Node archive for ${key}`);
	const cache = options.cache ?? join(homedir(), ".cache/rolebook-node", channel.version);
	const binary = join(cache, "bin/node");
	const tarball = join(cache, archive.file);
	mkdirSync(cache, { recursive: true });
	if (!existsSync(tarball)) {
		const url =
			options.archiveUrl?.(archive.file) ??
			`https://nodejs.org/dist/v${channel.version}/${archive.file}`;
		run("curl", ["-fsSL", "-o", tarball, url], cache);
	}
	const digest = sha256(tarball);
	if (digest !== archive.sha256) {
		rmSync(tarball, { force: true });
		throw new Error(
			`runtime check failed: ${archive.file} hash ${digest} does not match ${archive.sha256}`,
		);
	}
	if (!existsSync(binary)) {
		run("tar", ["-xJf", tarball, "-C", cache, "--strip-components=1"], cache);
	}
	return binary;
}

export { assertBrowserSafe };
