/**
 * Runs workspace build and verify tasks in dependency order. Root verify is verify:core, not the
 * top-level verify script, so this runner cannot call itself.
 */
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
	apartPattern,
	compareTrees,
	parseShardSpec,
	planTasks,
	runBuilds,
	shardPackages,
	testParts,
	workspaceTestWeight,
} from "../ci/workspace-graph.mjs";
import { defaultAffectedPolicyPath, nonWorkspaceDirectories } from "./selection";

type Manifest = {
	name?: string;
	private?: boolean;
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	workspaces?: string[];
};

type PackageRecord = {
	name: string;
	directory: string;
	private?: boolean;
	scripts?: Record<string, string>;
	dependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
};

/** `.github/ci/test-parts.json`: measured seconds, and test files that run in their own shard item. */
type TestTable = Record<
	string,
	{
		readonly seconds: number;
		readonly testArgs?: readonly string[];
		/** The suite gives each parallel worker its own PostgreSQL server. */
		readonly parallel?: boolean;
		/** The directories of the package's coverage run, for parts `withRest`. */
		readonly suite?: readonly string[];
		readonly apart?: readonly {
			readonly files: readonly string[];
			readonly seconds: number;
			readonly owns?: readonly string[];
			readonly withRest?: boolean;
		}[];
	}
>;
type TestPart = {
	readonly id: string;
	readonly package: string;
	readonly files: readonly string[];
	readonly owns: readonly string[];
	readonly withRest: boolean;
	readonly weight: number;
};
type Task = { id: string; task: string; directory: string; package: string; part?: TestPart };

function discover(root: string): PackageRecord[] {
	const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Manifest;
	const directories = ["."];
	for (const pattern of rootManifest.workspaces ?? []) {
		for (const match of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
			const directory = match.replace(/\/package\.json$/, "");
			directories.push(directory);
		}
	}
	return directories.map((directory) => {
		const manifest = JSON.parse(
			readFileSync(join(root, directory, "package.json"), "utf8"),
		) as Manifest;
		return {
			name: manifest.name ?? directory,
			directory,
			private: manifest.private,
			scripts: manifest.scripts,
			dependencies: manifest.dependencies,
			devDependencies: manifest.devDependencies,
			optionalDependencies: manifest.optionalDependencies,
			peerDependencies: manifest.peerDependencies,
		};
	});
}

function digestTree(directory: string): Map<string, string> {
	const hashes = new Map<string, string>();
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile()) {
				hashes.set(
					relative(directory, path),
					createHash("sha256").update(readFileSync(path)).digest("hex"),
				);
			}
		}
	};
	try {
		if (statSync(directory).isDirectory()) walk(directory);
	} catch {
		return hashes;
	}
	return hashes;
}

let machineJson = false;

function note(message: string): void {
	if (machineJson) console.error(message);
	else console.log(message);
}

function run(
	command: string,
	args: readonly string[],
	cwd: string,
	env: Record<string, string> = {},
): void {
	const result = Bun.spawnSync([command, ...args], {
		cwd,
		env: { ...process.env, ...env },
		stdout: machineJson ? "pipe" : "inherit",
		stderr: "inherit",
	});
	if (machineJson && result.stdout.byteLength > 0) console.error(result.stdout.toString());
	if (result.exitCode !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.exitCode}`);
	}
}

/** Copies Bun keeps for workspace consumers. The root package is not linked as node_modules/@rolebook/core. */
export function installedRolebookDistDirectories(root: string): string[] {
	const source = realpathSync(join(root, "dist"));
	const found = new Set<string>();
	const consider = (directory: string) => {
		try {
			if (!statSync(directory).isDirectory()) return;
			const resolved = realpathSync(directory);
			if (resolved !== source) found.add(resolved);
		} catch {
			// A missing copy is reported by the caller when the set stays empty.
		}
	};
	consider(join(root, "node_modules/.bun/@rolebook+core@root/node_modules/@rolebook/core/dist"));
	consider(join(root, "node_modules/@rolebook/core/dist"));
	consider(join(root, "skills/node_modules/@rolebook/core/dist"));
	for (const base of [join(root, "packages")]) {
		let entries: string[] = [];
		try {
			entries = readdirSync(base);
		} catch {
			continue;
		}
		for (const entry of entries) {
			consider(join(base, entry, "node_modules/@rolebook/core/dist"));
		}
	}
	return [...found].sort();
}

function refreshRoot(root: string): { refreshed: boolean; durationMs: number } {
	const built = digestTree(join(root, "dist"));
	const copies = installedRolebookDistDirectories(root);
	const staleCopies = copies.filter(
		(directory) => compareTrees(built, digestTree(directory)).length > 0,
	);
	if (copies.length > 0 && staleCopies.length === 0) {
		note("root freshness: installed dist matches the clean build");
		return { refreshed: false, durationMs: 0 };
	}
	const lockPath = join(root, "bun.lock");
	const before = readFileSync(lockPath);
	const started = Date.now();
	run(process.execPath, ["install", "--force", "--frozen-lockfile", "--ignore-scripts"], root);
	const durationMs = Date.now() - started;
	const after = readFileSync(lockPath);
	if (!before.equals(after)) throw new Error("bun install --force changed bun.lock.");
	const refreshedCopies = installedRolebookDistDirectories(root);
	if (refreshedCopies.length === 0) {
		throw new Error(
			"Root dist was rebuilt but Bun has no installed @rolebook/core copy to refresh.",
		);
	}
	for (const directory of refreshedCopies) {
		const still = compareTrees(built, digestTree(directory));
		if (still.length > 0) {
			throw new Error(`Root dist is still stale at ${directory}: ${still.join(", ")}`);
		}
	}
	note(
		`root freshness: reinstalled ${refreshedCopies.length} cop${refreshedCopies.length === 1 ? "y" : "ies"} in ${durationMs}ms`,
	);
	return { refreshed: true, durationMs };
}

/** Keep the package's modified bunfig only for the duration of the coverage run. */
function withCoverageConfig(
	directory: string,
	sources: readonly string[],
	callback: (configPath: string) => void,
): void {
	if (sources.length === 0) return callback("");
	const config = readFileSync(join(directory, "bunfig.toml"), "utf8");
	const key = "coveragePathIgnorePatterns = [";
	if (config.split(key).length !== 2)
		throw new Error(`${directory}/bunfig.toml needs one "${key}".`);
	const patterns = sources.map((file) => `${JSON.stringify(file)}, `).join("");
	const tempDir = mkdtempSync(join(tmpdir(), "rolebook-coverage-"));
	try {
		const path = join(tempDir, "bunfig.toml");
		writeFileSync(
			path,
			config.replace(key, () => key + patterns),
		);
		callback(path);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

/** The test that loads every source file, because Bun leaves a file that no test loads out. */
const SOURCES_LOADED = "tests/sources-loaded.test.ts";

/** How many workers this package's suite may use. Other suites share one server and stay serial. */
function parallelWorkers(table: TestTable, name: string): string {
	return table[name]?.parallel ? (process.env.ROLEBOOK_POSTGRES_TEST_PARALLEL ?? "") : "";
}

/** Runs a test part. The source files it owns have to meet the package's coverage threshold here. */
function runTestPart(directory: string, part: TestPart, table: TestTable): void {
	const { testArgs = [], suite = [] } = table[part.package] ?? {};
	const files = [...part.files, ...(part.owns.length > 0 ? [SOURCES_LOADED] : [])];
	// Bun ignores a named file that does not exist and passes on the others.
	const missing = [...files, ...part.owns].filter((file) => !existsSync(join(directory, file)));
	if (missing.length > 0) throw new Error(`${part.id} names missing files: ${missing.join(", ")}`);
	const workers = parallelWorkers(table, part.package);
	const args = ["test", ...testArgs, ...(workers ? [`--parallel=${workers}`] : [])];
	if (part.withRest) {
		if (suite.length === 0) throw new Error(`${part.id} needs the suite directories.`);
		args.push(...suite);
		const others = apartPattern(table, part.package, part.files);
		if (others) args.push(`--path-ignore-patterns=${others}`);
	} else args.push(...files.map((file) => `./${file}`));
	if (part.owns.length > 0) {
		const sources = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(directory)];
		const others = sources.filter((file) => !part.owns.includes(file));
		args.push("--coverage");
		return withCoverageConfig(directory, others, (path) => {
			if (path) args.push(`--config=${path}`);
			run(process.execPath, args, directory);
		});
	}
	run(process.execPath, args, directory);
}

function execute(
	root: string,
	task: Task,
	table: TestTable,
	sharded: boolean,
): "passed" | "skipped" {
	note(`workspace ${task.task} ${task.package}`);
	if (task.task === "fresh") {
		refreshRoot(root);
		return "passed";
	}
	if (task.task === "build") {
		run(process.execPath, ["run", "build"], join(root, task.directory));
		return "passed";
	}
	if (task.directory === ".") {
		// Affected CI already ran the root lint, typecheck, build, and tests. Running them again
		// here would duplicate that work. A direct `workspaces verify` still runs verify:core.
		if (process.env.ROLEBOOK_SKIP_ROOT_VERIFY === "1") {
			note("root verify: left to the workflow steps that already ran");
			return "skipped";
		}
		run(process.execPath, ["run", "verify:core"], root);
		return "passed";
	}
	if (task.part) {
		runTestPart(join(root, task.directory), task.part, table);
		return "passed";
	}
	// Only a sharded run has the other files, and the sources they own, in a shard of their own. Always
	// set the variables, so a value inherited from the environment cannot leave anything out.
	const directory = join(root, task.directory);
	const owned = sharded
		? (table[task.package]?.apart ?? []).flatMap((part) => part.owns ?? [])
		: [];
	withCoverageConfig(directory, owned, (path) => {
		run(process.execPath, ["run", "verify"], directory, {
			ROLEBOOK_TESTS_APART: sharded ? apartPattern(table, task.package) : "",
			ROLEBOOK_COVERAGE_CONFIG: path,
			ROLEBOOK_POSTGRES_TEST_PARALLEL: parallelWorkers(table, task.package),
		});
	});
	return "passed";
}

/** Runs one package build and prints its output in one piece, so parallel builds do not mix lines. */
async function build(root: string, task: Task): Promise<void> {
	const child = Bun.spawn([process.execPath, "run", "build"], {
		cwd: join(root, task.directory),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const output = `workspace build ${task.package}\n${stdout}${stderr}`.trimEnd();
	// The caller prints the error last, so the output of the other builds does not bury it.
	if (exitCode !== 0) {
		throw new Error(`${output}\n${task.package} build failed with exit code ${exitCode}`);
	}
	note(output);
}

function postgresWorkspaceDirectories(policyPath = defaultAffectedPolicyPath): Set<string> {
	const policy = JSON.parse(readFileSync(policyPath, "utf8")) as {
		groups?: { postgres?: { components?: readonly string[] } };
	};
	return new Set(policy.groups?.postgres?.components ?? []);
}

function select(
	root: string,
	packages: PackageRecord[],
	table: TestTable,
	argv: readonly string[],
	buildOnly: boolean,
): { names: string[]; parts: TestPart[]; sharded: boolean } {
	const names: string[] = [];
	let all = false;
	let preset: string | undefined;
	let selection: string | undefined;
	let shardSpec: string | undefined;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--all") all = true;
		else if (arg === "--preset") {
			preset = argv[++index];
		} else if (arg === "--package") {
			const name = argv[++index];
			if (!name) throw new Error("--package requires a package name");
			names.push(name);
		} else if (arg === "--selection-file") {
			selection = argv[++index];
		} else if (arg === "--shard") {
			shardSpec = argv[++index];
			if (!shardSpec) throw new Error("--shard requires <index>/<total>");
		} else if (arg === "--json" || arg === "--build-only") {
			// Read by the caller. --json is accepted on every command, and plan already prints JSON.
		} else throw new Error(`Unknown argument ${arg}`);
	}
	const modes = [all, preset !== undefined, names.length > 0, selection !== undefined].filter(
		Boolean,
	);
	if (modes.length !== 1) throw new Error("Choose exactly one selection mode.");
	let chosen: string[];
	if (all) {
		chosen = packages.map((pkg) => pkg.name);
	} else if (preset === "publishable") {
		chosen = packages.filter((pkg) => !pkg.private).map((pkg) => pkg.name);
	} else if (preset === "workspaces") {
		chosen = packages.filter((pkg) => pkg.directory !== ".").map((pkg) => pkg.name);
	} else if (preset === "workspaces-postgres") {
		const postgres = postgresWorkspaceDirectories();
		chosen = packages
			.filter((pkg) => pkg.directory !== "." && postgres.has(pkg.directory))
			.map((pkg) => pkg.name);
	} else if (preset === "workspaces-non-postgres") {
		const postgres = postgresWorkspaceDirectories();
		chosen = packages
			.filter((pkg) => pkg.directory !== "." && !postgres.has(pkg.directory))
			.map((pkg) => pkg.name);
	} else if (preset) {
		throw new Error(`Unknown preset ${preset}.`);
	} else if (names.length > 0) {
		chosen = names;
	} else {
		const directories = JSON.parse(readFileSync(selection ?? "", "utf8")) as unknown;
		if (!Array.isArray(directories) || directories.some((item) => typeof item !== "string")) {
			throw new Error("--selection-file must be a JSON array of directories");
		}
		const byDirectory = new Map(packages.map((pkg) => [pkg.directory, pkg.name]));
		// Separate apps and native SDKs, as affected.json declares them.
		const ignored = nonWorkspaceDirectories();
		const unknown = directories.filter(
			(directory) => !byDirectory.has(directory) && !ignored.has(directory),
		);
		if (unknown.length > 0) {
			throw new Error(`Unknown workspace directories: ${unknown.join(", ")}`);
		}
		chosen = directories.flatMap((directory) => {
			const name = byDirectory.get(directory);
			return name === undefined ? [] : [name];
		});
	}
	if (!shardSpec) return { names: chosen, parts: [], sharded: false };
	const { index, total } = parseShardSpec(shardSpec);
	const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
	const packageNames = new Set(chosen);
	const parts = buildOnly
		? []
		: (testParts(table) as TestPart[]).filter((part) => packageNames.has(part.package));
	const items = [...packageNames].map((name) => {
		const pkg = byName.get(name);
		const seconds = table[name]?.seconds;
		return { name, weight: pkg ? workspaceTestWeight(root, pkg.directory, seconds) : 1 };
	});
	const shard = new Set(
		shardPackages(
			[...items, ...parts.map((part) => ({ name: part.id, weight: part.weight }))],
			index,
			total,
		),
	);
	return {
		names: [...packageNames].filter((name) => shard.has(name)).sort(),
		parts: parts.filter((part) => shard.has(part.id)),
		sharded: true,
	};
}

const command = process.argv[2];
if (import.meta.main && command !== "plan" && command !== "build" && command !== "verify") {
	throw new Error(
		"Usage: workspaces.ts plan|build|verify --all|--package <name>|--preset publishable|workspaces|workspaces-postgres|workspaces-non-postgres|--selection-file <path> [--shard <index>/<total>] [--build-only] [--json]",
	);
}
if (import.meta.main) {
	const root = process.cwd();
	const packages = discover(root);
	const policyPath = join(root, ".github/ci/workspace-tasks.json");
	const policy = (existsSync(policyPath) ? JSON.parse(readFileSync(policyPath, "utf8")) : {}) as {
		devBuild?: string[];
	};
	// Only a sharded run and a verify run need the table. Release preparation plans builds in a copy
	// of the repository, and must not depend on CI timings.
	const table = (
		command === "verify" || process.argv.includes("--shard")
			? JSON.parse(readFileSync(join(root, ".github/ci/test-parts.json"), "utf8"))
			: {}
	) as TestTable;
	const buildOnly = process.argv.includes("--build-only");
	const { names, parts, sharded } = select(root, packages, table, process.argv.slice(3), buildOnly);
	// A test part needs the same builds as its package's verify task, which may be in another shard.
	// --build-only plans the selected builds and what they build against, with no verify tasks.
	const graph = planTasks(packages, [...names, ...parts.map((part) => part.package)], policy, {
		buildOnly,
	});
	const directories = new Map(packages.map((pkg) => [pkg.name, pkg.directory]));
	const plan = {
		...graph,
		selected: [...new Set(names)].sort(),
		tasks: [
			...graph.tasks.filter((task: Task) => task.task !== "verify" || names.includes(task.package)),
			...parts.map((part) => ({
				id: part.id,
				package: part.package,
				directory: directories.get(part.package) ?? "",
				task: "test",
				part,
			})),
		] as Task[],
	};
	const json = process.argv.includes("--json");
	machineJson = json;
	if (command === "plan") {
		console.log(JSON.stringify(plan, null, 2));
	} else {
		const tasks = plan.tasks.filter((task) =>
			command === "build" ? task.task === "build" || task.task === "fresh" : true,
		);
		const results: { id: string; status: string; durationMs: number }[] = [];
		const summary = command === "verify" ? process.env.GITHUB_STEP_SUMMARY : undefined;
		if (summary && tasks.length > 0) {
			appendFileSync(
				summary,
				"### Workspace timings\n\n| Workspace task | Result | Duration |\n| --- | --- | ---: |\n",
			);
		}
		if (command === "build") {
			// More than four builds at once gain little, and several checkouts may build on one machine.
			const built = await runBuilds(
				tasks,
				Math.min(4, availableParallelism()),
				async (task: Task) => {
					if (task.task === "fresh") execute(root, task, table, sharded);
					else await build(root, task);
				},
			);
			const error = built.failures.length > 0 ? built.failures.join("\n\n") : undefined;
			if (json)
				console.log(JSON.stringify({ schemaVersion: 1, plan, results: built.results, error }));
			if (error !== undefined) {
				const failed = new Set(
					built.results.filter(({ status }) => status === "failed").map(({ id }) => id),
				);
				const ids = tasks.filter(({ id }) => failed.has(id)).map(({ id }) => id);
				console.error(`workspace task failed: ${ids.join(", ")}\n${error}`);
				process.exit(1);
			}
			process.exit(0);
		}
		for (const task of tasks) {
			const started = performance.now();
			let outcome: "passed" | "failed" | "skipped" = "passed";
			let message: string | undefined;
			try {
				outcome = execute(root, task, table, sharded);
			} catch (error) {
				outcome = "failed";
				message = error instanceof Error ? error.message : String(error);
			}
			const durationMs = Math.round(performance.now() - started);
			results.push({ id: task.id, status: outcome === "failed" ? "failed" : "ok", durationMs });
			if (summary) {
				const duration = outcome === "skipped" ? "—" : `${(durationMs / 1000).toFixed(3)} s`;
				const label = task.id.replace(/[^a-zA-Z0-9@/:._~-]/g, "_");
				appendFileSync(summary, `| \`${label}\` | ${outcome} | ${duration} |\n`);
			}
			if (message !== undefined) {
				if (json) {
					console.log(JSON.stringify({ schemaVersion: 1, plan, results, error: message }));
				}
				console.error(`workspace task failed: ${task.id}\n${message}`);
				process.exit(1);
			}
		}
		if (json) console.log(JSON.stringify({ schemaVersion: 1, plan, results }));
	}
}
