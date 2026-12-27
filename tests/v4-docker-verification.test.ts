import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	CHECKS,
	currentMachine,
	type DriverResult,
	type Expected,
	findFilesystems,
	type Machine,
	type Mode,
	readReport,
	runDriver,
	runVerification,
	sampleDisk,
	sdkVersion,
} from "../.github/scripts/docker-verification";
import type { ChildResult } from "../scripts/release/published/container/process";
import { NODE_IMAGE } from "../scripts/release/published/docker";
import { assetNames } from "../scripts/release/published/github";
import { parseInventory } from "../scripts/release/published/plan";
import { type Reason, REASONS } from "../scripts/release/published/reasons";
import { NPM } from "../scripts/release/published/registry";
import { TOKIO_VERSION } from "../scripts/release/published/sdk-checks";
import { emptyEvidence, RUNTIMES } from "../scripts/release/published/sdks";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const GIB = 1024 ** 3;
const COMMIT = "a".repeat(40);
const VERSION = sdkVersion(read("sdks/python/pyproject.toml"), read("sdks/rust/Cargo.toml"));
const TOKIO = `tokio@${TOKIO_VERSION} sha256:${"e".repeat(64)}`;
const MARKER = "do-not-copy-this";

const temporary: string[] = [];
function directory(): string {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "docker-verification-test-")));
	temporary.push(path);
	return path;
}
afterEach(() => {
	for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

type Step = {
	readonly id?: string;
	readonly name?: string;
	readonly if?: string;
	readonly uses?: string;
	readonly run?: string;
	readonly shell?: string;
	readonly env?: Readonly<Record<string, string>>;
	readonly with?: Readonly<Record<string, unknown>>;
	readonly "timeout-minutes"?: number;
	readonly "continue-on-error"?: unknown;
};
const WORKFLOW = ".github/workflows/docker-verification.yml";
const text = read(WORKFLOW);
const workflow = Bun.YAML.parse(text) as {
	on: Record<string, { inputs: Record<string, Record<string, unknown>> }>;
	permissions: unknown;
	concurrency: Record<string, unknown>;
	"run-name": string;
	jobs: Record<string, Record<string, unknown> & { steps: Step[] }>;
};
const job = workflow.jobs.verify;
const steps = job?.steps ?? [];
const stepIndex = (match: (step: Step) => boolean) => {
	const found = steps.flatMap((step, index) => (match(step) ? [index] : []));
	expect(found).toHaveLength(1);
	return found[0] ?? -1;
};
const action = (name: string) => steps[stepIndex((step) => !!step.uses?.startsWith(`${name}@`))];

/** Runs a step's script as `shell: bash` does. */
function runStep(step: Step | undefined, env: Record<string, string>, cwd = directory()) {
	const summary = join(directory(), "summary");
	const result = Bun.spawnSync(
		["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step?.run ?? "exit 99"],
		{ cwd, env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...env } },
	);
	return {
		exitCode: result.exitCode,
		output: `${result.stdout}${result.stderr}`,
		summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
	};
}

describe("the Docker verification workflow", () => {
	test("runs only by hand, with one required choice", () => {
		expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
		const inputs = workflow.on.workflow_dispatch?.inputs ?? {};
		expect(Object.keys(inputs)).toEqual(["mode"]);
		expect(inputs.mode).toMatchObject({
			type: "choice",
			required: true,
			options: Object.keys(CHECKS),
		});
		expect(workflow["run-name"]).toContain("not a published release");
		for (const file of readdirSync(join(root, ".github/workflows")))
			if (!WORKFLOW.endsWith(file))
				expect(read(`.github/workflows/${file}`)).not.toContain("docker-verification");
	});

	test("uses one hosted machine, a read-only token and no secret, cache or artifact", () => {
		expect(Object.keys(workflow.jobs)).toEqual(["verify"]);
		expect(job?.["runs-on"]).toBe("ubuntu-24.04");
		expect(workflow.permissions).toEqual({ contents: "read" });
		expect(workflow.concurrency["cancel-in-progress"]).toBe(false);
		for (const key of ["permissions", "environment", "env", "services", "container", "strategy"])
			expect(job).not.toHaveProperty(key);
		const code = text.replace(/^\s*#.*$/gm, "");
		expect(code).not.toMatch(/secrets|github\.token|GITHUB_TOKEN|GH_TOKEN|id-token|CI_RUNNER/);
		expect(code).not.toMatch(/actions\/(cache|upload-artifact|download-artifact)|\bprune\b/);
		expect(action("oven-sh/setup-bun")?.with).toEqual({
			"bun-version": JSON.parse(read("package.json")).packageManager.replace("bun@", ""),
			"no-cache": true,
		});
		expect(action("actions/checkout")?.with).toEqual({
			ref: "$" + "{{ github.sha }}",
			"persist-credentials": false,
		});
	});

	test("pins the same actions and toolchains as the SDK release", () => {
		const others = read(".github/workflows/sdk-release.yml") + read(".github/workflows/ci.yml");
		const uses = [...text.matchAll(/uses: (.+)$/gm)].map((match) => match[1] ?? "");
		expect(uses).toHaveLength(4);
		for (const use of uses) {
			expect(use).toMatch(/^[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+\.\d+)?$/);
			expect(others).toContain(`uses: ${use}`);
		}
		// Exact keys, so neither action can turn on a cache.
		expect(action("actions/setup-python")?.with).toEqual({
			"python-version": RUNTIMES.python.version,
		});
		expect(action("dtolnay/rust-toolchain")?.with).toEqual({ toolchain: RUNTIMES.rust.version });
		for (const name of ["actions/setup-python", "dtolnay/rust-toolchain"])
			expect(action(name)?.if).toBe("$" + "{{ inputs.mode == 'sdk-rehearsal' }}");
	});

	test("limits every step within the job limit and lets no step hide a failure", () => {
		const limits = steps.map((step) => step["timeout-minutes"] ?? Number.NaN);
		expect(limits.reduce((sum, limit) => sum + limit, 0)).toBeLessThan(
			Number(job?.["timeout-minutes"]),
		);
		for (const step of steps) expect(step).not.toHaveProperty("continue-on-error");
		expect(job).not.toHaveProperty("continue-on-error");
		// Only expressions that GitHub resolves to a fixed form reach a script, and only as data.
		for (const step of steps) expect(step.run ?? "").not.toContain("$" + "{{");
		const conditional = steps.filter((step) => step.if).map((step) => step.name);
		expect(conditional).toEqual(["Set up Python", "Set up Rust", "Report a run without a result"]);
	});

	const allowed = {
		MODE: "npm",
		REPOSITORY_PRIVATE: "false",
		GITHUB_REPOSITORY: "rolebook-authz/rolebook",
		GITHUB_EVENT_NAME: "workflow_dispatch",
		GITHUB_REF: "refs/heads/main",
		GITHUB_WORKFLOW_REF: `rolebook-authz/rolebook/${WORKFLOW}@refs/heads/main`,
		GITHUB_SHA: COMMIT,
		GITHUB_WORKFLOW_SHA: COMMIT,
		RUNNER_ENVIRONMENT: "github-hosted",
		RUNNER_OS: "Linux",
		RUNNER_ARCH: "X64",
	};

	test("the guard is first and accepts exactly the two modes on main", () => {
		const guard = steps[0];
		expect(guard?.id).toBe("guard");
		expect(guard?.shell).toBe("bash");
		expect(guard?.env).toEqual({
			MODE: "$" + "{{ inputs.mode }}",
			REPOSITORY_PRIVATE: "$" + "{{ github.event.repository.private }}",
		});
		for (const MODE of Object.keys(CHECKS))
			expect(runStep(guard, { ...allowed, MODE })).toMatchObject({ exitCode: 0, output: "" });
		const refused: Partial<Record<keyof typeof allowed, string[]>> = {
			MODE: ["", "NPM", "npm ", "sdks", "all", "npm\nsdk-rehearsal", `$(echo npm) ${MARKER}`, "*"],
			REPOSITORY_PRIVATE: ["true", ""],
			GITHUB_REPOSITORY: ["someone/rolebook", "rolebook-authz/rolebook-website", ""],
			GITHUB_EVENT_NAME: ["push", "pull_request", "schedule", "workflow_call"],
			GITHUB_REF: ["refs/heads/main2", "refs/tags/main", "refs/heads/feature", "main"],
			GITHUB_WORKFLOW_REF: [`rolebook-authz/rolebook/${WORKFLOW}@refs/heads/other`],
			GITHUB_SHA: ["", "b".repeat(40)],
			GITHUB_WORKFLOW_SHA: ["", "b".repeat(40)],
			RUNNER_ENVIRONMENT: ["self-hosted", ""],
			RUNNER_OS: ["macOS", "Windows"],
			RUNNER_ARCH: ["ARM64", "X86"],
		};
		expect(Object.keys(refused).sort()).toEqual(Object.keys(allowed).sort());
		for (const [name, values] of Object.entries(refused))
			for (const value of values) {
				const result = runStep(guard, { ...allowed, [name]: value });
				expect([name, value, result.exitCode]).toEqual([name, value, 1]);
				expect(result.output).toStartWith("::error::Refused: ");
				expect(result.output).not.toContain(MARKER);
			}
	}, 20_000);

	test("requires the checkout to be the dispatched commit before any of its code runs", () => {
		const checkout = stepIndex((step) => !!step.uses?.startsWith("actions/checkout@"));
		expect(checkout).toBe(1);
		const step = steps[checkout + 1];
		// A `git` that prints a fixed commit.
		const bin = directory();
		writeFileSync(join(bin, "git"), `#!/bin/sh\necho ${COMMIT}\n`, { mode: 0o755 });
		const run = (event: string, source: string) =>
			runStep(step, {
				PATH: `${bin}:${process.env.PATH}`,
				GITHUB_SHA: event,
				GITHUB_WORKFLOW_SHA: source,
			}).exitCode;
		expect(run(COMMIT, COMMIT)).toBe(0);
		expect(run("b".repeat(40), COMMIT)).toBe(1);
		expect(run(COMMIT, "b".repeat(40))).toBe(1);
	});

	test("the check step keeps the exit code and hands on the mode as data", () => {
		const step = steps[stepIndex(({ id }) => id === "check")];
		expect(step?.env).toEqual({ MODE: "$" + "{{ inputs.mode }}" });
		const bin = directory();
		writeFileSync(join(bin, "bun"), '#!/bin/sh\necho "$#:$2"\nexit "$CODE"\n', { mode: 0o755 });
		for (const CODE of ["0", "1", "2", "3"])
			expect(
				runStep(step, { PATH: `${bin}:${process.env.PATH}`, MODE: "npm; exit 0", CODE }),
			).toMatchObject({ exitCode: Number(CODE), output: "2:npm; exit 0\n" });
	});

	test("a run without a result gets a fixed summary and stays failed", () => {
		const step = steps.at(-1);
		expect(step?.if).toBe(
			"$" + "{{ (failure() || cancelled()) && steps.check.outputs.summary != 'written' }}",
		);
		expect(step).not.toHaveProperty("env");
		const { exitCode, summary } = runStep(step, {});
		expect(exitCode).toBe(0);
		expect(summary).toContain("This is not a pass.");
	});
});

const assets = Object.fromEntries(
	Object.values(assetNames(VERSION)).map((name) => [
		name,
		createHash("sha256").update(`built ${name}`).digest("hex"),
	]),
);
const inventory = parseInventory(read(".github/ci/release-inventory.json"));
const EXPECTED: Record<Mode, Expected> = {
	npm: { mode: "npm", commit: COMMIT, inventory },
	"sdk-rehearsal": { mode: "sdk-rehearsal", commit: COMMIT, version: VERSION, assets },
};
type Json = Record<string, any>;

/** What the driver prints. The driver's own suites check that a real report has this form. */
function passing(mode: Mode): Json {
	const common = {
		exitCode: 0,
		sourceCommit: COMMIT,
		failures: [],
		phases: CHECKS[mode].phases.map((phase) => ({ phase, durationMs: 1500, result: "passed" })),
	};
	if (mode === "npm")
		return {
			...common,
			schemaVersion: 1,
			ecosystem: "npm",
			node: NODE_IMAGE,
			npm: NPM.version,
			excluded: inventory.excluded,
			packages: inventory.published.map((entry) => ({
				...entry,
				integrity: `sha512-${"A".repeat(86)}==`,
				sourceCommit: "c".repeat(40),
			})),
		};
	return {
		...common,
		kind: "local-rehearsal",
		publishedRelease: false,
		sdk: {
			...emptyEvidence(VERSION),
			assets,
			go: { sum: `h1:${"A".repeat(43)}=`, goModSum: `h1:${"B".repeat(43)}=` },
			rust: {
				lockSha256: "d".repeat(64),
				dependencies: [TOKIO],
			},
		},
	};
}
const MODES = Object.keys(CHECKS) as Mode[];

function failing(mode: Mode, reason: Reason): Json {
	const [consumer] = CHECKS[mode].consumers;
	return {
		...passing(mode),
		exitCode: REASONS[reason],
		failures: [{ consumer, reason, subject: MARKER }],
	};
}

describe("the driver's report", () => {
	test("a complete report is evidence", () => {
		for (const mode of MODES) {
			const report = readReport(JSON.stringify(passing(mode)), 0, EXPECTED[mode]);
			expect(report?.exitCode).toBe(0);
			expect(report?.phases.map(({ phase }) => phase)).toEqual([...CHECKS[mode].phases]);
			expect(report?.evidence.length).toBeGreaterThan(5);
		}
	});

	test("a zero exit without complete, consistent evidence is refused", () => {
		// A path in the report and its new value. JSON leaves out an undefined one.
		type Edit = readonly [string, unknown];
		const { phases, packages } = passing("npm");
		const { images } = passing("sdk-rehearsal").sdk;
		const otherTokio = TOKIO.replace(TOKIO_VERSION, "0.0.0");
		const shared: Edit[] = [
			["results", { npm: 1 }],
			["diskUsedBytes", 0],
			["exitCode", 1],
			["exitCode", undefined],
			["sourceCommit", "b".repeat(40)],
			["sourceCommit", undefined],
			["failures", [{ consumer: "run", reason: "DISK_LOW" }]],
			["failures", undefined],
			["phases", undefined],
			["phases.0", null],
			["phases.0", phases[1]],
			["phases.0.phase", MARKER],
			["phases.0.result", "DISK_LOW"],
			["phases.0.result", MARKER],
			["phases.0.durationMs", -1],
			["phases.0.durationMs", "1"],
		];
		const own: Record<Mode, Edit[]> = {
			npm: [
				["kind", "local-rehearsal"],
				["publishedRelease", false],
				["sdk", {}],
				["schemaVersion", 2],
				["ecosystem", "all"],
				["phases", phases.slice(1)],
				["node", "node:latest"],
				["npm", "1.0.0"],
				[
					"excluded",
					[...inventory.excluded, { name: "@rolebook/unknown", reason: "no recorded release" }],
				],
				["packages", undefined],
				["packages", packages.slice(1)],
				["packages", packages.toReversed()],
				["packages.0", null],
				["packages.0.version", "9.9.9"],
				["packages.0.integrity", "sha512-x"],
				["packages.0.sourceCommit", MARKER],
			],
			"sdk-rehearsal": [
				["schemaVersion", 1],
				["ecosystem", "npm"],
				["packages", packages],
				["kind", "published"],
				["publishedRelease", true],
				["publishedRelease", undefined],
				["phases", passing("sdk-rehearsal").phases.slice(1)],
				["sdk", undefined],
				["sdk.go", undefined],
				["sdk.rust", undefined],
				["sdk.commit", "b".repeat(40)],
				["sdk.version", VERSION === "0.2.0" ? "0.1.0" : "0.2.0"],
				["sdk.images", { ...images, go: "golang:latest" }],
				["sdk.assets", { ...assets, "release.json": "f".repeat(64) }],
				["sdk.assets", { ...assets, extra: "f".repeat(64) }],
				["sdk.go.sum", MARKER],
				["sdk.go.goModSum", ""],
				["sdk.rust.lockSha256", MARKER],
				["sdk.rust.dependencies", []],
				["sdk.rust.dependencies", [TOKIO.replace("tokio@", "tokio-macros@")]],
				["sdk.rust.dependencies", [otherTokio]],
				["sdk.rust.dependencies", [TOKIO, TOKIO]],
				["sdk.rust.dependencies", [TOKIO, otherTokio]],
				["sdk.rust.dependencies", "tokio"],
				["sdk.rust.dependencies", [MARKER]],
			],
		};
		for (const mode of MODES) {
			for (const [path, value] of [...shared, ...own[mode]]) {
				const report = structuredClone(passing(mode));
				const keys = path.split(".");
				const last = keys.pop() ?? "";
				keys.reduce<Json>((parent, key) => parent[key], report)[last] = value;
				const read = readReport(JSON.stringify(report), 0, EXPECTED[mode]);
				expect({ path, value, read }).toEqual({ path, value, read: undefined });
			}
			const complete = JSON.stringify(passing(mode));
			for (const broken of ["", "null", "[]", complete.slice(0, -1), `${complete}{}`])
				expect(readReport(broken, 0, EXPECTED[mode])).toBeUndefined();
			const other = MODES.find((name) => name !== mode) ?? mode;
			expect(readReport(complete, 0, EXPECTED[other])).toBeUndefined();
		}
	});

	test("a failure keeps its reasons without the subject, and must match its exit code", () => {
		for (const mode of MODES) {
			for (const reason of ["INTEGRITY_MISMATCH", "DISK_LOW", "SDK_UNPUBLISHED"] as const) {
				const status = REASONS[reason];
				const report = readReport(JSON.stringify(failing(mode, reason)), status, EXPECTED[mode]);
				expect(report).toMatchObject({ failures: [{ consumer: "run", reason }], evidence: [] });
				expect(JSON.stringify(report)).not.toContain(MARKER);
			}
			// The driver has no commit when it cannot read the checkout.
			const { sourceCommit, ...unread } = failing(mode, "SOURCE_UNREADABLE");
			expect(sourceCommit).toBe(COMMIT);
			expect(readReport(JSON.stringify(unread), 2, EXPECTED[mode])).toBeDefined();
			for (const change of [
				{ exitCode: 1 },
				{ sourceCommit: "b".repeat(40) },
				{ failures: [] },
				{ failures: [null] },
				{ failures: [{ consumer: "run", reason: MARKER }] },
				{ failures: [{ consumer: MARKER, reason: "DISK_LOW" }] },
			])
				expect(
					readReport(
						JSON.stringify({ ...failing(mode, "DISK_LOW"), ...change }),
						2,
						EXPECTED[mode],
					),
				).toBeUndefined();
		}
	});
});

describe("SDK packaging", () => {
	test("takes one stable version that both manifests declare", () => {
		const python = (version: string) => `[project]\nversion = "${version}"\n`;
		const rust = (version: string) => `[package]\nversion = "${version}"\n`;
		expect(sdkVersion(read("sdks/python/pyproject.toml"), read("sdks/rust/Cargo.toml"))).toMatch(
			/^0\.\d+\.\d+$/,
		);
		expect(sdkVersion(python("0.2.3"), rust("0.2.3"))).toBe("0.2.3");
		for (const [first, second] of [
			["0.2.3", "0.2.4"],
			["1.0.0", "1.0.0"],
			["0.2.3-rc.1", "0.2.3-rc.1"],
		] as const)
			expect(() => sdkVersion(python(first), rust(second))).toThrow("SDK_VERSION_INVALID");
		expect(() => sdkVersion("", "")).toThrow("SDK_VERSION_INVALID");
	});
});

describe("disk samples", () => {
	test("reports one entry per device, with the lowest sample", async () => {
		const free = [50, 20, 40];
		let reads = 0;
		const machine = {
			sampleMs: 5,
			disk: (path: string) => ({
				device: path === "/other" ? 2 : 1,
				freeBytes: path === "/other" ? 7 : (free[reads++] ?? 30),
			}),
		};
		const filesystems = findFilesystems({ disk: () => ({ device: 1, freeBytes: 0 }) }, [
			{ label: "checkout", path: "/a" },
			{ label: "Docker data", path: "/b" },
		]);
		expect(filesystems).toEqual([{ label: "checkout, Docker data", path: "/a" }]);
		const stop = sampleDisk(machine, [...filesystems, { label: "other", path: "/other" }]);
		while (reads < 4) await Bun.sleep(1);
		const [first, second] = stop();
		expect(first).toMatchObject({ start: 50, lowest: 20, end: 30 });
		expect(first?.samples).toBe(reads);
		expect(second).toMatchObject({ label: "other", start: 7, lowest: 7, end: 7 });
	});

	test("a sample that cannot be read is not reported as free space", () => {
		let readable = true;
		const stop = sampleDisk(
			{
				sampleMs: 60_000,
				disk: () => {
					if (!readable) throw new Error("statfs");
					return { device: 1, freeBytes: 9 };
				},
			},
			[{ label: "checkout", path: "/a" }],
		);
		readable = false;
		expect(stop()).toEqual([
			{ label: "checkout", start: 9, lowest: 9, end: undefined, samples: 1 },
		]);
	});
});

describe("the driver process", () => {
	const options = (change: Partial<Parameters<typeof runDriver>[2]> = {}) => ({
		cwd: directory(),
		env: { PATH: process.env.PATH ?? "" },
		timeoutMs: 20_000,
		graceMs: 20_000,
		maxOutputBytes: 1024,
		signal: new AbortController().signal,
		...change,
	});

	test("keeps the exit code, also when the output is too long", async () => {
		expect(await runDriver("sh", ["-c", "echo report; exit 3"], options())).toEqual({
			status: 3,
			stdout: "report\n",
			timedOut: false,
			truncated: false,
		});
		expect(
			await runDriver("sh", ["-c", "echo report; exit 1"], options({ maxOutputBytes: 3 })),
		).toEqual({ status: 1, stdout: "", timedOut: false, truncated: true });
		await expect(runDriver("./absent", [], options())).rejects.toMatchObject({ code: "ENOENT" });
	});

	// The inner shell stands for the driver behind `bun run`.
	test("lets the driver clean up after an interrupt", async () => {
		const stop = new AbortController();
		const path = join(directory(), "runner temp");
		mkdirSync(path);
		const running = runDriver(
			"sh",
			[
				"-c",
				`trap : INT; sh -c 'trap "echo cleaned; exit 2" INT; touch ready; while :; do sleep 0.05; done'; exit $?`,
			],
			options({ cwd: path, signal: stop.signal }),
		);
		while (!existsSync(join(path, "ready"))) await Bun.sleep(5);
		stop.abort();
		expect(await running).toMatchObject({ status: 2, stdout: "cleaned\n", timedOut: false });
	});

	test("kills a driver that ignores the interrupt after a timeout", async () => {
		const result = await runDriver(
			"sh",
			["-c", `sh -c 'trap "" INT; while :; do sleep 0.05; done'; exit $?`],
			options({ timeoutMs: 300, graceMs: 100 }),
		);
		expect(result).toMatchObject({ status: null, timedOut: true });
	});
});

describe("a run", () => {
	const done = (stdout = "", change: Partial<ChildResult> = {}): ChildResult => ({
		status: 0,
		signal: null,
		stdout,
		stderr: "",
		timedOut: false,
		truncated: false,
		...change,
	});
	type Options = {
		mode?: Mode;
		env?: Record<string, string | undefined>;
		execute?: (
			name: string,
			args: readonly string[],
			interrupt: () => void,
		) => ChildResult | Error | undefined;
		driver?: (interrupt: () => void) => Partial<DriverResult>;
		machine?: Partial<Machine>;
		before?: (root: string) => void;
	};

	async function verify(options: Options = {}) {
		const mode = options.mode ?? "npm";
		const base = directory();
		const [checkout, runner] = [join(base, "checkout"), join(base, "temp")];
		for (const path of [
			"sdks/python/pyproject.toml",
			"sdks/rust/Cargo.toml",
			".github/ci/release-inventory.json",
		]) {
			mkdirSync(dirname(join(checkout, path)), { recursive: true });
			writeFileSync(join(checkout, path), read(path));
		}
		mkdirSync(runner);
		options.before?.(checkout);
		const calls: { name: string; args: readonly string[]; env: Record<string, string> }[] = [];
		const logs: string[] = [];
		let interrupt = () => {};
		let released = false;
		let driven: Parameters<Machine["drive"]> | undefined;
		const machine: Machine = {
			root: checkout,
			env: {
				PATH: "/bin",
				HOME: "/home/runner",
				GITHUB_SHA: COMMIT,
				RUNNER_TEMP: runner,
				GITHUB_STEP_SUMMARY: join(base, "summary"),
				GITHUB_OUTPUT: join(base, "output"),
				GITHUB_TOKEN: MARKER,
				ACTIONS_RUNTIME_TOKEN: MARKER,
				LD_LIBRARY_PATH: "/python/lib",
				ImageOS: "ubuntu24",
				ImageVersion: "20261129.29.1",
				...options.env,
			},
			execute: async (name, args, { env, signal }) => {
				calls.push({ name, args, env });
				const answer = options.execute?.(name, args, () => interrupt());
				if (answer instanceof Error) throw answer;
				if (signal?.aborted) throw signal.reason;
				if (answer) return answer;
				if (name === "docker")
					return done(args[0] === "info" ? "/var/lib/docker\n" : "linux/amd64 28.0.4\n");
				if (args[0] === "--version")
					return done(name === "cargo" ? "cargo 1.96.0 (abc)\n" : "Python 3.13.9\n");
				if (args.includes("build")) mkdirSync(join(checkout, "sdks/python/dist"));
				if (args.includes("prepare")) {
					const output = args.at(-1) ?? "";
					mkdirSync(output);
					for (const asset of Object.keys(assets))
						writeFileSync(join(output, asset), `built ${asset}`);
				}
				return done(`log of ${args.join(" ")}\n`);
			},
			drive: async (...call) => {
				driven = call;
				const result = {
					status: 0,
					stdout: JSON.stringify(passing(mode)),
					timedOut: false,
					truncated: false,
					...options.driver?.(() => interrupt()),
				};
				return result;
			},
			remove: currentMachine(checkout).remove,
			disk: () => ({ device: 1, freeBytes: 12 * GIB }),
			sampleMs: 1000,
			log: (line) => void logs.push(line),
			onInterrupt: (stop) => {
				interrupt = stop;
				return () => {
					released = true;
				};
			},
			...options.machine,
		};
		const code = await runVerification([mode], machine);
		const file = (name: string) =>
			existsSync(join(base, name)) ? readFileSync(join(base, name), "utf8") : "";
		expect(released).toBe(true);
		return {
			code,
			calls,
			driven,
			checkout,
			logs: logs.join("\n"),
			summary: file("summary"),
			output: file("output"),
			left: readdirSync(runner),
		};
	}

	test("passes the npm check with only the settings that it needs", async () => {
		const { code, calls, driven, summary, output, left } = await verify();
		expect(code).toBe(0);
		expect(output).toBe("summary=written\n");
		expect(left).toEqual([]);
		expect([driven?.[0], ...(driven?.[1] ?? [])]).toEqual([...CHECKS.npm.command]);
		expect(driven?.[2].cwd).toEndWith("/checkout");
		for (const env of [driven?.[2].env ?? {}, ...calls.map((call) => call.env)])
			expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "TMPDIR"]);
		expect(calls.map(({ name }) => name)).toEqual(["docker", "docker"]);
		expect(summary).toContain("### Published npm packages: passed");
		expect(summary).toContain("| Runner image | ubuntu24 20261129.29.1 |");
		expect(summary).toContain("| Docker | 28.0.4 |");
		expect(summary).toContain(`| Source commit | ${COMMIT} |`);
		expect(summary).toContain("| run the check | exit code 0 |");
		expect(summary).toContain("checkout, temporary files, Docker data");
		for (const { name, version } of inventory.published)
			expect(summary).toContain(`| ${name} ${version} |`);
		expect(summary).not.toContain("publishedRelease");
	});

	test("rehearses the SDKs on assets that it built and removes only its build files", async () => {
		const { code, calls, driven, summary, logs, left, checkout } = await verify({
			mode: "sdk-rehearsal",
		});
		expect(code).toBe(0);
		expect(left).toEqual([]);
		expect(existsSync(join(checkout, "sdks/python/dist"))).toBe(false);
		expect(existsSync(join(checkout, "sdks/python/pyproject.toml"))).toBe(true);
		const [script, assetsDirectory] = driven?.[1] ?? [];
		expect(script).toBe("tests/published-consumers/rehearse-sdks.ts");
		expect(assetsDirectory).toEndWith("/assets");
		const cargo = calls.find(({ name, args }) => name === "cargo" && args[0] === "package");
		const scratch = dirname(assetsDirectory ?? "");
		expect(cargo?.env).toEqual({
			PATH: "/bin",
			HOME: "/home/runner",
			TMPDIR: `${scratch}/build/tmp`,
			PIP_CACHE_DIR: `${scratch}/build/pip`,
			CARGO_HOME: `${scratch}/build/cargo`,
			CARGO_TARGET_DIR: `${scratch}/build/target`,
			CARGO_INCREMENTAL: "0",
			LD_LIBRARY_PATH: "/python/lib",
		});
		// The build environment's Python runs everything after the command that creates it.
		expect(calls.filter(({ name }) => name === "python").map(({ args }) => args[0])).toEqual([
			"--version",
			"-m",
		]);
		expect(calls.filter(({ name }) => name.endsWith("/environment/bin/python"))).toHaveLength(5);
		expect(summary).toContain("### SDK rehearsal, not a published release: passed");
		expect(summary).toContain("| publishedRelease | `false` |");
		for (const row of ["package Python", "package Rust", "assemble SDK assets", "run the check"])
			expect(summary).toContain(`| ${row} |`);
		expect(summary).toContain("| rust: build offline | passed | 1.5 s |");
		expect(summary).toContain(`| release.json | ${assets["release.json"]} |`);
		expect(logs).toContain("log of package --locked");
		expect(summary).not.toContain("log of");
	});

	test("keeps each exit code of the check and names its outcome", async () => {
		const cases = [
			["INTEGRITY_MISMATCH", 1, "failed"],
			["DISK_LOW", 2, "inconclusive"],
			["SDK_UNPUBLISHED", 3, "unpublished"],
		] as const;
		for (const mode of MODES)
			for (const [reason, status, outcome] of cases) {
				const { code, summary, logs } = await verify({
					mode,
					driver: () => ({ status, stdout: JSON.stringify(failing(mode, reason)) }),
				});
				expect(code).toBe(status);
				expect(summary).toContain(`: ${outcome}\n`);
				expect(summary).toContain(`| run | \`${reason}\` |`);
				expect(summary + logs).not.toContain(MARKER);
			}
	});

	test("never passes on evidence that is missing, cut off or late", async () => {
		const failure = JSON.stringify(failing("npm", "INTEGRITY_MISMATCH"));
		const cases: [Partial<DriverResult>, number, string][] = [
			[{ stdout: "" }, 2, "EVIDENCE_INVALID"],
			[{ stdout: MARKER, status: 1 }, 1, "EVIDENCE_INVALID"],
			[{ stdout: failure }, 2, "EVIDENCE_INVALID"],
			[{ status: 1 }, 1, "EVIDENCE_INVALID"],
			[{ status: 139 }, 139, "EVIDENCE_INVALID"],
			[{ status: null }, 2, "EVIDENCE_INVALID"],
			[{ truncated: true }, 2, "EVIDENCE_INVALID"],
			[{ truncated: true, status: 3 }, 3, "EVIDENCE_INVALID"],
			[{ timedOut: true }, 2, "DRIVER_TIMEOUT"],
			[{ timedOut: true, status: null }, 2, "DRIVER_TIMEOUT"],
		];
		for (const [result, expected, reason] of cases) {
			const { code, summary, logs } = await verify({ driver: () => result });
			expect([result, code]).toEqual([result, expected]);
			expect(summary).toContain("### Published npm packages: inconclusive");
			expect(summary).toContain(`Stopped: \`${reason}\``);
			expect(summary).not.toContain("built from");
			expect(summary + logs).not.toContain(MARKER);
		}
	});

	test("an interrupt is never a pass", async () => {
		const during = await verify({
			driver: (interrupt) => {
				interrupt();
				return {};
			},
		});
		expect(during.code).toBe(2);
		expect(during.summary).toContain("Stopped: `INTERRUPTED`");
		const packaging = await verify({
			mode: "sdk-rehearsal",
			execute: (name, args, interrupt) => {
				if (name === "cargo" && args[0] === "package") interrupt();
				return undefined;
			},
		});
		expect(packaging.code).toBe(2);
		expect(packaging.driven).toBeUndefined();
		expect(packaging.summary).toContain("Stopped: `INTERRUPTED`");
		expect(packaging.left).toEqual([]);
	});

	test("stops before the check without Docker, space, tools or a clean checkout", async () => {
		const docker =
			(answer: ChildResult | Error, info?: string) => (name: string, args: readonly string[]) =>
				name !== "docker"
					? undefined
					: info && args[0] === "info"
						? done(info)
						: info
							? undefined
							: answer;
		const cases: [string, Options][] = [
			["DOCKER_UNAVAILABLE", { execute: docker(new Error("spawn docker")) }],
			["DOCKER_UNAVAILABLE", { execute: docker(done("linux/amd64 28.0.4", { truncated: true })) }],
			["DOCKER_UNAVAILABLE", { execute: docker(done("linux/amd64 28.0.4", { timedOut: true })) }],
			["DOCKER_UNAVAILABLE", { execute: docker(done("", { status: 1 })) }],
			["DOCKER_UNAVAILABLE", { execute: docker(done("linux/arm64 28.0.4\n")) }],
			["DOCKER_UNAVAILABLE", { execute: docker(done(`linux/amd64 28.0.4 ${MARKER}\n`)) }],
			["DOCKER_UNAVAILABLE", { execute: docker(done(), "relative\n") }],
			["DISK_LOW", { machine: { disk: () => ({ device: 1, freeBytes: 7 * GIB }) } }],
			[
				"INTERNAL_ERROR",
				{
					machine: {
						disk: () => {
							throw new Error("statfs");
						},
					},
				},
			],
			["ENVIRONMENT_INVALID", { env: { GITHUB_SHA: MARKER } }],
			["ENVIRONMENT_INVALID", { env: { RUNNER_TEMP: undefined } }],
			[
				"WORKSPACE_NOT_CLEAN",
				{ before: (path) => mkdirSync(join(path, "sdks/python/dist"), { recursive: true }) },
			],
			[
				"SDK_VERSION_INVALID",
				{ before: (path) => writeFileSync(join(path, "sdks/rust/Cargo.toml"), "") },
			],
			[
				"TOOL_VERSION_MISMATCH",
				{ execute: (name) => (name === "cargo" ? done("cargo 1.95.0 (abc)\n") : undefined) },
			],
		];
		for (const [reason, options] of cases) {
			const result = await verify({ mode: "sdk-rehearsal", ...options });
			expect([reason, result.code]).toEqual([reason, 2]);
			expect(result.summary).toContain(`Stopped: \`${reason}\``);
			expect(result.summary).toContain("| Exit code of the check | did not run |");
			expect(result.summary).not.toContain(MARKER);
			expect(result.driven).toBeUndefined();
			expect(result.left).toEqual([]);
			// Files that were there before the run stay.
			if (reason === "WORKSPACE_NOT_CLEAN")
				expect(existsSync(join(result.checkout, "sdks/python/dist"))).toBe(true);
		}
	});

	test("a failed build names its step, keeps its log private and cleans up", async () => {
		for (const answer of [
			done("", { status: 101, stderr: MARKER }),
			done("", { timedOut: true, stderr: MARKER }),
			done("", { truncated: true, stderr: MARKER }),
			new Error("spawn cargo"),
		]) {
			const { code, summary, logs, left, checkout, driven } = await verify({
				mode: "sdk-rehearsal",
				env: { LD_LIBRARY_PATH: undefined, ImageVersion: MARKER },
				execute: (name, args) => (name === "cargo" && args[0] === "package" ? answer : undefined),
			});
			expect(code).toBe(2);
			expect(driven).toBeUndefined();
			expect(summary).toContain("Stopped: `PACKAGING_FAILED` (package the Rust crate)");
			expect(summary).toContain("| package Rust | stopped |");
			expect(summary).toContain("| Runner image | not reported |");
			expect(summary).not.toContain(MARKER);
			expect(logs.includes(MARKER)).toBe(!(answer instanceof Error));
			expect(left).toEqual([]);
			expect(existsSync(join(checkout, "sdks/python/dist"))).toBe(false);
		}
	});

	test("scratch removal cannot hide a failure or leave a pass", async () => {
		const machine = {
			remove: () => {
				throw new Error("cleanup");
			},
		};
		const pass = await verify({ machine });
		expect(pass.code).toBe(2);
		expect(pass.summary).toContain("Stopped: `CLEANUP_FAILED`");
		expect(pass.summary).not.toContain("built from");
		const fail = await verify({
			machine,
			driver: () => ({ status: 1, stdout: JSON.stringify(failing("npm", "INTEGRITY_MISMATCH")) }),
		});
		expect(fail.code).toBe(1);
		expect(fail.summary).toContain("INTEGRITY_MISMATCH");
		expect(fail.summary).not.toContain("CLEANUP_FAILED");
		for (const result of [pass, fail]) expect(result.logs).toContain("could not be removed");
	});

	test("a cleanup error leaves the build failure intact and still tries every output", async () => {
		for (const failed of [false, true]) {
			const paths: string[] = [];
			const result = await verify({
				mode: "sdk-rehearsal",
				execute: (name, args) =>
					failed && name === "cargo" && args[0] === "package"
						? done("", { status: 101 })
						: undefined,
				machine: {
					remove: (path) => {
						paths.push(path);
						if (paths.length === 1) throw new Error("cleanup");
						rmSync(path, { recursive: true, force: true });
					},
				},
			});
			expect(result.code).toBe(2);
			expect(result.driven).toBeUndefined();
			expect(result.summary).toContain(
				failed
					? "Stopped: `PACKAGING_FAILED` (package the Rust crate)"
					: "Stopped: `CLEANUP_FAILED`",
			);
			expect(result.logs).toContain("could not be removed");
			expect(paths.slice(1, -1)).toEqual(
				["dist", "build", "src/rolebook.egg-info"].map((name) =>
					join(result.checkout, "sdks/python", name),
				),
			);
			expect(existsSync(join(result.checkout, "sdks/python/dist"))).toBe(false);
			expect(result.left).toEqual([]);
		}
	});

	test("the driver reports an invalid npm inventory before the independent comparison", async () => {
		const result = await verify({
			before: (path) => writeFileSync(join(path, ".github/ci/release-inventory.json"), "{}"),
			driver: () => ({ status: 1, stdout: JSON.stringify(failing("npm", "INVENTORY_INVALID")) }),
		});
		expect(result.code).toBe(1);
		expect(result.summary).toContain("INVENTORY_INVALID");
	});

	test("a pass without a summary is not a pass, and a failure keeps its code", async () => {
		const env = { GITHUB_STEP_SUMMARY: undefined };
		const unwritten = await verify({ env });
		expect([unwritten.code, unwritten.output]).toEqual([2, ""]);
		const failed = await verify({
			env,
			driver: () => ({ status: 1, stdout: JSON.stringify(failing("npm", "PEER_CONFLICT")) }),
		});
		expect(failed.code).toBe(1);
	});

	test("the command refuses anything but one known mode", async () => {
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			for (const argv of [[], ["sdks"], ["npm", "npm"]])
				expect(await runVerification(argv, currentMachine(root))).toBe(1);
			expect(log).toHaveBeenCalledTimes(3);
		} finally {
			log.mockRestore();
		}
	});

	test("the real machine reads disks and releases both interrupt handlers", () => {
		const machine = currentMachine(root);
		expect(machine.disk(root).freeBytes).toBeGreaterThan(0);
		const stop = () => {};
		const release = machine.onInterrupt(stop);
		expect(process.listeners("SIGINT")).toContain(stop);
		expect(process.listeners("SIGTERM")).toContain(stop);
		release();
		expect(process.listeners("SIGINT")).not.toContain(stop);
		expect(process.listeners("SIGTERM")).not.toContain(stop);
	});
});
