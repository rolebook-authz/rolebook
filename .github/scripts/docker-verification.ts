/**
 * Runs one Docker check for `docker-verification.yml` and writes a summary of validated fields.
 * The checks themselves live in scripts/release/published and do not depend on this file.
 * See docs/MAINTAINING.md#run-a-docker-check-on-github.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statfsSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import { inventoryPath } from "../../scripts/release/policy";
import { runChild } from "../../scripts/release/published/container/process";
import { NODE_IMAGE } from "../../scripts/release/published/docker";
import { assetNames } from "../../scripts/release/published/github";
import { type Inventory, parseInventory } from "../../scripts/release/published/plan";
import {
	aggregate,
	type ExitCode,
	isReason,
	REASONS,
	type Reason,
} from "../../scripts/release/published/reasons";
import { NPM } from "../../scripts/release/published/registry";
import { TOKIO_VERSION } from "../../scripts/release/published/sdk-checks";
import { emptyEvidence, RUNTIMES } from "../../scripts/release/published/sdks";

const GIB = 1024 ** 3;
const SECOND = 1000;
const MINUTE = 60 * SECOND;

export type Mode = "npm" | "sdk-rehearsal";
type Check = {
	title: string;
	/** Free space at the start. The driver has its own limit; a rehearsal also builds the assets. */
	minFreeBytes: number;
	command: readonly [string, ...string[]];
	consumers: readonly string[];
	/** Every phase of a complete run. The driver's own tests compare this list with a real report. */
	phases: readonly string[];
};
export const CHECKS: Record<Mode, Check> = {
	npm: {
		title: "Published npm packages",
		minFreeBytes: 3 * GIB,
		command: ["bun", "run", "verify:published", "--", "--only", "npm"],
		consumers: ["run", "core", "roots"],
		phases: [
			"read sources",
			"find Docker",
			"read registry",
			"prepare tools",
			"core: acquire and verify",
			"core: install offline",
			"core: execute offline",
			"roots: acquire and verify",
			"roots: install offline",
			"roots: execute offline",
		],
	},
	"sdk-rehearsal": {
		title: "SDK rehearsal, not a published release",
		minFreeBytes: 8 * GIB,
		command: ["bun", "tests/published-consumers/rehearse-sdks.ts"],
		consumers: ["run", "python", "go", "rust"],
		phases: [
			"read sources",
			"find Docker",
			"sdks: prepare images",
			"release: verify assets offline",
			"rehearsal: create fixture",
			"python: install offline",
			"python: execute offline",
			"go: acquire and verify",
			"go: build offline",
			"go: execute offline",
			"rust: acquire and verify",
			"rust: build offline",
			"rust: execute offline",
		],
	},
};

/** The driver stops itself after 20 minutes and then needs up to 75 seconds to clean up. */
const DRIVER = { timeoutMs: 23 * MINUTE, graceMs: 90 * SECOND, maxOutputBytes: 8 * 1024 * 1024 };
const OUTCOMES = ["passed", "failed", "inconclusive", "unpublished"] as const;

export type StopReason =
	| "ENVIRONMENT_INVALID"
	| "DOCKER_UNAVAILABLE"
	| "DISK_LOW"
	| "WORKSPACE_NOT_CLEAN"
	| "SDK_VERSION_INVALID"
	| "TOOL_VERSION_MISMATCH"
	| "PACKAGING_FAILED"
	| "DRIVER_TIMEOUT"
	| "EVIDENCE_INVALID"
	| "INTERRUPTED"
	| "CLEANUP_FAILED"
	| "INTERNAL_ERROR";

/** The run ended before, or without, a result of the check. That is never a pass. */
export class Stop extends Error {
	readonly reason: StopReason;
	readonly step: string | undefined;
	constructor(reason: StopReason, step?: string) {
		super(reason);
		this.reason = reason;
		this.step = step;
	}
}

export type DriverResult = {
	status: number | null;
	stdout: string;
	timedOut: boolean;
	truncated: boolean;
};

/**
 * Runs a check that must remove its own containers. On an interrupt or a timeout it gets SIGINT and
 * time to do that. Its output is kept from the job log, because a report can hold arbitrary text.
 */
export function runDriver(
	command: string,
	args: readonly string[],
	options: {
		cwd: string;
		env: Record<string, string>;
		timeoutMs: number;
		graceMs: number;
		maxOutputBytes: number;
		signal: AbortSignal;
	},
): Promise<DriverResult> {
	return new Promise((resolve, reject) => {
		// Its own process group, so that the signal also reaches the driver behind `bun run`.
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			detached: true,
			stdio: ["ignore", "pipe", "inherit"],
		});
		const kill = (signal: NodeJS.Signals) => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, signal);
			} catch {
				// The group has already exited.
			}
		};
		let grace: ReturnType<typeof setTimeout> | undefined;
		const stop = () => {
			kill("SIGINT");
			grace ??= setTimeout(kill, options.graceMs, "SIGKILL");
		};
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, options.timeoutMs);
		options.signal.addEventListener("abort", stop, { once: true });
		const done = () => {
			clearTimeout(timer);
			clearTimeout(grace);
			options.signal.removeEventListener("abort", stop);
		};
		const chunks: Buffer[] = [];
		let bytes = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			// Keep reading, so that the driver can still finish and report its exit code.
			if (bytes <= options.maxOutputBytes) chunks.push(chunk);
		});
		child.on("error", (error) => {
			done();
			reject(error);
		});
		child.on("close", (status) => {
			done();
			resolve({
				status,
				stdout: Buffer.concat(chunks).toString("utf8"),
				timedOut,
				truncated: bytes > options.maxOutputBytes,
			});
		});
	});
}

export type Machine = {
	root: string;
	env: Record<string, string | undefined>;
	execute: typeof runChild;
	drive: typeof runDriver;
	remove: (path: string) => void;
	disk: (path: string) => { device: number; freeBytes: number };
	sampleMs: number;
	log: (text: string) => void;
	onInterrupt: (stop: () => void) => () => void;
};

export function currentMachine(root: string): Machine {
	return {
		root,
		env: process.env,
		execute: runChild,
		drive: runDriver,
		remove: (path) => rmSync(path, { recursive: true, force: true }),
		disk: (path) => {
			const { bavail, bsize } = statfsSync(path);
			return { device: statSync(path).dev, freeBytes: bavail * bsize };
		},
		sampleMs: SECOND,
		log: console.log,
		onInterrupt: (stop) => {
			process.on("SIGINT", stop);
			process.on("SIGTERM", stop);
			return () => {
				process.off("SIGINT", stop);
				process.off("SIGTERM", stop);
			};
		},
	};
}

export type Filesystem = { label: string; path: string };
/** Free bytes. `lowest` is the lowest of the samples, so a shorter dip can be missed. */
export type DiskUse = {
	label: string;
	start: number;
	lowest: number;
	end: number | undefined;
	samples: number;
};

/** Paths on one device share one entry, so that the same space is not reported twice. */
export function findFilesystems(
	machine: Pick<Machine, "disk">,
	paths: readonly Filesystem[],
): Filesystem[] {
	const found = new Map<number, Filesystem>();
	for (const { label, path } of paths) {
		const { device } = machine.disk(path);
		const known = found.get(device);
		found.set(device, known ? { ...known, label: `${known.label}, ${label}` } : { label, path });
	}
	return [...found.values()];
}

export function sampleDisk(
	machine: Pick<Machine, "disk" | "sampleMs">,
	filesystems: readonly Filesystem[],
): () => DiskUse[] {
	const uses = filesystems.map(({ label, path }) => {
		const { freeBytes } = machine.disk(path);
		return {
			path,
			use: { label, start: freeBytes, lowest: freeBytes, end: freeBytes, samples: 1 } as DiskUse,
		};
	});
	const take = () => {
		for (const { path, use } of uses) {
			try {
				use.end = machine.disk(path).freeBytes;
				use.lowest = Math.min(use.lowest, use.end);
				use.samples++;
			} catch {
				// Reported as unread. A failed sample must not stop the check.
				use.end = undefined;
			}
		}
	};
	const timer = setInterval(take, machine.sampleMs);
	return () => {
		clearInterval(timer);
		take();
		return uses.map(({ use }) => use);
	};
}

/** The one stable version that both manifests declare, as `release.py` requires. */
export function sdkVersion(pyproject: string, cargo: string): string {
	const python = (Bun.TOML.parse(pyproject) as { project?: { version?: unknown } }).project
		?.version;
	const rust = (Bun.TOML.parse(cargo) as { package?: { version?: unknown } }).package?.version;
	if (
		typeof python !== "string" ||
		python !== rust ||
		!/^0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(python)
	)
		throw new Stop("SDK_VERSION_INVALID");
	return python;
}

export type PackagingCommand = {
	stage: string;
	step: string;
	/** `python` is the one in the build environment, except when it creates that environment. */
	argv: readonly [string, ...string[]];
	timeoutMs: number;
};

/** The commands of `sdk-release.yml` that produce the five assets. A test compares them. */
export function packagingCommands(paths: {
	environment: string;
	assets: string;
	version: string;
	commit: string;
}): PackagingCommand[] {
	const release = (command: string): PackagingCommand["argv"] => [
		"python",
		"sdks/release/release.py",
		command,
		"--version",
		paths.version,
		"--commit",
		paths.commit,
		"--output",
		paths.assets,
	];
	const [python, rust, assets] = ["package Python", "package Rust", "assemble SDK assets"] as const;
	return [
		{
			stage: python,
			step: "create the Python build environment",
			argv: ["python", "-m", "venv", paths.environment],
			timeoutMs: MINUTE,
		},
		{
			stage: python,
			step: "install the Python build tools",
			argv: ["python", "-m", "pip", "install", "-r", "sdks/python/requirements-dev.txt"],
			timeoutMs: 4 * MINUTE,
		},
		{
			stage: python,
			step: "build the Python distributions",
			argv: ["python", "-m", "build", "--no-isolation", "sdks/python"],
			timeoutMs: 2 * MINUTE,
		},
		{
			stage: python,
			step: "check the Python wheel",
			argv: ["python", "sdks/python/verify_package.py"],
			timeoutMs: MINUTE,
		},
		{
			stage: rust,
			step: "package the Rust crate",
			argv: ["cargo", "package", "--locked", "--manifest-path", "sdks/rust/Cargo.toml"],
			timeoutMs: 8 * MINUTE,
		},
		{ stage: assets, step: "prepare the assets", argv: release("prepare"), timeoutMs: MINUTE },
		{ stage: assets, step: "verify the assets", argv: release("verify"), timeoutMs: MINUTE },
	];
}

/** What setuptools leaves in the checkout. */
const PYTHON_OUTPUT = ["dist", "build", "src/rolebook.egg-info"].map((name) =>
	join("sdks/python", name),
);

export type Expected = { commit: string } & (
	| { mode: "npm"; inventory: Inventory }
	| { mode: "sdk-rehearsal"; version: string; assets: Record<string, string> }
);
export type Report = {
	exitCode: ExitCode;
	failures: { consumer: string; reason: Reason }[];
	phases: { phase: string; durationMs: number; result: "passed" | Reason }[];
	/** Label and value of what a pass covers. */
	evidence: [string, string][];
};

type Untrusted = Record<string, unknown>;
const isRecord = (value: unknown): value is Untrusted =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (value: unknown, pattern: RegExp): value is string =>
	typeof value === "string" && pattern.test(value);
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const GO_SUM = /^h1:[A-Za-z0-9+/]{43}=$/;

function readNpmEvidence(report: Untrusted, inventory: Inventory): Report["evidence"] | undefined {
	const { published, excluded } = inventory;
	const packages = Array.isArray(report.packages) ? report.packages : [];
	if (
		report.node !== NODE_IMAGE ||
		report.npm !== NPM.version ||
		!Bun.deepEquals(report.excluded, excluded) ||
		packages.length !== published.length ||
		!published.every(({ name, version }, index) => {
			const entry = packages[index];
			return (
				isRecord(entry) &&
				entry.name === name &&
				entry.version === version &&
				matches(entry.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/) &&
				matches(entry.sourceCommit, COMMIT)
			);
		})
	)
		return undefined;
	return published.map(({ name, version }, index) => [
		`${name} ${version}`,
		`built from ${packages[index].sourceCommit}`,
	]);
}

function readSdkEvidence(
	sdk: unknown,
	{ version, assets }: Extract<Expected, { mode: "sdk-rehearsal" }>,
): Report["evidence"] | undefined {
	if (!isRecord(sdk) || !isRecord(sdk.go) || !isRecord(sdk.rust)) return undefined;
	const { sum, goModSum } = sdk.go;
	const { lockSha256, dependencies } = sdk.rust;
	if (
		sdk.commit !== undefined ||
		sdk.version !== version ||
		!Bun.deepEquals(sdk.images, emptyEvidence(version).images) ||
		!Bun.deepEquals(sdk.assets, assets) ||
		!matches(sum, GO_SUM) ||
		!matches(goModSum, GO_SUM) ||
		!matches(lockSha256, SHA256) ||
		!Array.isArray(dependencies) ||
		!dependencies.every((entry) => matches(entry, /^[\w-]+@[\w.+-]+ sha256:[0-9a-f]{64}$/))
	)
		return undefined;
	const tokio = dependencies.filter((entry: string) => entry.startsWith("tokio@"));
	if (tokio.length !== 1 || !tokio[0]?.startsWith(`tokio@${TOKIO_VERSION} `)) return undefined;
	return [
		["SDK version in this checkout", version],
		...Object.entries(assets),
		["Go module", sum],
		["Go go.mod", goModSum],
		["Rust consumer Cargo.lock", lockSha256],
		["Rust dependencies", String(dependencies.length)],
	];
}

/**
 * Reads the driver's report and returns only fields with a known form. A report that contradicts
 * itself, the exit code or the checkout is not evidence, so the result is undefined.
 */
export function readReport(text: string, status: number, expected: Expected): Report | undefined {
	let report: unknown;
	try {
		report = JSON.parse(text);
	} catch {
		return undefined;
	}
	const { mode, commit } = expected;
	const { consumers, phases: names } = CHECKS[mode];
	if (
		!isRecord(report) ||
		report.exitCode !== status ||
		(report.sourceCommit !== commit && (status === 0 || report.sourceCommit !== undefined)) ||
		report.results !== undefined ||
		report.diskUsedBytes !== undefined ||
		(mode === "npm"
			? report.schemaVersion !== 1 ||
				report.ecosystem !== "npm" ||
				report.kind !== undefined ||
				report.publishedRelease !== undefined ||
				report.sdk !== undefined
			: report.kind !== "local-rehearsal" ||
				report.publishedRelease !== false ||
				report.schemaVersion !== undefined ||
				report.ecosystem !== undefined ||
				report.node !== undefined ||
				report.npm !== undefined ||
				report.packages !== undefined ||
				report.excluded !== undefined) ||
		!Array.isArray(report.failures) ||
		!Array.isArray(report.phases)
	)
		return undefined;
	const failures: Report["failures"] = [];
	for (const entry of report.failures) {
		if (!isRecord(entry) || !isReason(entry.reason)) return undefined;
		const consumer = consumers.find((name) => name === entry.consumer);
		if (consumer === undefined) return undefined;
		failures.push({ consumer, reason: entry.reason });
	}
	const exitCode = aggregate(failures.map(({ reason }) => REASONS[reason]));
	if (exitCode !== status) return undefined;
	const phases = new Map<string, Report["phases"][number]>();
	for (const entry of report.phases) {
		if (!isRecord(entry)) return undefined;
		const phase = names.find((name) => name === entry.phase);
		const { durationMs, result } = entry;
		if (
			phase === undefined ||
			phases.has(phase) ||
			!Number.isSafeInteger(durationMs) ||
			Number(durationMs) < 0 ||
			(result !== "passed" && !isReason(result))
		)
			return undefined;
		phases.set(phase, { phase, durationMs: Number(durationMs), result });
	}
	const read = { exitCode, failures, phases: [...phases.values()] };
	if (exitCode !== 0) return { ...read, evidence: [] };
	if (!names.every((name) => phases.get(name)?.result === "passed")) return undefined;
	const evidence =
		expected.mode === "npm"
			? readNpmEvidence(report, expected.inventory)
			: readSdkEvidence(report.sdk, expected);
	return evidence && { ...read, evidence };
}

export type Run = {
	mode: Mode;
	commit?: string;
	image?: string;
	docker?: string;
	stop?: Stop;
	driverStatus?: number | null;
	report?: Report;
	stages: { stage: string; durationMs: number; result: string; disks: DiskUse[] }[];
};

const gib = (bytes: number | undefined) =>
	bytes === undefined ? "not read" : `${(bytes / GIB).toFixed(2)} GiB (${bytes})`;
const seconds = (ms: number) => `${(ms / SECOND).toFixed(1)} s`;
const table = (header: string[], rows: string[][]) =>
	rows.length === 0
		? []
		: [header, header.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).concat("");

/** Everything here is a constant, a number or a value that matched its expected form. */
export function renderSummary(run: Run, code: number, sampleMs: number): string {
	const { mode, stop, report, driverStatus } = run;
	const outcome = stop ? "inconclusive" : (OUTCOMES[code] ?? "inconclusive");
	return [
		`### ${CHECKS[mode].title}: ${outcome}`,
		"",
		...table(
			["Field", "Value"],
			[
				["Mode", `\`${mode}\``],
				...(mode === "npm" ? [] : [["publishedRelease", "`false`"]]),
				["Exit code", String(code)],
				[
					"Exit code of the check",
					driverStatus === undefined ? "did not run" : String(driverStatus),
				],
				["Source commit", run.commit ?? "not verified"],
				["Runner image", run.image ?? "not reported"],
				["Docker", run.docker ?? "not reported"],
			],
		),
		...(stop ? [`Stopped: \`${stop.reason}\`${stop.step ? ` (${stop.step})` : ""}`, ""] : []),
		...table(
			["Failed part", "Reason"],
			(report?.failures ?? []).map(({ consumer, reason }) => [consumer, `\`${reason}\``]),
		),
		...table(["Verified", "Evidence"], stop ? [] : (report?.evidence ?? [])),
		...table(
			[
				"Host stage",
				"Result",
				"Duration",
				"Filesystem of",
				"Free at start",
				"Lowest sample",
				"Free at end",
				"Samples",
			],
			run.stages.flatMap(({ stage, result, durationMs, disks }) =>
				disks.map((use) => [
					stage,
					result,
					seconds(durationMs),
					use.label,
					gib(use.start),
					gib(use.lowest),
					gib(use.end),
					String(use.samples),
				]),
			),
		),
		`Free space is sampled every ${seconds(sampleMs)}, so a shorter dip can be missed.`,
		"",
		...table(
			["Phase of the check", "Result", "Duration"],
			(report?.phases ?? []).map(({ phase, result, durationMs }) => [
				phase,
				result,
				seconds(durationMs),
			]),
		),
	].join("\n");
}

type Session = {
	machine: Machine;
	run: Run;
	signal: AbortSignal;
	env: Record<string, string>;
	/** Owned by this run and removed at its end. */
	scratch: string;
	commit: string;
};

function required(machine: Machine, name: string, pattern: RegExp): string {
	const value = machine.env[name];
	if (!matches(value, pattern)) throw new Stop("ENVIRONMENT_INVALID", name);
	return value;
}

async function preflight({ machine, run, signal, env, scratch }: Session): Promise<Filesystem[]> {
	const docker = async (...args: string[]) => {
		const result = await machine
			.execute("docker", args, { env, timeoutMs: 15 * SECOND, maxOutputBytes: 64 * 1024, signal })
			.catch(() => undefined);
		signal.throwIfAborted();
		if (result?.status !== 0 || result.timedOut || result.truncated)
			throw new Stop("DOCKER_UNAVAILABLE");
		return result.stdout.trim();
	};
	const server = await docker(
		"version",
		"--format",
		"{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}",
	);
	const version = /^linux\/amd64 (\d+\.\d+\.\d+[\w.+~-]{0,40})$/.exec(server)?.[1];
	const data = await docker("info", "--format", "{{.DockerRootDir}}");
	if (version === undefined || !/^\/\S+$/.test(data)) throw new Stop("DOCKER_UNAVAILABLE");
	run.docker = version;
	const filesystems = findFilesystems(machine, [
		{ label: "checkout", path: machine.root },
		{ label: "temporary files", path: scratch },
		{ label: "Docker data", path: data },
	]);
	if (filesystems.some(({ path }) => machine.disk(path).freeBytes < CHECKS[run.mode].minFreeBytes))
		throw new Stop("DISK_LOW");
	return filesystems;
}

async function measure<T>(
	{ machine, run }: Session,
	filesystems: readonly Filesystem[],
	stage: string,
	work: () => Promise<T>,
	describe: (value: T) => string,
): Promise<T> {
	const stop = sampleDisk(machine, filesystems);
	const started = performance.now();
	let result = "stopped";
	try {
		const value = await work();
		result = describe(value);
		return value;
	} finally {
		run.stages.push({ stage, result, durationMs: performance.now() - started, disks: stop() });
	}
}

function removeOwned(machine: Machine, paths: readonly string[]): boolean {
	let clean = true;
	for (const path of paths) {
		try {
			machine.remove(path);
		} catch {
			clean = false;
		}
	}
	if (!clean) machine.log("Some files of this run could not be removed.");
	return clean;
}

/** Builds the five assets the way `sdk-release.yml` does and removes only its own build files. */
async function packageSdks(
	session: Session,
	filesystems: readonly Filesystem[],
): Promise<{ directory: string; expected: Expected }> {
	const { machine, signal, scratch, commit } = session;
	const { root } = machine;
	const read = (path: string) => readFileSync(join(root, path), "utf8");
	const version = sdkVersion(read("sdks/python/pyproject.toml"), read("sdks/rust/Cargo.toml"));
	const outputs = PYTHON_OUTPUT.map((path) => join(root, path));
	// The checkout is fresh. Anything that is already there is not ours to remove.
	if (outputs.some((path) => existsSync(path))) throw new Stop("WORKSPACE_NOT_CLEAN");
	const build = join(scratch, "build");
	const environment = join(build, "environment");
	const directory = join(scratch, "assets");
	mkdirSync(join(build, "tmp"), { recursive: true });
	const env = {
		...session.env,
		TMPDIR: join(build, "tmp"),
		PIP_CACHE_DIR: join(build, "pip"),
		CARGO_HOME: join(build, "cargo"),
		CARGO_TARGET_DIR: join(build, "target"),
		// As the Rust toolchain action sets it for the release build.
		CARGO_INCREMENTAL: "0",
		// setup-python sets this for the shared library of its Python.
		...(machine.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: machine.env.LD_LIBRARY_PATH } : {}),
	};
	const command = async (step: string, argv: readonly string[], timeoutMs: number) => {
		const [name = "", ...args] = argv;
		const result = await machine
			.execute(name, args, {
				cwd: root,
				env,
				timeoutMs,
				maxOutputBytes: 16 * 1024 * 1024,
				signal,
			})
			.catch(() => undefined);
		signal.throwIfAborted();
		if (result) machine.log(`${step}\n${result.stdout}${result.stderr}`);
		if (result?.status !== 0 || result.timedOut || result.truncated)
			throw new Stop("PACKAGING_FAILED", step);
		return result.stdout;
	};
	let clean: boolean;
	try {
		for (const [tool, expected] of [
			["python", `Python ${RUNTIMES.python.version}\n`],
			["cargo", `cargo ${RUNTIMES.rust.version} `],
		] as const) {
			const found = await command(`find ${tool}`, [tool, "--version"], 30 * SECOND);
			if (!found.startsWith(expected)) throw new Stop("TOOL_VERSION_MISMATCH", tool);
		}
		const commands = packagingCommands({ environment, assets: directory, version, commit });
		for (const stage of new Set(commands.map((entry) => entry.stage)))
			await measure(
				session,
				filesystems,
				stage,
				async () => {
					for (const { step, argv, timeoutMs } of commands.filter(
						(entry) => entry.stage === stage,
					)) {
						const [name, ...args] = argv;
						const inside = name === "python" && !args.includes("venv");
						await command(
							step,
							[inside ? join(environment, "bin/python") : name, ...args],
							timeoutMs,
						);
					}
				},
				() => "passed",
			);
	} finally {
		// Attempt every path without replacing an earlier packaging error.
		clean = removeOwned(machine, [build, ...outputs]);
	}
	if (!clean) throw new Stop("CLEANUP_FAILED");
	const assets = Object.fromEntries(
		Object.values(assetNames(version)).map((name) => [
			name,
			createHash("sha256")
				.update(readFileSync(join(directory, name)))
				.digest("hex"),
		]),
	);
	return { directory, expected: { mode: "sdk-rehearsal", commit, version, assets } };
}

/** Returns the driver's exit code, or 2 when a zero is not backed by complete evidence. */
async function check(session: Session): Promise<number> {
	const { machine, run, signal, commit } = session;
	const filesystems = await preflight(session);
	const { command } = CHECKS[run.mode];
	const [name, ...args] = command;
	let expected: Expected;
	if (run.mode === "npm") {
		expected = {
			mode: "npm",
			commit,
			// Let the driver classify invalid inputs. Only a pass needs an independent comparison.
			get inventory() {
				return parseInventory(readFileSync(join(machine.root, inventoryPath), "utf8"));
			},
		};
	} else {
		const packaged = await packageSdks(session, filesystems);
		expected = packaged.expected;
		args.push(packaged.directory);
	}
	signal.throwIfAborted();
	const result = await measure(
		session,
		filesystems,
		"run the check",
		() => machine.drive(name, args, { cwd: machine.root, env: session.env, ...DRIVER, signal }),
		({ status }) => `exit code ${status}`,
	);
	const { status, truncated, timedOut } = result;
	run.driverStatus = status;
	const report =
		truncated || status === null ? undefined : readReport(result.stdout, status, expected);
	if (report) run.report = report;
	if (signal.aborted) run.stop = new Stop("INTERRUPTED");
	else if (timedOut) run.stop = new Stop("DRIVER_TIMEOUT");
	else if (!report) run.stop = new Stop("EVIDENCE_INVALID");
	return run.stop ? status || 2 : (status ?? 2);
}

export async function runVerification(argv: readonly string[], machine: Machine): Promise<number> {
	const mode = argv[0];
	if (argv.length !== 1 || (mode !== "npm" && mode !== "sdk-rehearsal")) {
		machine.log("Usage: bun .github/scripts/docker-verification-cli.ts <npm|sdk-rehearsal>");
		return 1;
	}
	const run: Run = { mode, stages: [] };
	const interrupt = new AbortController();
	const release = machine.onInterrupt(() => interrupt.abort(new Stop("INTERRUPTED")));
	let scratch: string | undefined;
	let code = 2;
	try {
		const commit = required(machine, "GITHUB_SHA", COMMIT);
		run.commit = commit;
		const { ImageOS: system, ImageVersion: version } = machine.env;
		if (matches(system, /^ubuntu\d{2}$/) && matches(version, /^\d{8}(\.\d{1,6}){1,3}$/))
			run.image = `${system} ${version}`;
		scratch = mkdtempSync(join(required(machine, "RUNNER_TEMP", /^\//), "docker-verification-"));
		code = await check({
			machine,
			run,
			signal: interrupt.signal,
			// No token, runner setting or toolchain setting of the job reaches the check.
			env: {
				PATH: required(machine, "PATH", /./),
				HOME: required(machine, "HOME", /^\//),
				TMPDIR: scratch,
			},
			scratch,
			commit,
		});
	} catch (error) {
		if (!(error instanceof Stop)) machine.log(String(error));
		run.stop = error instanceof Stop ? error : new Stop("INTERNAL_ERROR");
	}
	if (scratch && !removeOwned(machine, [scratch])) {
		if (code === 0) run.stop = new Stop("CLEANUP_FAILED");
		code ||= 2;
	}
	try {
		const summary = renderSummary(run, code, machine.sampleMs);
		machine.log(summary);
		appendFileSync(required(machine, "GITHUB_STEP_SUMMARY", /^\//), `${summary}\n`);
		// The workflow's fallback summary is only for a run that did not get this far.
		appendFileSync(required(machine, "GITHUB_OUTPUT", /^\//), "summary=written\n");
	} catch {
		machine.log("The summary could not be written, so this run has no evidence.");
		code ||= 2;
	}
	release();
	return code;
}
