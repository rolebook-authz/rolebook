/**
 * Better Auth compatibility matrix (ROLEBOOK-142). Runs the `@rolebook/sharing-better-auth` and
 * `@rolebook/better-auth` checks against one exact Better Auth release without editing a manifest
 * or `bun.lock`:
 *
 * 1. resolve the requested version or dist-tag to an exact version from the registry;
 * 2. install exactly that version into a directory outside the repository and check that the
 *    installed tarball has the integrity the registry published for it;
 * 3. point each package's `node_modules/better-auth` link at that install, run the package's
 *    `typecheck`, `typecheck:tests` and `test` scripts, and restore the links afterwards, also on
 *    failure and on SIGINT/SIGTERM;
 * 4. prove which Better Auth was loaded: every `bun test` process gets a preload probe that lists the
 *    Better Auth package roots in its module cache, and every `tsc` run lists the declaration files it
 *    read. A root other than the requested install, a version other than the requested one, or a
 *    missing report fails the run, so a run that quietly uses the workspace's pinned version cannot
 *    pass.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export const PACKAGE_NAME = "better-auth";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
/** The workspaces whose checks run, in order. The first one's peer range defines `floor`. */
export const DEFAULT_PACKAGES: readonly string[] = [
	"packages/better-auth",
	"packages/sharing-better-auth",
];
/** The package scripts run per workspace, when the workspace defines them. */
export const DEFAULT_SCRIPTS: readonly string[] = ["typecheck", "typecheck:tests", "test"];
export const PROBE_PATH = join(import.meta.dir, "better-auth-compat-probe.ts");
export const REPORT_DIR_ENV = "ROLEBOOK_BETTER_AUTH_COMPAT_REPORT_DIR";

export type Packument = {
	readonly "dist-tags": Readonly<Record<string, string>>;
	readonly versions: Readonly<
		Record<string, { readonly dist?: { readonly integrity?: string; readonly tarball?: string } }>
	>;
};

export type Resolution = {
	readonly spec: string;
	readonly version: string;
	readonly source: "exact" | "dist-tag" | "floor" | "pinned";
	readonly integrity: string;
	readonly peerRange: string;
	readonly floor: string;
	readonly inPeerRange: boolean;
	readonly belowFloor: boolean;
	readonly prerelease: boolean;
};

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIST_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/;

function fail(message: string): never {
	throw new Error(`better-auth compat: ${message}`);
}

/** The version `bun.lock` pins for `better-auth`. */
export function lockedVersion(lockText: string): string {
	const match = /^\s*"better-auth": \["better-auth@([^"]+)"/m.exec(lockText);
	if (!match?.[1]) fail("bun.lock has no better-auth package entry");
	return match[1];
}

/** The lower bound of a peer range of the form `>=X ...`. */
export function peerFloor(range: string): string {
	const match = /^>=\s*(\d+\.\d+\.\d+)(?:\s|$)/.exec(range.trim());
	if (!match?.[1]) fail(`peer range "${range}" has no ">=x.y.z" lower bound`);
	return match[1];
}

export function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** The peer range the first workspace declares for `better-auth`. */
export function declaredPeerRange(root: string, packages: readonly string[]): string {
	const first = packages[0];
	if (first === undefined) fail("no workspace to check");
	const manifest = readJson<{ peerDependencies?: Record<string, string> }>(
		join(root, first, "package.json"),
	);
	const range = manifest.peerDependencies?.[PACKAGE_NAME];
	if (!range) fail(`${first}/package.json declares no better-auth peer range`);
	return range;
}

export async function fetchPackument(
	registry = DEFAULT_REGISTRY,
	fetchImpl: typeof fetch = fetch,
): Promise<Packument> {
	const url = `${registry.replace(/\/+$/, "")}/${PACKAGE_NAME}`;
	const response = await fetchImpl(url, {
		headers: { accept: "application/vnd.npm.install-v1+json" },
	});
	if (!response.ok) fail(`GET ${url} answered HTTP ${response.status}`);
	const body = (await response.json()) as Partial<Packument>;
	if (typeof body["dist-tags"] !== "object" || typeof body.versions !== "object")
		fail(`GET ${url} returned no dist-tags or versions`);
	return body as Packument;
}

/**
 * Resolves `floor`, `pinned`, a dist-tag or an exact version to one published version. Ranges are
 * refused: a lane must name exactly what it tests. A dist-tag is never substituted with another.
 */
export function resolveSpec(
	spec: string,
	packument: Packument,
	context: { readonly peerRange: string; readonly pinned: string },
): Resolution {
	const floor = peerFloor(context.peerRange);
	let version: string;
	let source: Resolution["source"];
	if (spec === "floor") {
		version = floor;
		source = "floor";
	} else if (spec === "pinned") {
		version = context.pinned;
		source = "pinned";
	} else if (EXACT_VERSION.test(spec)) {
		version = spec;
		source = "exact";
	} else if (DIST_TAG.test(spec)) {
		const tagged = packument["dist-tags"][spec];
		if (tagged === undefined)
			fail(
				`dist-tag "${spec}" does not exist (published tags: ${Object.keys(packument["dist-tags"]).sort().join(", ")})`,
			);
		version = tagged;
		source = "dist-tag";
	} else {
		fail(`"${spec}" is not floor, pinned, an exact version or a dist-tag; ranges are refused`);
	}
	const integrity = packument.versions[version]?.dist?.integrity;
	if (packument.versions[version] === undefined)
		fail(`better-auth@${version} (from "${spec}") is not published`);
	if (!integrity) fail(`better-auth@${version} has no published integrity`);
	return {
		spec,
		version,
		source,
		integrity,
		peerRange: context.peerRange,
		floor,
		inPeerRange: Bun.semver.satisfies(version, context.peerRange),
		belowFloor: Bun.semver.order(version, floor) < 0,
		prerelease: version.includes("-"),
	};
}

export type Lane = {
	readonly lane: string;
	readonly spec: string;
	readonly advisory: boolean;
	readonly requirePrerelease: boolean;
};

/**
 * Parses `name=spec` lane arguments (a bare `name` uses itself as the spec). Lanes named in
 * `advisory` do not fail the workflow; lanes named in `prerelease` must resolve to a prerelease.
 */
export function parseLanes(
	args: readonly string[],
	flags: { readonly advisory?: readonly string[]; readonly prerelease?: readonly string[] } = {},
): Lane[] {
	const lanes: Lane[] = [];
	for (const arg of args) {
		const separator = arg.indexOf("=");
		const lane = separator === -1 ? arg : arg.slice(0, separator);
		const spec = separator === -1 ? arg : arg.slice(separator + 1);
		if (!/^[a-z][a-z0-9-]*$/.test(lane)) fail(`invalid lane name in "${arg}"`);
		if (spec === "") fail(`lane "${lane}" has no spec`);
		if (lanes.some((existing) => existing.lane === lane)) fail(`duplicate lane "${lane}"`);
		lanes.push({
			lane,
			spec,
			advisory: flags.advisory?.includes(lane) ?? false,
			requirePrerelease: flags.prerelease?.includes(lane) ?? false,
		});
	}
	if (lanes.length === 0) fail("no lanes given");
	for (const name of [...(flags.advisory ?? []), ...(flags.prerelease ?? [])])
		if (!lanes.some((entry) => entry.lane === name)) fail(`no lane named "${name}"`);
	return lanes;
}

export type MatrixEntry = {
	readonly lane: string;
	readonly spec: string;
	readonly version: string;
	readonly advisory: boolean;
	readonly expectedIncompatible: boolean;
	readonly inPeerRange: boolean;
	readonly label: string;
};

/** One GitHub Actions matrix entry per lane, each carrying its exact version and its label. */
export function matrixEntry(lane: Lane, resolution: Resolution): MatrixEntry {
	if (lane.requirePrerelease && !resolution.prerelease)
		fail(
			`lane "${lane.lane}" must resolve to a prerelease, but "${lane.spec}" is ${resolution.version}`,
		);
	const expectedIncompatible = resolution.belowFloor;
	const notes: string[] = [];
	if (lane.advisory) notes.push("advisory");
	if (expectedIncompatible) notes.push(`below floor ${resolution.floor}, expected incompatible`);
	else if (!resolution.inPeerRange) notes.push(`outside peer range ${resolution.peerRange}`);
	const via = lane.spec === resolution.version || lane.spec === lane.lane ? "" : ` (${lane.spec})`;
	return {
		lane: lane.lane,
		spec: lane.spec,
		version: resolution.version,
		advisory: lane.advisory,
		expectedIncompatible,
		inPeerRange: resolution.inPeerRange,
		label: `${lane.lane}${via} → ${resolution.version}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`,
	};
}

export type Step =
	| { readonly kind: "test"; readonly script: string; readonly argv: readonly string[] }
	| { readonly kind: "tsc"; readonly script: string; readonly argv: readonly string[] };

const SHELL_META = /["'`$|;<>&\\(){}*?]/;

/**
 * The commands a package script runs, with the probe added to `bun test` and `--listFiles` added to
 * `tsc`. Only `bun test …`, `tsc …` and `bun run <script>` joined by `&&` are understood; anything
 * else is refused, so no command runs unobserved.
 */
export function expandScript(
	scripts: Readonly<Record<string, string>>,
	name: string,
	probe: string,
	seen: ReadonlySet<string> = new Set(),
): Step[] {
	const body = scripts[name];
	if (body === undefined) fail(`script "${name}" is not defined`);
	if (seen.has(name)) fail(`script "${name}" calls itself`);
	const steps: Step[] = [];
	for (const segment of body.split("&&")) {
		const argv = segment.trim().split(/\s+/);
		if (argv.some((token) => SHELL_META.test(token)))
			fail(`script "${name}" uses shell syntax the compatibility run does not interpret: ${body}`);
		if (argv[0] === "bun" && argv[1] === "test") {
			steps.push({
				kind: "test",
				script: name,
				argv: ["bun", "test", "--preload", probe, ...argv.slice(2)],
			});
		} else if (argv[0] === "tsc") {
			steps.push({ kind: "tsc", script: name, argv: [...argv, "--listFiles"] });
		} else if (argv[0] === "bun" && argv[1] === "run" && argv.length === 3 && argv[2]) {
			steps.push(...expandScript(scripts, argv[2], probe, new Set([...seen, name])));
		} else {
			fail(
				`script "${name}" runs "${segment.trim()}", which the compatibility run does not interpret`,
			);
		}
	}
	return steps;
}

/**
 * The root of the `better-auth` package a file belongs to, if any: the nearest ancestor directory
 * whose `package.json` has a `name`, when that name is `better-auth`. Identified by manifest, not by
 * path shape, so a copy outside any `node_modules/better-auth` directory is still recognized.
 */
export function betterAuthRoot(
	path: string,
	names: Map<string, string | null> = new Map(),
): string | undefined {
	// `names` maps a directory to the Better Auth root it belongs to, or null for any other package.
	let directory = dirname(path);
	const visited: string[] = [];
	let found: string | null = null;
	for (;;) {
		const cached = names.get(directory);
		if (cached !== undefined) {
			found = cached;
			break;
		}
		visited.push(directory);
		const name = manifestName(directory);
		if (name !== undefined) {
			found = name === PACKAGE_NAME ? directory : null;
			break;
		}
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	// Every directory walked through belongs to the package that answered.
	for (const entry of visited) names.set(entry, found);
	return found ?? undefined;
}

function manifestName(directory: string): string | undefined {
	try {
		const name = readJson<{ name?: unknown }>(join(directory, "package.json")).name;
		return typeof name === "string" ? name : undefined;
	} catch {
		return undefined;
	}
}

/** The Better Auth roots among absolute paths `tsc --listFiles` printed. */
export function rootsFromListFiles(output: string): string[] {
	const roots = new Set<string>();
	const names = new Map<string, string | null>();
	for (const line of output.split("\n")) {
		const root = line.startsWith("/") ? betterAuthRoot(line.trim(), names) : undefined;
		if (root !== undefined) roots.add(root);
	}
	return [...roots];
}

export type Observation = { readonly root: string; readonly version: string | undefined };

export function versionAt(root: string): string | undefined {
	try {
		return readJson<{ version?: string }>(join(root, "package.json")).version;
	} catch {
		return undefined;
	}
}

/** Mismatches between what a step loaded and the requested install. Empty means verified. */
export function loadMismatches(
	observed: readonly Observation[],
	expected: { readonly root: string; readonly version: string },
): string[] {
	const expectedRoot = realpathSync(expected.root);
	const problems: string[] = [];
	for (const { root, version } of observed) {
		let real = root;
		try {
			real = realpathSync(root);
		} catch {
			// A root that no longer exists is reported by path.
		}
		if (real !== expectedRoot)
			problems.push(`loaded better-auth from ${real}, not the requested install ${expectedRoot}`);
		if (version !== expected.version)
			problems.push(
				`loaded better-auth ${version ?? "(unknown version)"} from ${real}, not ${expected.version}`,
			);
	}
	return problems;
}

export type ProbeReport = { readonly pid: number; readonly roots: Record<string, string | null> };

/** Reads and removes the probe reports one `bun test` process wrote. */
export function takeProbeReports(directory: string): ProbeReport[] {
	if (!existsSync(directory)) return [];
	const reports: ProbeReport[] = [];
	for (const file of readdirSync(directory).sort()) {
		const path = join(directory, file);
		reports.push(readJson<ProbeReport>(path));
		rmSync(path);
	}
	return reports;
}

export function parseTestCounts(output: string): {
	pass: number | undefined;
	fail: number | undefined;
	failures: string[];
} {
	const count = (word: string) => {
		const matches = [...output.matchAll(new RegExp(`^\\s*(\\d+) ${word}$`, "gm"))];
		const last = matches.at(-1)?.[1];
		return last === undefined ? undefined : Number(last);
	};
	const failures = [
		...new Set(
			[...output.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((match) => match[1] ?? ""),
		),
	];
	return { pass: count("pass"), fail: count("fail"), failures };
}

export type StepResult = {
	readonly package: string;
	readonly script: string;
	readonly command: string;
	readonly exitCode: number;
	readonly pass?: number;
	readonly fail?: number;
	readonly failures: readonly string[];
	/** What the step proves about the loaded Better Auth. */
	readonly loaded: string;
	readonly loadProblems: readonly string[];
};

export type CompatResult = {
	readonly resolution: Resolution;
	readonly lane: string | undefined;
	readonly advisory: boolean;
	readonly installed: string;
	readonly steps: readonly StepResult[];
	readonly restored: boolean;
	readonly restoreProblems: readonly string[];
	/** Run-level verification failures that belong to no single step. */
	readonly problems: readonly string[];
	readonly ok: boolean;
};

export type Runner = (
	argv: readonly string[],
	options: { readonly cwd: string; readonly env: Record<string, string | undefined> },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

/** `tsc --listFiles` output is captured, not echoed: it lists every file the compiler read. */
export function isListFiles(argv: readonly string[]): boolean {
	return argv.includes("--listFiles");
}

/** Runs a command, streaming its stderr live (and its stdout unless `quietStdout`) while capturing both. */
export function streamingRunner(quietStdout: (argv: readonly string[]) => boolean): Runner {
	return (argv, options) =>
		new Promise((resolvePromise, reject) => {
			const [command, ...args] = argv;
			const child = spawn(command ?? "", args, {
				cwd: options.cwd,
				env: options.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			const quiet = quietStdout(argv);
			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString();
				if (!quiet) process.stdout.write(chunk);
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
				process.stderr.write(chunk);
			});
			child.on("error", reject);
			child.on("close", (code, signal) =>
				resolvePromise({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr }),
			);
		});
}

export type Installer = (
	directory: string,
	version: string,
	runner: Runner,
) => Promise<{ root: string; lockText: string }>;

/** Installs exactly `better-auth@version` into `directory` with Bun, outside every workspace. */
export const bunInstaller: Installer = async (directory, version, runner) => {
	writeFileSync(
		join(directory, "package.json"),
		`${JSON.stringify({ name: "rolebook-better-auth-compat", private: true, dependencies: { [PACKAGE_NAME]: version } }, null, 2)}\n`,
	);
	const result = await runner(["bun", "install", "--ignore-scripts", "--save-text-lockfile"], {
		cwd: directory,
		env: { ...process.env },
	});
	if (result.exitCode !== 0)
		fail(`bun install better-auth@${version} failed (exit ${result.exitCode})`);
	return {
		root: join(directory, "node_modules", PACKAGE_NAME),
		lockText: readFileSync(join(directory, "bun.lock"), "utf8"),
	};
};

/** The integrity `bun.lock` recorded for the installed `better-auth` tarball. */
export function lockedIntegrity(lockText: string, version: string): string {
	const line = lockText
		.split("\n")
		.find((entry) =>
			entry.trimStart().startsWith(`"${PACKAGE_NAME}": ["${PACKAGE_NAME}@${version}"`),
		);
	const integrity = line === undefined ? undefined : /"(sha512-[^"]+)"\],?\s*$/.exec(line)?.[1];
	if (integrity === undefined)
		fail(`the isolated install recorded no integrity for better-auth@${version}`);
	return integrity;
}

export function fingerprint(paths: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const path of paths)
		out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
	return out;
}

type Link = { readonly path: string; readonly target: string };

/** Each workspace's `node_modules/better-auth` link, checked to be the installed pinned version. */
export function workspaceLinks(root: string, packages: readonly string[], pinned: string): Link[] {
	return packages.map((pkg) => {
		const path = join(root, pkg, "node_modules", PACKAGE_NAME);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(path);
		} catch {
			fail(`${pkg} has no node_modules/better-auth; run bun ci first`);
		}
		if (!stat.isSymbolicLink())
			fail(`${pkg}/node_modules/better-auth is not a link; run bun ci to restore the workspace`);
		const installed = versionAt(path);
		if (installed !== pinned)
			fail(
				`${pkg}/node_modules/better-auth is ${installed ?? "unreadable"}, not the locked ${pinned}; the workspace is not in its installed state (an interrupted run?). Run bun ci.`,
			);
		return { path, target: readlinkSync(path) };
	});
}

function pointLink(path: string, target: string): void {
	rmSync(path, { force: true });
	symlinkSync(target, path);
}

/** Puts every link back and reports any link it could not restore. */
export function restoreLinks(links: readonly Link[]): string[] {
	const problems: string[] = [];
	for (const link of links) {
		try {
			pointLink(link.path, link.target);
		} catch (error) {
			problems.push(`${link.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return problems;
}

export type CompatOptions = {
	readonly root: string;
	readonly spec: string;
	readonly lane?: string | undefined;
	readonly advisory?: boolean | undefined;
	readonly packages?: readonly string[] | undefined;
	readonly scripts?: readonly string[] | undefined;
	/**
	 * Workspaces whose tests must load Better Auth at runtime at least once, so an empty probe
	 * report cannot pass for them. Defaults to `packages/better-auth`.
	 */
	readonly mustLoadAtRuntime?: readonly string[] | undefined;
	readonly workDir?: string | undefined;
	readonly keep?: boolean | undefined;
	readonly registry?: string | undefined;
	readonly fetchImpl?: typeof fetch | undefined;
	readonly installer?: Installer | undefined;
	readonly runner?: Runner | undefined;
	readonly probe?: string | undefined;
	readonly env?: Record<string, string | undefined> | undefined;
	readonly log?: ((line: string) => void) | undefined;
	/** Called once the links point at the requested install; returns the restore for signal handlers. */
	readonly onSwapped?: ((restore: () => string[]) => void) | undefined;
};

/** Resolves a spec against the workspace's peer range and lockfile. */
export async function resolveForWorkspace(
	root: string,
	spec: string,
	options: {
		readonly packages?: readonly string[] | undefined;
		readonly registry?: string | undefined;
		readonly fetchImpl?: typeof fetch | undefined;
		readonly packument?: Packument | undefined;
	} = {},
): Promise<Resolution> {
	const packages = options.packages ?? DEFAULT_PACKAGES;
	const packument =
		options.packument ?? (await fetchPackument(options.registry, options.fetchImpl));
	return resolveSpec(spec, packument, {
		peerRange: declaredPeerRange(root, packages),
		pinned: lockedVersion(readFileSync(join(root, "bun.lock"), "utf8")),
	});
}

/** One compatibility run. Never leaves the workspace links swapped. */
export async function runCompat(options: CompatOptions): Promise<CompatResult> {
	const root = resolve(options.root);
	const packages = options.packages ?? DEFAULT_PACKAGES;
	const scripts = options.scripts ?? DEFAULT_SCRIPTS;
	const mustLoadAtRuntime = options.mustLoadAtRuntime ?? ["packages/better-auth"];
	const log = options.log ?? console.log;
	const runner = options.runner ?? streamingRunner(isListFiles);
	const installer = options.installer ?? bunInstaller;
	const probe = options.probe ?? PROBE_PATH;
	const env = options.env ?? { ...process.env };
	if (!env.ROLEBOOK_POSTGRES_TEST_URL)
		fail(
			"ROLEBOOK_POSTGRES_TEST_URL is not set; the PostgreSQL suites are part of the matrix and may not be skipped",
		);
	const resolution = await resolveForWorkspace(root, options.spec, {
		packages,
		registry: options.registry,
		fetchImpl: options.fetchImpl,
	});
	log(
		`Better Auth "${options.spec}" resolved to ${resolution.version} (${resolution.source}; peer range ${resolution.peerRange}: ${resolution.inPeerRange ? "inside" : "outside"})`,
	);
	const pinned = lockedVersion(readFileSync(join(root, "bun.lock"), "utf8"));
	const links = workspaceLinks(root, packages, pinned);
	const committed = [
		join(root, "bun.lock"),
		join(root, "package.json"),
		...packages.map((pkg) => join(root, pkg, "package.json")),
	];
	const before = fingerprint(committed);
	const ownsWorkDir = options.workDir === undefined;
	const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), "rolebook-better-auth-compat-"));
	mkdirSync(workDir, { recursive: true });
	const reportDir = join(workDir, "probe-reports");
	const installDir = join(workDir, "install");
	mkdirSync(installDir, { recursive: true });
	const steps: StepResult[] = [];
	const problems: string[] = [];
	let restoreProblems: string[] = [];
	let installedRoot = "";
	try {
		const installed = await installer(installDir, resolution.version, runner);
		installedRoot = realpathSync(installed.root);
		const installedVersion = versionAt(installedRoot);
		if (installedVersion !== resolution.version)
			fail(`the isolated install holds better-auth ${installedVersion}, not ${resolution.version}`);
		const integrity = lockedIntegrity(installed.lockText, resolution.version);
		if (integrity !== resolution.integrity)
			fail(
				`installed better-auth@${resolution.version} has integrity ${integrity}, but the registry published ${resolution.integrity}`,
			);
		log(`Installed better-auth@${resolution.version} at ${installedRoot} (${integrity})`);
		let swapped = false;
		const restore = () => {
			if (!swapped) return [];
			swapped = false;
			return restoreLinks(links);
		};
		try {
			// Marked first: a failure halfway through the loop still restores the links already moved.
			swapped = true;
			for (const link of links) pointLink(link.path, installedRoot);
			options.onSwapped?.(restore);
			for (const pkg of packages) {
				const directory = join(root, pkg);
				// Resolution from the workspace itself must already land on the requested install.
				const resolved = Bun.resolveSync(`${PACKAGE_NAME}/package.json`, directory);
				const staticProblems = loadMismatches(
					[{ root: dirname(resolved), version: versionAt(dirname(resolved)) }],
					{ root: installedRoot, version: resolution.version },
				);
				if (staticProblems.length > 0) fail(`${pkg}: ${staticProblems.join("; ")}`);
				const manifest = readJson<{ scripts?: Record<string, string> }>(
					join(directory, "package.json"),
				);
				const packageScripts = manifest.scripts ?? {};
				for (const script of scripts) {
					if (packageScripts[script] === undefined) continue;
					for (const step of expandScript(packageScripts, script, probe)) {
						steps.push(
							await runStep({
								pkg,
								directory,
								root,
								step,
								runner,
								env,
								reportDir,
								expected: { root: installedRoot, version: resolution.version },
								log,
							}),
						);
					}
				}
				const runtime = steps.filter(
					(step) => step.package === pkg && step.loaded.startsWith("runtime:"),
				);
				if (mustLoadAtRuntime.includes(pkg) && runtime.length === 0)
					problems.push(
						`${pkg}: no bun test process reported a loaded better-auth, so the runtime version is unverified`,
					);
			}
		} finally {
			restoreProblems = restore();
		}
	} finally {
		const after = fingerprint(committed);
		for (const path of committed)
			if (before[path] !== after[path]) restoreProblems.push(`${path} changed during the run`);
		// Reported here as well, because a run that throws never reaches the returned result.
		for (const problem of restoreProblems) console.error(`better-auth-compat: ${problem}`);
		if (ownsWorkDir && !options.keep) rmSync(workDir, { recursive: true, force: true });
	}
	const ok =
		restoreProblems.length === 0 &&
		problems.length === 0 &&
		steps.length > 0 &&
		steps.every((step) => step.exitCode === 0 && step.loadProblems.length === 0);
	return {
		resolution,
		lane: options.lane,
		advisory: options.advisory ?? false,
		installed: installedRoot,
		steps,
		restored: restoreProblems.length === 0,
		restoreProblems,
		problems,
		ok,
	};
}

async function runStep(input: {
	pkg: string;
	directory: string;
	root: string;
	step: Step;
	runner: Runner;
	env: Record<string, string | undefined>;
	reportDir: string;
	expected: { root: string; version: string };
	log: (line: string) => void;
}): Promise<StepResult> {
	const { pkg, directory, root, step, runner, reportDir, expected, log } = input;
	const command = step.argv.join(" ");
	log(`\n▶ ${pkg}: ${step.script}: ${command}`);
	rmSync(reportDir, { recursive: true, force: true });
	mkdirSync(reportDir, { recursive: true });
	const bin = [join(directory, "node_modules", ".bin"), join(root, "node_modules", ".bin")];
	const env = {
		...input.env,
		PATH: [...bin, input.env.PATH ?? ""].join(delimiter),
		ROLEBOOK_REQUIRE_POSTGRES: "1",
		[REPORT_DIR_ENV]: reportDir,
	};
	const result = await runner(step.argv, { cwd: directory, env });
	const loadProblems: string[] = [];
	let loaded: string;
	let counts: ReturnType<typeof parseTestCounts> = {
		pass: undefined,
		fail: undefined,
		failures: [],
	};
	if (step.kind === "test") {
		counts = parseTestCounts(`${result.stdout}\n${result.stderr}`);
		const reports = takeProbeReports(reportDir);
		if (reports.length !== 1) {
			loadProblems.push(
				`expected one probe report from this bun test process, found ${reports.length}; the loaded Better Auth cannot be verified`,
			);
			loaded = "unverified";
		} else {
			const observed = Object.entries(reports[0]?.roots ?? {}).map(([path, version]) => ({
				root: path,
				version: version ?? undefined,
			}));
			loadProblems.push(...loadMismatches(observed, expected));
			loaded =
				observed.length === 0
					? "no better-auth module loaded at runtime"
					: `runtime: ${observed.map((entry) => `${entry.version}`).join(", ")}`;
		}
	} else {
		const roots = rootsFromListFiles(result.stdout);
		const observed = roots.map((path) => ({ root: path, version: versionAt(path) }));
		loadProblems.push(...loadMismatches(observed, expected));
		if (observed.length === 0) {
			loadProblems.push("tsc read no better-auth declarations; the typed coupling was not checked");
			loaded = "unverified";
		} else {
			loaded = `types: ${observed.map((entry) => `${entry.version}`).join(", ")}`;
		}
		// The file list stays out of the log; compiler diagnostics do not.
		const diagnostics = result.stdout
			.split("\n")
			.filter((line) => line.trim() !== "" && !line.startsWith("/"))
			.join("\n");
		if (diagnostics !== "") log(diagnostics);
	}
	for (const problem of loadProblems) log(`✗ ${problem}`);
	return {
		package: pkg,
		script: step.script,
		command,
		exitCode: result.exitCode,
		...(counts.pass === undefined ? {} : { pass: counts.pass }),
		...(counts.fail === undefined ? {} : { fail: counts.fail }),
		failures: counts.failures,
		loaded,
		loadProblems,
	};
}

/** A Markdown summary for `$GITHUB_STEP_SUMMARY` and the terminal. */
export function summaryMarkdown(result: CompatResult): string {
	const { resolution } = result;
	const verdict = result.ok ? "PASS" : result.advisory ? "FAIL (advisory)" : "FAIL";
	const lines = [
		`### Better Auth ${resolution.version}${result.lane ? ` (lane ${result.lane})` : ""}: ${verdict}`,
		"",
		`- Requested: \`${resolution.spec}\` (${resolution.source}), resolved to **${resolution.version}**`,
		`- Peer range \`${resolution.peerRange}\`: ${resolution.inPeerRange ? "inside" : "outside"}${resolution.belowFloor ? `; below the floor ${resolution.floor}, expected incompatible` : ""}`,
	];
	if (result.advisory) lines.push("- Advisory lane: its result does not fail the workflow");
	for (const problem of result.problems) lines.push(`- ✗ ${problem}`);
	lines.push(
		`- Workspace restored: ${result.restored ? "yes" : `NO: ${result.restoreProblems.join("; ")}`}`,
		"",
		"| Package | Script | Exit | Pass | Fail | Better Auth loaded |",
		"| --- | --- | --- | --- | --- | --- |",
	);
	for (const step of result.steps) {
		const loaded =
			step.loadProblems.length > 0 ? `✗ ${step.loadProblems.join("; ")}` : `✓ ${step.loaded}`;
		lines.push(
			`| ${step.package} | ${step.script} | ${step.exitCode} | ${step.pass ?? "-"} | ${step.fail ?? "-"} | ${loaded} |`,
		);
	}
	const failures = result.steps.flatMap((step) =>
		step.failures.map((name) => `${step.package}: ${name}`),
	);
	if (failures.length > 0) {
		lines.push("", "Failed tests:", "");
		for (const name of failures.slice(0, 50)) lines.push(`- ${name}`);
		if (failures.length > 50) lines.push(`- … and ${failures.length - 50} more`);
	}
	return `${lines.join("\n")}\n`;
}

export function parseRunArgs(argv: readonly string[]): {
	spec: string;
	lane?: string | undefined;
	advisory: boolean;
	workDir?: string | undefined;
	keep: boolean;
	summaryFile?: string | undefined;
	registry?: string | undefined;
} {
	let spec: string | undefined;
	const parsed: ReturnType<typeof parseRunArgs> = { spec: "", advisory: false, keep: false };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		const value = () => {
			const next = argv[++index];
			if (next === undefined || next.startsWith("--")) fail(`${arg} needs a value`);
			return next;
		};
		if (arg === "--lane") parsed.lane = value();
		else if (arg === "--advisory") parsed.advisory = true;
		else if (arg === "--work-dir") parsed.workDir = value();
		else if (arg === "--keep") parsed.keep = true;
		else if (arg === "--summary-file") parsed.summaryFile = value();
		else if (arg === "--registry") parsed.registry = value();
		else if (arg?.startsWith("--")) fail(`unknown option ${arg}`);
		else if (spec === undefined) spec = arg;
		else fail(`unexpected argument ${arg}`);
	}
	if (spec === undefined) fail("a version, dist-tag, floor or pinned is required");
	return { ...parsed, spec };
}

/** The identifier a probe report file gets; exported for the probe. */
export function reportFileName(pid: number): string {
	return `${pid}-${randomUUID()}.json`;
}
