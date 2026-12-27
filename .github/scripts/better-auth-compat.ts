/**
 * Better Auth compatibility matrix (ROLEBOOK-142). Runs the `@rolebook/better-auth` and
 * `@rolebook/sharing-better-auth` checks against one exact Better Auth release without editing a
 * manifest or `bun.lock`:
 *
 * 1. resolve the requested version or dist-tag to an exact published version;
 * 2. install exactly that version into a fresh private directory outside the checkout, then check
 *    the installed `better-auth` directory byte for byte against the registry tarball whose SHA-512
 *    matches the published integrity;
 *    Then link the workspace's own copy of each optional peer the suites load through Better Auth
 *    (`drizzle-orm`) into that install, so one instance of it is loaded;
 * 3. point each package's `node_modules/better-auth` link at that install (with a marker file in
 *    the workspace `node_modules` while they are moved), run every required package script, and
 *    restore and re-verify the links on success, failure and interruption;
 * 4. prove what each cell checked: every `bun test` process gets a preload probe that reports the
 *    Better Auth package roots in its module cache (matched to the spawned PID) and must execute at
 *    least one test, and every `tsc` lists the declaration files it read. A root other than the
 *    requested install, a version other than the requested one, a missing report, a cell that ran no
 *    test, a flag that skips checking, or a missing script fails the run.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	type Dirent,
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
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path";

export const PACKAGE_NAME = "better-auth";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
/**
 * The workspaces whose checks run, in order. The first one's peer range governs the matrix: it
 * defines `floor` and "inside the peer range".
 */
export const DEFAULT_PACKAGES: readonly string[] = [
	"packages/better-auth",
	"packages/sharing-better-auth",
];
/** The package scripts every workspace must define; each one runs. */
export const DEFAULT_SCRIPTS: readonly string[] = ["typecheck", "typecheck:tests", "test"];
/** Workspaces whose every `bun test` cell must load Better Auth at runtime. */
export const DEFAULT_MUST_LOAD_AT_RUNTIME: readonly string[] = ["packages/better-auth"];
/**
 * Optional peers of Better Auth that the checked suites load through it. Its Drizzle adapter
 * imports `drizzle-orm` when it loads, and `packages/better-auth` tests import that adapter. A
 * `bun install` of Better Auth alone leaves optional peers out, and modules loaded from the
 * isolated install resolve their imports there, so each of these is linked into the isolated
 * install from the workspace: the very copy the workspaces resolve, one instance at runtime.
 */
export const DEFAULT_SHARED_PEERS: readonly string[] = ["drizzle-orm"];
export const PROBE_PATH = join(import.meta.dir, "better-auth-compat-probe.ts");
export const REPORT_DIR_ENV = "ROLEBOOK_BETTER_AUTH_COMPAT_REPORT_DIR";
/** Present in the workspace `node_modules` while a run has the links moved. */
export const MARKER_NAME = ".rolebook-better-auth-compat.json";

/** `tsc` flags that skip or replace type checking. tsc options are case-insensitive. */
const TSC_FORBIDDEN = new Set(
	[
		"--listFilesOnly",
		"--noCheck",
		"--showConfig",
		"--build",
		"-b",
		"--watch",
		"-w",
		"--help",
		"-h",
		"-?",
		"--all",
		"--version",
		"-v",
		"--init",
	].map((flag) => flag.toLowerCase()),
);
/** `bun test` flags that narrow which tests run, or run only a subset of the files. */
const TEST_FORBIDDEN = new Set([
	"--only",
	"-t",
	"--test-name-pattern",
	"--shard",
	"--changed",
	"--path-ignore-patterns",
]);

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
	readonly tarball: string;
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

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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
	signal?: AbortSignal,
): Promise<Packument> {
	const url = `${registry.replace(/\/+$/, "")}/${PACKAGE_NAME}`;
	const response = await fetchImpl(url, {
		headers: { accept: "application/vnd.npm.install-v1+json" },
		...(signal === undefined ? {} : { signal }),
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
	// A registry answer reaches a package.json and a job label only as an exact version.
	if (!EXACT_VERSION.test(version))
		fail(`"${spec}" resolved to "${version}", which is not an exact version`);
	const dist = packument.versions[version]?.dist;
	if (packument.versions[version] === undefined)
		fail(`better-auth@${version} (from "${spec}") is not published`);
	if (!dist?.integrity) fail(`better-auth@${version} has no published integrity`);
	if (!dist.tarball) fail(`better-auth@${version} has no published tarball`);
	return {
		spec,
		version,
		source,
		integrity: dist.integrity,
		tarball: dist.tarball,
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
	/** The exact version, or "" when the lane could not be resolved. */
	readonly version: string;
	readonly advisory: boolean;
	readonly expectedIncompatible: boolean;
	readonly inPeerRange: boolean;
	readonly label: string;
	/** Why the lane could not be resolved, or "" when it was. */
	readonly error: string;
	/** The lane's line for a Markdown summary. */
	readonly summary: string;
	/** The `::error::` message of an unresolved lane, escaped; "" when it was resolved. */
	readonly annotation: string;
};

/**
 * One GitHub Actions matrix entry, carrying its exact version and its label. A lane that must be a
 * prerelease is refused when it is not one, and flagged when it orders below `latest`.
 */
export function matrixEntry(lane: Lane, resolution: Resolution, latest?: string): MatrixEntry {
	if (lane.requirePrerelease && !resolution.prerelease)
		fail(
			`lane "${lane.lane}" must resolve to a prerelease, but "${lane.spec}" is ${resolution.version}`,
		);
	const expectedIncompatible = resolution.belowFloor;
	const notes: string[] = [];
	if (lane.advisory) notes.push("advisory");
	if (expectedIncompatible) notes.push(`below floor ${resolution.floor}, expected incompatible`);
	else if (!resolution.inPeerRange) notes.push(`outside peer range ${resolution.peerRange}`);
	// A malformed `latest` only drops this diagnostic; it never unresolves the lane.
	if (
		lane.requirePrerelease &&
		latest !== undefined &&
		EXACT_VERSION.test(latest) &&
		Bun.semver.order(resolution.version, latest) < 0
	)
		notes.push(`stale prerelease, older than latest ${latest}`);
	const via =
		lane.spec === resolution.version || lane.spec === lane.lane ? "" : ` (${display(lane.spec)})`;
	const label = `${lane.lane}${via} → ${resolution.version}${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`;
	return {
		lane: lane.lane,
		spec: display(lane.spec),
		version: resolution.version,
		advisory: lane.advisory,
		expectedIncompatible,
		inPeerRange: resolution.inPeerRange,
		label,
		error: "",
		summary: `- ${markdownText(label)}`,
		annotation: "",
	};
}

/** A bounded single-line display value for text that may come from a repository variable. */
export function display(text: string, max = 60): string {
	// Control characters and runs of whitespace become one space.
	const line = [...text]
		.map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char))
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Escapes text for a Markdown line. */
export function markdownText(text: string): string {
	return text.replace(/[\\`*_[\]<>|#~!{}()]/g, (char) => `\\${char}`);
}

/** Escapes text for a GitHub Actions workflow command such as `::error::`. */
export function annotationText(text: string): string {
	return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** A lane that could not be resolved: its own failing matrix entry, with the reason. */
export function unresolvedEntry(lane: Lane, reason: string): MatrixEntry {
	const short = display(display(reason, 1000).replace(/^better-auth compat: /, ""), 160);
	const spec = display(lane.spec);
	const label = `${lane.lane} (${spec}) → unresolved${lane.advisory ? "; advisory" : ""}`;
	return {
		lane: lane.lane,
		spec,
		version: "",
		advisory: lane.advisory,
		expectedIncompatible: false,
		inPeerRange: false,
		label,
		error: short,
		summary: `- ${markdownText(label)}: ${markdownText(short)}`,
		annotation: annotationText(`lane ${lane.lane} (${spec}) could not be resolved: ${short}`),
	};
}

/**
 * Resolves each lane on its own: a lane that cannot be resolved becomes a failing entry and the
 * other lanes still run.
 */
export function resolveLanes(
	lanes: readonly Lane[],
	packument: Packument | Error,
	context: { readonly peerRange: string; readonly pinned: string } | Error,
): MatrixEntry[] {
	return lanes.map((lane) => {
		try {
			if (packument instanceof Error) throw packument;
			if (context instanceof Error) throw context;
			return matrixEntry(
				lane,
				resolveSpec(lane.spec, packument, context),
				packument["dist-tags"].latest,
			);
		} catch (error) {
			return unresolvedEntry(lane, messageOf(error));
		}
	});
}

export type Step =
	| { readonly kind: "test"; readonly script: string; readonly argv: readonly string[] }
	| { readonly kind: "tsc"; readonly script: string; readonly argv: readonly string[] };

const SHELL_META = /["'`$|;<>&\\(){}*?]/;

/**
 * The commands a package script runs, with the probe added to `bun test` and `--listFiles` added to
 * `tsc`. Only `bun test …`, `tsc …` and `bun run <script>` joined by `&&` are understood, and flags
 * that skip type checking or narrow the tests are refused, so no command runs unobserved. `bun` is
 * the Bun running this script.
 */
export function expandScript(
	scripts: Readonly<Record<string, string>>,
	name: string,
	probe: string,
	bun: string = process.execPath,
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
		const flags = argv.map((token) => (token.split("=")[0] ?? "").toLowerCase());
		if (argv[0] === "bun" && argv[1] === "test") {
			const narrowing = flags.find((flag) => TEST_FORBIDDEN.has(flag));
			if (narrowing) fail(`script "${name}" narrows the tests with ${narrowing}`);
			steps.push({
				kind: "test",
				script: name,
				argv: [bun, "test", "--preload", probe, ...argv.slice(2)],
			});
		} else if (argv[0] === "tsc") {
			const bypass = flags.find((flag) => TSC_FORBIDDEN.has(flag));
			if (bypass) fail(`script "${name}" passes ${bypass}, which skips type checking`);
			// An explicit --noCheck false overrides a noCheck inherited from a tsconfig.
			steps.push({
				kind: "tsc",
				script: name,
				argv: [...argv, "--noCheck", "false", "--listFiles"],
			});
		} else if (argv[0] === "bun" && argv[1] === "run" && argv.length === 3 && argv[2]) {
			steps.push(...expandScript(scripts, argv[2], probe, bun, new Set([...seen, name])));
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

/** Parses one probe report, refusing anything but `{ pid, roots }` of the expected types. */
export function parseProbeReport(text: string): ProbeReport {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		fail("a probe report is not JSON");
	}
	const report = value as { pid?: unknown; roots?: unknown };
	const shape =
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.keys(value).sort().join(",") === "pid,roots" &&
		Number.isSafeInteger(report.pid) &&
		(report.pid as number) > 0 &&
		typeof report.roots === "object" &&
		report.roots !== null &&
		!Array.isArray(report.roots) &&
		Object.entries(report.roots).every(
			([path, version]) =>
				path.startsWith("/") && (version === null || typeof version === "string"),
		);
	if (!shape) fail(`a probe report does not have the expected shape: ${text.slice(0, 200)}`);
	return report as ProbeReport;
}

/** Reads the probe reports written into one step's private report directory. */
export function readProbeReports(directory: string): ProbeReport[] {
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.sort()
		.map((file) => parseProbeReport(readFileSync(join(directory, file), "utf8")));
}

/** ANSI escape sequences (colours), built without a control character in a regex literal. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

export function parseTestCounts(output: string): {
	pass: number | undefined;
	fail: number | undefined;
	failures: string[];
} {
	output = output.replace(ANSI, "");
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
	/** Verification failures of this cell: what it loaded, and whether it checked anything. */
	readonly problems: readonly string[];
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

export type RunOptions = {
	readonly cwd: string;
	readonly env: Record<string, string | undefined>;
	readonly signal?: AbortSignal | undefined;
};

export type RunResult = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly pid: number | undefined;
};

export type Runner = (argv: readonly string[], options: RunOptions) => Promise<RunResult>;

/** `tsc --listFiles` output is captured, not echoed: it lists every file the compiler read. */
export function isListFiles(argv: readonly string[]): boolean {
	return argv.includes("--listFiles");
}

/**
 * Runs a command, streaming its stderr live (and its stdout unless `quietStdout`) while capturing
 * both. When `signal` aborts, the child gets SIGTERM, then SIGKILL if it is still running after
 * `killAfterMs`; the promise settles only once it has exited.
 */
export function streamingRunner(
	quietStdout: (argv: readonly string[]) => boolean,
	killAfterMs = 10_000,
): Runner {
	return (argv, options) =>
		new Promise((resolvePromise, reject) => {
			const [command, ...args] = argv;
			const child: ChildProcess = spawn(command ?? "", args, {
				cwd: options.cwd,
				env: options.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			const quiet = quietStdout(argv);
			let escalation: ReturnType<typeof setTimeout> | undefined;
			const stop = () => {
				child.kill("SIGTERM");
				escalation = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
			};
			options.signal?.addEventListener("abort", stop, { once: true });
			if (options.signal?.aborted) stop();
			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += chunk.toString();
				if (!quiet) process.stdout.write(chunk);
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
				process.stderr.write(chunk);
			});
			child.on("error", reject);
			child.on("close", (code, signal) => {
				options.signal?.removeEventListener("abort", stop);
				clearTimeout(escalation);
				resolvePromise({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr, pid: child.pid });
			});
		});
}

export type Installer = (
	directory: string,
	version: string,
	runner: Runner,
	options: { readonly registry: string; readonly signal?: AbortSignal | undefined },
) => Promise<{ root: string; lockText: string }>;

/** Installs exactly `better-auth@version` into `directory` with this Bun, from `registry`. */
export const bunInstaller: Installer = async (directory, version, runner, options) => {
	writeFileSync(
		join(directory, "package.json"),
		`${JSON.stringify({ name: "rolebook-better-auth-compat", private: true, dependencies: { [PACKAGE_NAME]: version } }, null, 2)}\n`,
	);
	const argv = [
		process.execPath,
		"install",
		"--ignore-scripts",
		"--save-text-lockfile",
		"--registry",
		options.registry,
	];
	const result = await runner(argv, {
		cwd: directory,
		env: { ...process.env },
		signal: options.signal,
	});
	options.signal?.throwIfAborted();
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

/** The `sha512-…` integrity of some bytes, in the registry's format. */
export function sha512Integrity(bytes: Uint8Array): string {
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** Regular files under `directory`; any other entry (a symlink, a device) is refused, not followed. */
function filesUnder(directory: string): string[] {
	const out: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = join(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.isFile()) out.push(relative(directory, path));
			else fail(`${path} is not a regular file or directory`);
		}
	};
	walk(directory);
	return out.sort();
}

/**
 * Downloads the published tarball, checks its SHA-512 against the published integrity, and checks
 * that the installed `better-auth` directory holds exactly the tarball's files, byte for byte. The
 * comparison is with the installed bytes, so it holds whatever Bun's cache supplied them.
 */
export async function verifyInstalledTarball(
	installedRoot: string,
	resolution: Pick<Resolution, "version" | "integrity" | "tarball">,
	scratch: string,
	fetchImpl: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<void> {
	const response = await fetchImpl(resolution.tarball, signal === undefined ? {} : { signal });
	if (!response.ok) fail(`GET ${resolution.tarball} answered HTTP ${response.status}`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	const published = resolution.integrity.split(/\s+/).find((entry) => entry.startsWith("sha512-"));
	if (published === undefined)
		fail(`better-auth@${resolution.version} publishes no sha512 integrity`);
	const actual = sha512Integrity(bytes);
	if (actual !== published)
		fail(`the downloaded tarball has integrity ${actual}, but the registry published ${published}`);
	const extract = join(scratch, "tarball");
	mkdirSync(extract, { recursive: true });
	const archive = join(scratch, "better-auth.tgz");
	writeFileSync(archive, bytes);
	const untar = spawnSync("tar", ["-xzf", archive, "-C", extract], { encoding: "utf8" });
	if (untar.status !== 0) fail(`could not extract ${resolution.tarball}: ${untar.stderr}`);
	const packed = join(extract, "package");
	const expected = filesUnder(packed);
	const installed = filesUnder(installedRoot);
	const expectedSet = new Set(expected);
	const installedSet = new Set(installed);
	const differences = [
		...expected.filter((file) => !installedSet.has(file)).map((file) => `missing ${file}`),
		...installed.filter((file) => !expectedSet.has(file)).map((file) => `extra ${file}`),
		...expected
			.filter((file) => installedSet.has(file))
			.filter(
				(file) => !readFileSync(join(packed, file)).equals(readFileSync(join(installedRoot, file))),
			)
			.map((file) => `changed ${file}`),
	];
	if (differences.length > 0)
		fail(
			`the installed better-auth@${resolution.version} differs from its published tarball: ${differences.slice(0, 5).join(", ")}`,
		);
}

export function fingerprint(paths: readonly string[]): Record<string, string> {
	const out: Record<string, string> = {};
	for (const path of paths)
		out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
	return out;
}

/**
 * The real absolute path of a work directory base, refused when it lies inside the checkout or
 * under any directory that holds a workspace root, where a `bun install` could join that workspace.
 * Nothing is written before this check.
 */
export function safeWorkBase(base: string, root: string): string {
	let existing = resolve(base);
	const rest: string[] = [];
	while (!existsSync(existing)) {
		rest.unshift(basename(existing));
		existing = dirname(existing);
	}
	const real = join(realpathSync(existing), ...rest);
	const checkout = realpathSync(root);
	if (real === checkout || real.startsWith(`${checkout}${sep}`))
		fail(`the work directory ${real} is inside the checkout ${checkout}; choose one outside it`);
	for (let directory = real; ; directory = dirname(directory)) {
		const manifest = join(directory, "package.json");
		if (
			existsSync(manifest) &&
			readJson<{ workspaces?: unknown }>(manifest).workspaces !== undefined
		)
			fail(`the work directory ${real} is inside the workspace root ${directory}`);
		if (dirname(directory) === directory) break;
	}
	return real;
}

type Link = { readonly path: string; readonly target: string };

/**
 * Why a workspace's `node_modules/better-auth` is not in its installed state, if it is not: it must
 * be a link whose real path is inside the workspace's own `node_modules` and whose version is the
 * locked one. A temporary install of the locked version elsewhere is refused.
 */
export function linkProblem(root: string, pkg: string, pinned: string): string | undefined {
	const path = join(root, pkg, "node_modules", PACKAGE_NAME);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(path);
	} catch {
		return `${pkg} has no node_modules/better-auth`;
	}
	if (!stat.isSymbolicLink()) return `${pkg}/node_modules/better-auth is not a link`;
	let real: string;
	try {
		real = realpathSync(path);
	} catch {
		return `${pkg}/node_modules/better-auth is a dangling link to ${readlinkSync(path)}`;
	}
	const store = `${realpathSync(join(root, "node_modules"))}${sep}`;
	if (!real.startsWith(store))
		return `${pkg}/node_modules/better-auth resolves to ${real}, outside the workspace install ${store}`;
	const installed = versionAt(real);
	if (installed !== pinned)
		return `${pkg}/node_modules/better-auth is ${installed ?? "unreadable"}, not the locked ${pinned}`;
	return undefined;
}

/** Each workspace's link, refused unless every one is in its installed state. */
export function workspaceLinks(root: string, packages: readonly string[], pinned: string): Link[] {
	return packages.map((pkg) => {
		const problem = linkProblem(root, pkg, pinned);
		if (problem !== undefined)
			fail(`${problem}; the workspace is not in its installed state. Run bun ci.`);
		const path = join(root, pkg, "node_modules", PACKAGE_NAME);
		return { path, target: readlinkSync(path) };
	});
}

export type SharedPeer = {
	readonly peer: string;
	readonly target: string;
	readonly version: string;
};

/**
 * The workspace's installed copy of `peer` that the run's workspaces resolve, looked up the way the
 * module resolver does: the nearest `node_modules/<peer>` from each workspace up to the checkout
 * root. Refused unless exactly one real copy is found, inside the workspace's own `node_modules`,
 * with a `package.json` named `peer`.
 */
export function workspacePeer(root: string, packages: readonly string[], peer: string): SharedPeer {
	const found = new Set<string>();
	for (const pkg of packages) {
		for (let directory = join(root, pkg); ; directory = dirname(directory)) {
			const candidate = join(directory, "node_modules", peer);
			if (existsSync(candidate)) {
				found.add(realpathSync(candidate));
				break;
			}
			if (directory === root || dirname(directory) === directory) break;
		}
	}
	if (found.size === 0)
		fail(
			`no workspace in this run resolves ${peer}, which its suites load through Better Auth; run bun ci`,
		);
	if (found.size > 1)
		fail(
			`the workspaces resolve different copies of ${peer} (${[...found].join(", ")}); the run shares exactly one with Better Auth`,
		);
	const [target = ""] = found;
	const store = `${realpathSync(join(root, "node_modules"))}${sep}`;
	if (!target.startsWith(store))
		fail(`${peer} resolves to ${target}, outside the workspace install ${store}`);
	if (manifestName(target) !== peer) fail(`${target} is not the ${peer} package`);
	const version = versionAt(target);
	if (version === undefined) fail(`${target} has no version`);
	return { peer, target, version };
}

/**
 * Links each shared peer into the isolated install's top-level `node_modules`, where every module
 * of the install resolves it, whatever layout Bun chose. An entry already there is refused, not
 * replaced: the run never loads a second copy beside the workspace's.
 */
export function linkSharedPeers(installDir: string, peers: readonly SharedPeer[]): void {
	for (const { peer, target } of peers) {
		const path = join(installDir, "node_modules", peer);
		let present = true;
		try {
			lstatSync(path);
		} catch {
			present = false;
		}
		if (present)
			fail(
				`the isolated install already holds ${peer} at ${path}; the run shares the workspace's copy and will not load a second one`,
			);
		mkdirSync(dirname(path), { recursive: true });
		symlinkSync(target, path);
	}
}

/**
 * Why the isolated install cannot share `peers`, read from the install itself before anything is
 * linked. Every real directory under the install is walked, whatever layout or store Bun chose, to
 * find every `node_modules` directory; the entries of one (and of its `@scope` directories) are
 * the installed package roots, the only places a bare import resolves to. A `package.json`
 * anywhere else, a fixture a package ships for one, is not a package root and is not read. Refused:
 * a copy of the peer, a root named like it in `node_modules` or in its manifest (so an aliased copy
 * counts), which a module beside it would load instead of the workspace's; a root whose
 * `peerDependencies` range for the peer excludes the workspace's version, judged by npm's range
 * rules (`semver`, loaded here so that only a run needs it), under which space-separated
 * comparators must all hold; a link whose real path leaves the install (Bun's global virtual store
 * outside it, for one), where modules resolve imports from that path and would not find the linked
 * peer; and anything the walk could not inspect. A link that stays inside the install is not
 * followed, its target being walked in place, but the manifest of a package root reached through
 * one is read at its real path, once.
 */
export function sharedPeerProblems(installDir: string, peers: readonly SharedPeer[]): string[] {
	const { satisfies } = createRequire(import.meta.url)("semver") as typeof import("semver");
	const problems: string[] = [];
	const inside = `${realpathSync(installDir)}${sep}`;
	const isPeer = (name: unknown): name is string =>
		typeof name === "string" && peers.some(({ peer }) => peer === name);
	const held = (name: string, path: string): void => {
		problems.push(
			`the isolated install already holds ${name} at ${path}; the run shares the workspace's copy and will not load a second one`,
		);
	};
	const unread = (path: string, error: unknown): void => {
		problems.push(`${path} in the isolated install could not be inspected: ${messageOf(error)}`);
	};
	const missing = (error: unknown): boolean =>
		typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
	/** The manifest of the package root `directory`, named `name` by its place in `node_modules`. */
	const inspected = new Set<string>();
	const inspectRoot = (directory: string, name: string): void => {
		if (inspected.has(directory)) return;
		inspected.add(directory);
		const path = join(directory, "package.json");
		let manifest: unknown;
		try {
			manifest = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			if (!missing(error)) unread(path, error);
			return;
		}
		if (typeof manifest !== "object" || manifest === null) return;
		const { name: declaredName, peerDependencies: declared } = manifest as Record<string, unknown>;
		if (declaredName !== name && isPeer(declaredName)) held(declaredName, directory);
		if (typeof declared !== "object" || declared === null) return;
		for (const { peer, version } of peers) {
			if (!Object.hasOwn(declared, peer)) continue;
			const range = (declared as Record<string, unknown>)[peer];
			if (typeof range !== "string" || !satisfies(version, range))
				problems.push(
					`${name} at ${directory} declares ${peer} "${String(range)}", which excludes the workspace's ${peer}@${version}; this pairing is not one it supports`,
				);
		}
	};
	const walk = (directory: string): void => {
		let entries: Dirent[];
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch (error) {
			unread(directory, error);
			return;
		}
		const scope = basename(directory).startsWith("@") ? basename(directory) : undefined;
		const modules = scope === undefined ? directory : dirname(directory);
		const roots = basename(modules) === "node_modules";
		for (const entry of entries) {
			const path = join(directory, entry.name);
			const name = scope === undefined ? entry.name : `${scope}/${entry.name}`;
			// A `node_modules/<peer>` entry of any kind, a dangling link included, is a copy.
			if (roots && isPeer(name)) held(name, path);
			if (entry.isSymbolicLink()) {
				let real: string | undefined;
				try {
					real = realpathSync(path);
				} catch (error) {
					if (!missing(error)) unread(path, error);
					continue;
				}
				if (!`${real}${sep}`.startsWith(inside))
					problems.push(
						`${path} links out of the isolated install to ${real}; modules there resolve imports from that path and would not find the shared peer`,
					);
				// A package root linked to a directory the walk reaches by another path, or by none
				// that makes it a root: its manifest is read where it really is.
				else if (roots && !entry.name.startsWith("@") && !entry.name.startsWith("."))
					inspectRoot(real, name);
			} else if (entry.isDirectory()) {
				if (roots && !entry.name.startsWith("@") && !entry.name.startsWith("."))
					inspectRoot(path, name);
				walk(path);
			}
		}
	};
	walk(realpathSync(installDir));
	return problems;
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
			problems.push(`${link.path}: ${messageOf(error)}`);
		}
	}
	return problems;
}

export function markerPath(root: string): string {
	return join(root, "node_modules", MARKER_NAME);
}

/**
 * Why the links are not back where `links` recorded them: each one must point at exactly its saved
 * target and be in its installed state.
 */
export function linkMismatches(
	root: string,
	packages: readonly string[],
	pinned: string,
	links: readonly Link[],
): string[] {
	const problems = packages.flatMap((pkg) => linkProblem(root, pkg, pinned) ?? []);
	for (const link of links) {
		let target: string | undefined;
		try {
			target = readlinkSync(link.path);
		} catch {
			// Reported by linkProblem.
		}
		if (target !== undefined && target !== link.target)
			problems.push(`${link.path} points at ${target}, not its saved target ${link.target}`);
	}
	return problems;
}

/** Restores the links and verifies them. Returns what is still wrong. */
export function restoreWorkspace(
	root: string,
	packages: readonly string[],
	pinned: string,
	links: readonly Link[],
): string[] {
	return [...restoreLinks(links), ...linkMismatches(root, packages, pinned, links)];
}

/** Whether a process with this PID is running (a process of another user counts). */
export function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

type Marker = { readonly pid: number; readonly links: readonly Link[] };

/**
 * Takes the marker as an exclusive lock: created atomically, refused when it exists. It records this
 * process and the original links.
 */
export function acquireMarker(root: string, links: readonly Link[]): void {
	const marker: Marker = { pid: process.pid, links };
	try {
		writeFileSync(markerPath(root), `${JSON.stringify(marker, null, 2)}\n`, { flag: "wx" });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		fail(
			`${markerPath(root)} exists: another run is active or an earlier run did not finish restoring the workspace. Run "bun run compat:better-auth -- recover".`,
		);
	}
}

/** Removes the marker if this process owns it. */
function releaseMarker(root: string): void {
	const marker = readJson<Partial<Marker>>(markerPath(root));
	if (marker.pid !== process.pid)
		fail(`${markerPath(root)} belongs to PID ${String(marker.pid)}, not this run; it was kept`);
	rmSync(markerPath(root));
}

/**
 * After a killed run: verifies the links, and with a marker left behind puts back the links it
 * records. Refused while the recorded run is alive. The permitted link paths come from the checkout,
 * never from the marker, and the whole record is validated before anything is written; when the
 * links already verify, the stale marker is only removed.
 */
export function recoverWorkspace(
	root: string,
	packages: readonly string[] = DEFAULT_PACKAGES,
	isAlive: (pid: number) => boolean = pidAlive,
): string[] {
	const marker = markerPath(root);
	const pinned = lockedVersion(readFileSync(join(root, "bun.lock"), "utf8"));
	const current = packages.flatMap((pkg) => linkProblem(root, pkg, pinned) ?? []);
	if (!existsSync(marker)) return current;
	let record: { pid?: unknown; links?: unknown } = {};
	try {
		record = readJson<typeof record>(marker) ?? {};
	} catch {
		// An unreadable record restores nothing; the links may still verify.
	}
	if (typeof record.pid === "number" && record.pid !== process.pid && isAlive(record.pid))
		fail(`the run that owns ${marker} (PID ${record.pid}) is still running; recover after it ends`);
	if (current.length === 0) {
		rmSync(marker);
		return [];
	}
	const kept = `the marker ${marker} was kept; run bun ci, then recover again`;
	const permitted = packages.map((pkg) => join(root, pkg, "node_modules", PACKAGE_NAME));
	const links = Array.isArray(record.links) ? (record.links as unknown[]) : [];
	const store = `${realpathSync(join(root, "node_modules"))}${sep}`;
	const invalid: string[] = [];
	const valid: Link[] = [];
	for (const path of permitted) {
		const entry = links.find(
			(link) => typeof link === "object" && link !== null && (link as Link).path === path,
		) as Partial<Link> | undefined;
		const target = entry?.target;
		if (typeof target !== "string") {
			invalid.push(`the marker records no target for ${path}`);
			continue;
		}
		let real = "";
		try {
			real = realpathSync(resolve(dirname(path), target));
		} catch {
			// Reported below.
		}
		if (!real.startsWith(store) || versionAt(real) !== pinned)
			invalid.push(`the marker's target ${target} for ${path} is not the locked ${pinned} install`);
		else valid.push({ path, target });
	}
	if (links.length !== permitted.length)
		invalid.push("the marker does not record exactly the checkout's links");
	if (invalid.length > 0) return [...current, ...invalid, kept];
	const problems = restoreWorkspace(root, packages, pinned, valid);
	if (problems.length > 0) return [...problems, kept];
	rmSync(marker);
	return [];
}

export type CompatOptions = {
	readonly root: string;
	readonly spec: string;
	readonly lane?: string | undefined;
	readonly advisory?: boolean | undefined;
	readonly packages?: readonly string[] | undefined;
	readonly scripts?: readonly string[] | undefined;
	/** Workspaces whose every `bun test` cell must load Better Auth at runtime. */
	readonly mustLoadAtRuntime?: readonly string[] | undefined;
	/** Optional peers of Better Auth linked from the workspace into the isolated install. */
	readonly sharedPeers?: readonly string[] | undefined;
	/** A base directory outside the checkout; each run creates its own private directory in it. */
	readonly workDir?: string | undefined;
	readonly keep?: boolean | undefined;
	readonly registry?: string | undefined;
	readonly fetchImpl?: typeof fetch | undefined;
	readonly installer?: Installer | undefined;
	readonly runner?: Runner | undefined;
	readonly probe?: string | undefined;
	readonly env?: Record<string, string | undefined> | undefined;
	readonly log?: ((line: string) => void) | undefined;
	/** Aborting stops the running child, then runs the same cleanup as any other end of the run. */
	readonly signal?: AbortSignal | undefined;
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
		readonly signal?: AbortSignal | undefined;
	} = {},
): Promise<Resolution> {
	const packument =
		options.packument ??
		(await fetchPackument(options.registry, options.fetchImpl, options.signal));
	return resolveSpec(spec, packument, workspaceContext(root, options.packages));
}

/** The peer range and locked version the lanes resolve against. */
export function workspaceContext(
	root: string,
	packages: readonly string[] = DEFAULT_PACKAGES,
): { peerRange: string; pinned: string } {
	return {
		peerRange: declaredPeerRange(root, packages),
		pinned: lockedVersion(readFileSync(join(root, "bun.lock"), "utf8")),
	};
}

/**
 * An error thrown by a run: whether it had moved the links, and whatever the cleanup could not put
 * right.
 */
export type CompatError = Error & {
	readonly swapped: boolean;
	readonly restoreProblems: readonly string[];
};

/** What a required script must run: `test*` only `bun test`, `typecheck*` only `tsc`. */
function requiredKind(script: string): Step["kind"] | undefined {
	if (script.startsWith("test")) return "test";
	if (script.startsWith("typecheck")) return "tsc";
	return undefined;
}

/**
 * One compatibility run. Every end of it, an abort included, goes through the same cleanup, whose
 * stages all run even when one of them throws.
 */
export async function runCompat(options: CompatOptions): Promise<CompatResult> {
	const root = resolve(options.root);
	const packages = options.packages ?? DEFAULT_PACKAGES;
	const scripts = options.scripts ?? DEFAULT_SCRIPTS;
	const mustLoadAtRuntime = options.mustLoadAtRuntime ?? DEFAULT_MUST_LOAD_AT_RUNTIME;
	const log = options.log ?? console.log;
	const runner = options.runner ?? streamingRunner(isListFiles);
	const installer = options.installer ?? bunInstaller;
	const probe = options.probe ?? PROBE_PATH;
	const env = options.env ?? { ...process.env };
	const signal = options.signal;
	// One registry for the resolution, the tarball and the install.
	const registry = options.registry ?? DEFAULT_REGISTRY;
	if (!env.ROLEBOOK_POSTGRES_TEST_URL)
		fail(
			"ROLEBOOK_POSTGRES_TEST_URL is not set; the PostgreSQL suites are part of the matrix and may not be skipped",
		);
	const pinned = lockedVersion(readFileSync(join(root, "bun.lock"), "utf8"));
	const links = workspaceLinks(root, packages, pinned);
	// Every cell is known, and of the kind its script promises, before anything is written.
	const cells = packages.map((pkg) => {
		const manifest = readJson<{ scripts?: Record<string, string> }>(
			join(root, pkg, "package.json"),
		);
		const missing = scripts.filter((script) => manifest.scripts?.[script] === undefined);
		if (missing.length > 0)
			fail(`${pkg} does not define the required script(s) ${missing.join(", ")}`);
		const steps = scripts.flatMap((script) => {
			const expanded = expandScript(manifest.scripts ?? {}, script, probe);
			const kind = requiredKind(script);
			if (kind !== undefined && !expanded.every((step) => step.kind === kind))
				fail(
					`${pkg} script "${script}" must run only ${kind === "test" ? "bun test" : "tsc"}, but it runs ${expanded.map((step) => (step.argv[0] === "tsc" ? "tsc" : "bun test")).join(", ")}`,
				);
			return expanded;
		});
		return { pkg, steps };
	});
	const sharedPeers = (options.sharedPeers ?? DEFAULT_SHARED_PEERS).map((peer) =>
		workspacePeer(root, packages, peer),
	);
	const base = safeWorkBase(options.workDir ?? tmpdir(), root);
	const committed = [
		join(root, "bun.lock"),
		join(root, "package.json"),
		...packages.map((pkg) => join(root, pkg, "package.json")),
	];
	const before = fingerprint(committed);
	acquireMarker(root, links);
	const steps: StepResult[] = [];
	const problems: string[] = [];
	const restoreProblems: string[] = [];
	let runDir: string | undefined;
	let installedRoot = "";
	let swapped = false;
	let resolution: Resolution | undefined;
	let thrown: unknown;
	try {
		resolution = await resolveForWorkspace(root, options.spec, {
			packages,
			registry,
			fetchImpl: options.fetchImpl,
			signal,
		});
		log(
			`Better Auth "${options.spec}" resolved to ${resolution.version} (${resolution.source}; peer range ${resolution.peerRange}: ${resolution.inPeerRange ? "inside" : "outside"})`,
		);
		mkdirSync(base, { recursive: true });
		runDir = mkdtempSync(join(base, "rolebook-better-auth-compat-"));
		const installDir = join(runDir, "install");
		mkdirSync(installDir);
		const installed = await installer(installDir, resolution.version, runner, {
			registry,
			signal,
		});
		installedRoot = realpathSync(installed.root);
		const installedVersion = versionAt(installedRoot);
		if (installedVersion !== resolution.version)
			fail(`the isolated install holds better-auth ${installedVersion}, not ${resolution.version}`);
		const locked = lockedIntegrity(installed.lockText, resolution.version);
		if (locked !== resolution.integrity)
			fail(
				`the isolated install recorded integrity ${locked}, but the registry published ${resolution.integrity}`,
			);
		await verifyInstalledTarball(installedRoot, resolution, runDir, options.fetchImpl, signal);
		log(`Installed better-auth@${resolution.version} at ${installedRoot}, matching its tarball`);
		// After the tarball check, which walks only the better-auth directory.
		const peerProblems = sharedPeerProblems(installDir, sharedPeers);
		if (peerProblems.length > 0) fail(peerProblems.join("; "));
		linkSharedPeers(installDir, sharedPeers);
		for (const { peer, version, target } of sharedPeers)
			log(`Shared the workspace's ${peer}@${version} (${target}) with the isolated install`);
		signal?.throwIfAborted();
		swapped = true;
		for (const link of links) pointLink(link.path, installedRoot);
		for (const { pkg, steps: packageSteps } of cells) {
			const directory = join(root, pkg);
			// Resolution from the workspace itself must already land on the requested install.
			const resolved = dirname(Bun.resolveSync(`${PACKAGE_NAME}/package.json`, directory));
			const staticProblems = loadMismatches([{ root: resolved, version: versionAt(resolved) }], {
				root: installedRoot,
				version: resolution.version,
			});
			if (staticProblems.length > 0) fail(`${pkg}: ${staticProblems.join("; ")}`);
			for (const step of packageSteps) {
				signal?.throwIfAborted();
				steps.push(
					await runStep({
						pkg,
						directory,
						root,
						step,
						runner,
						env,
						runDir,
						signal,
						mustLoadAtRuntime: mustLoadAtRuntime.includes(pkg),
						expected: { root: installedRoot, version: resolution.version },
						log,
					}),
				);
			}
		}
	} catch (error) {
		thrown = error;
	}
	// The single cleanup. Each stage runs even when an earlier one throws.
	const stage = (name: string, action: () => void) => {
		try {
			action();
		} catch (error) {
			restoreProblems.push(`${name}: ${messageOf(error)}`);
		}
	};
	stage("restoring the links", () => {
		if (swapped) restoreProblems.push(...restoreWorkspace(root, packages, pinned, links));
	});
	stage("comparing the committed manifests", () => {
		const after = fingerprint(committed);
		for (const path of committed)
			if (before[path] !== after[path]) restoreProblems.push(`${path} changed during the run`);
	});
	stage("releasing the marker", () => {
		// Only once everything verified: otherwise the marker stays for recover.
		if (restoreProblems.length === 0) releaseMarker(root);
		else
			restoreProblems.push(
				`the marker ${markerPath(root)} was kept; run "bun run compat:better-auth -- recover"`,
			);
	});
	stage("removing the run directory", () => {
		if (runDir !== undefined && !options.keep) rmSync(runDir, { recursive: true, force: true });
	});
	for (const problem of restoreProblems) log(`✗ restore: ${problem}`);
	if (thrown !== undefined || resolution === undefined) {
		const error = (thrown instanceof Error ? thrown : new Error(String(thrown))) as CompatError;
		Object.defineProperty(error, "restoreProblems", { value: restoreProblems, enumerable: true });
		Object.defineProperty(error, "swapped", { value: swapped, enumerable: true });
		throw error;
	}
	const ok =
		restoreProblems.length === 0 &&
		problems.length === 0 &&
		steps.length > 0 &&
		steps.every((step) => step.exitCode === 0 && step.problems.length === 0);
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
	runDir: string;
	signal: AbortSignal | undefined;
	mustLoadAtRuntime: boolean;
	expected: { root: string; version: string };
	log: (line: string) => void;
}): Promise<StepResult> {
	const { pkg, directory, root, step, runner, expected, log } = input;
	const command = step.argv.join(" ");
	log(`\n▶ ${pkg}: ${step.script}: ${command}`);
	// A private report directory per invocation: no other process's report can be counted.
	const reportDir = mkdtempSync(join(input.runDir, "probe-"));
	const bin = [join(directory, "node_modules", ".bin"), join(root, "node_modules", ".bin")];
	const env = {
		...input.env,
		PATH: [...bin, input.env.PATH ?? ""].join(delimiter),
		ROLEBOOK_REQUIRE_POSTGRES: "1",
		// Plain output: the pass/fail totals are parsed.
		NO_COLOR: "1",
		FORCE_COLOR: "0",
		[REPORT_DIR_ENV]: reportDir,
	};
	const result = await runner(step.argv, { cwd: directory, env, signal: input.signal });
	input.signal?.throwIfAborted();
	const problems: string[] = [];
	let loaded: string;
	let counts: ReturnType<typeof parseTestCounts> = {
		pass: undefined,
		fail: undefined,
		failures: [],
	};
	if (step.kind === "test") {
		counts = parseTestCounts(`${result.stdout}\n${result.stderr}`);
		if (counts.pass === undefined || counts.fail === undefined)
			problems.push("bun test printed no pass/fail summary");
		else if (counts.pass + counts.fail === 0) problems.push("this cell executed no test");
		const reports = readProbeReports(reportDir);
		const report = reports[0];
		if (reports.length !== 1 || report === undefined) {
			problems.push(
				`expected one probe report from this bun test process, found ${reports.length}; the loaded Better Auth cannot be verified`,
			);
			loaded = "unverified";
		} else if (report.pid !== result.pid) {
			problems.push(
				`the probe report came from PID ${report.pid}, not the spawned bun test (PID ${result.pid})`,
			);
			loaded = "unverified";
		} else {
			const observed = Object.entries(report.roots).map(([path, version]) => ({
				root: path,
				version: version ?? undefined,
			}));
			problems.push(...loadMismatches(observed, expected));
			if (observed.length === 0) {
				loaded = "no better-auth module loaded at runtime";
				if (input.mustLoadAtRuntime)
					problems.push(`${pkg} tests must load better-auth at runtime; this cell loaded none`);
			} else {
				loaded = `runtime: ${observed.map((entry) => `${entry.version}`).join(", ")}`;
			}
		}
	} else {
		const roots = rootsFromListFiles(result.stdout);
		const observed = roots.map((path) => ({ root: path, version: versionAt(path) }));
		problems.push(...loadMismatches(observed, expected));
		if (observed.length === 0) {
			problems.push("tsc read no better-auth declarations; the typed coupling was not checked");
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
	for (const problem of problems) log(`✗ ${problem}`);
	return {
		package: pkg,
		script: step.script,
		command,
		exitCode: result.exitCode,
		...(counts.pass === undefined ? {} : { pass: counts.pass }),
		...(counts.fail === undefined ? {} : { fail: counts.fail }),
		failures: counts.failures,
		loaded,
		problems,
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
		const loaded = step.problems.length > 0 ? `✗ ${step.problems.join("; ")}` : `✓ ${step.loaded}`;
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

/** The summary of a run that ended with an error before producing a result. */
export function failureSummary(input: {
	readonly spec: string;
	readonly lane?: string | undefined;
	readonly advisory?: boolean | undefined;
	readonly error: unknown;
}): string {
	const error = input.error as Partial<CompatError> | undefined;
	const restoreProblems = error?.restoreProblems ?? [];
	let workspace: string;
	if (restoreProblems.length > 0)
		workspace = `Workspace restored: NO: ${restoreProblems.join("; ")}`;
	else if (error?.swapped === true) workspace = "Workspace restored: yes";
	else workspace = "Workspace: links not moved by this run";
	const lines = [
		`### Better Auth ${markdownText(display(input.spec))}${input.lane ? ` (lane ${input.lane})` : ""}: ERROR${input.advisory ? " (advisory)" : ""}`,
		"",
		`- ${markdownText(display(messageOf(input.error), 2000))}`,
		`- ${markdownText(workspace)}`,
	];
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
