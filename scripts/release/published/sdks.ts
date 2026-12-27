/** Installs one SDK release into a clean Python, Go and Rust consumer and runs its contract checks. */
import { createHash } from "node:crypto";
import { chownSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CheckError } from "./container/task";
import {
	type Contract,
	checkContract,
	readContract,
	requireSuccess,
	type StageResult,
} from "./contract";
import type { Mount } from "./docker";
import { readStageFile } from "./files";
import { assetNames, downloadAsset, type Release, readRelease } from "./github";
import { type Context, type NpmOutcome, PULL_TIMEOUT, phase, settleAll, toCheckError } from "./npm";
import { aggregate, REASONS } from "./reasons";
import {
	cargoManifest,
	checkCargoLock,
	checkGoBuild,
	checkGoDatabase,
	checkGoModule,
	checkGoSettings,
	checkPythonInstall,
	GO_MODULE,
	goLookupPath,
	RUST_CONSUMER,
} from "./sdk-checks";

/** The runtimes of the SDK CI jobs, for linux/amd64 and linux/arm64, pinned by image index. */
export const RUNTIMES = {
	python: {
		version: "3.13.9",
		image:
			"python:3.13.9-slim-bookworm@sha256:b685a4fa58bb19d1814d78a1ec0f0208f351452724f78b20212c984d6e124a34",
	},
	// The full images, because they have Git, a C compiler, CA roots and the Python for stage.py.
	go: {
		version: "1.27.3",
		image:
			"golang:1.27.3-bookworm@sha256:dc0963f32053e4bc451d24d87e3892d42d01021b61f093e98eb95c0352bb84b0",
	},
	rust: {
		version: "1.96.0",
		image:
			"rust:1.96.0-bookworm@sha256:5e2214abe154fe26e39f64488952e5c991eeed1d6d6da7cc8381ae83927f0cfc",
	},
} as const;

export type SdkId = keyof typeof RUNTIMES;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const HOME = "/tmp";
const SOURCES = {
	corpus: "sdks/conformance/decision-service-v1.json",
	releaseTool: "sdks/release/release.py",
};

export type SdkSources = {
	contract: Contract;
	releaseTool: string;
	programs: { python: string; installed: string; go: string; rust: string };
	stage: string;
};
export type SdkEvidence = {
	version: string;
	commit?: string;
	images: Record<SdkId, string>;
	assets: Record<string, string>;
	go?: { sum: string; goModSum: string };
	rust?: { lockSha256: string; dependencies: string[] };
};
export type SdkOutcome = Pick<NpmOutcome, "exitCode" | "failures">;

/**
 * Where Go and Cargo find the release. The published check always uses `PUBLISHED`. Only the local
 * rehearsal in `tests/published-consumers/` passes something else.
 */
export type Origins = {
	/** The commit that the Go and Rust tags identify. The default is the release commit. */
	commit?: string;
	mounts: Mount[];
	files: Record<string, string>;
	git: Record<string, string>;
	cargo: Record<string, string>;
	go: { settings: Record<string, string>; database: boolean };
};
const PUBLISHED: Origins = {
	mounts: [],
	files: {},
	git: {},
	cargo: {},
	go: { settings: {}, database: true },
};

export function readSdkSources(read: (path: string) => string): SdkSources {
	const programs = "scripts/release/published/consumer";
	return {
		contract: readContract(read(SOURCES.corpus)),
		releaseTool: read(SOURCES.releaseTool),
		programs: {
			python: read(`${programs}/python/main.py`),
			installed: read(`${programs}/python/installed.py`),
			go: read(`${programs}/go/main.go`),
			rust: read(`${programs}/rust/main.rs`),
		},
		stage: read("scripts/release/published/container/stage.py"),
	};
}

export type Command = {
	id: string;
	argv: string[];
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
};
type Step = {
	/** Files under `/inputs`, which is always read-only. */
	files: Record<string, string>;
	mounts: Mount[];
	commands: Command[];
	responses?: Contract["responses"];
};

const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The containers of one consumer. It shares no directory with another consumer. */
export class SdkStages {
	readonly #context: Context;
	readonly #sources: SdkSources;
	readonly #id: string;
	readonly #image: string;
	readonly #directory: string;

	constructor(context: Context, sources: SdkSources, id: string, image: string) {
		this.#context = context;
		this.#sources = sources;
		this.#id = id;
		this.#image = image;
		this.#directory = join(context.scratch, `sdk-${id}`);
		mkdirSync(this.#directory);
	}

	phase<T>(name: string, work: () => Promise<T>): Promise<T> {
		return phase(this.#context.phases, `${this.#id}: ${name}`, work);
	}

	/** A directory that one stage may write and a later stage only reads. */
	storage(name: string): string {
		const directory = join(this.#directory, name);
		mkdirSync(directory);
		const { owner } = this.#context;
		if (owner !== undefined) chownSync(directory, owner, owner);
		return directory;
	}

	async run(script: "acquire" | "install" | "execute", step: Step): Promise<StageResult> {
		const inputs = join(this.#directory, `${script}-inputs`);
		const mounts = [{ source: inputs, target: "/inputs" }, ...step.mounts];
		const request = {
			// Only acquisition has a network. Every other stage first proves that it is isolated.
			isolation: script !== "acquire" && {
				mounts: mounts.map(({ target }) => target),
				readOnly: mounts.filter(({ writable }) => !writable).map(({ target }) => target),
			},
			commands: step.commands,
			responses: step.responses ?? [],
		};
		const files = {
			...step.files,
			"scripts/stage.py": this.#sources.stage,
			"request.json": JSON.stringify(request),
		};
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(inputs, path)), { recursive: true });
			writeFileSync(join(inputs, path), text);
		}
		const result = await this.#context.docker.stage({
			id: `${this.#id}-${script}`,
			script,
			program: {
				image: this.#image,
				command: ["python3", "-I", "-B", "/inputs/scripts/stage.py"],
			},
			mounts,
			timeoutMs: step.commands.reduce((sum, { timeoutMs }) => sum + timeoutMs, MINUTE),
		});
		return result as StageResult;
	}

	/** Runs the installed client against the stub, both on the loopback of one offline container. */
	async execute(
		consumer: string,
		program: string[],
		before: { files: Record<string, string>; commands: Command[] },
		check: (commands: StageResult["commands"]) => void = () => {},
	): Promise<void> {
		const { contract } = this.#sources;
		await this.phase("execute offline", async () => {
			const client: Command = {
				id: "client",
				argv: [...program, "{stub}", ...contract.args],
				cwd: "/tmp",
				env: { PATH, HOME },
				timeoutMs: 30 * SECOND,
			};
			const result = await this.run("execute", {
				files: before.files,
				mounts: [{ source: consumer, target: "/consumer" }],
				commands: [...before.commands, client],
				responses: contract.responses,
			});
			check(result?.commands);
			checkContract(contract, result);
		});
	}
}

/** Runs the trusted checkout's own release check on the downloaded files, without a network. */
export async function verifyAssets(
	context: Context,
	sources: SdkSources,
	{ version, commit }: Pick<Release, "version" | "commit">,
	assets: string,
): Promise<void> {
	const stages = new SdkStages(context, sources, "release", RUNTIMES.python.image);
	await stages.phase("verify assets offline", async () => {
		const tool = `/inputs/${SOURCES.releaseTool}`;
		const identity = ["--version", version, "--commit", commit, "--output", "/assets"];
		const { commands } = await stages.run("install", {
			files: { [SOURCES.releaseTool]: sources.releaseTool },
			mounts: [{ source: assets, target: "/assets" }],
			commands: [
				{
					id: "verify",
					argv: ["python3", "-I", "-B", tool, "verify", ...identity],
					cwd: "/tmp",
					env: { PATH, HOME },
					timeoutMs: MINUTE,
				},
			],
		});
		requireSuccess(commands, "verify", "SDK_ASSET_MISMATCH");
	});
}

async function verifyPython(
	stages: SdkStages,
	sources: SdkSources,
	version: string,
	assets: string,
	wheelSha256: string,
): Promise<void> {
	const consumer = stages.storage("consumer");
	const env = { PATH, HOME, PIP_CONFIG_FILE: "/dev/null" };
	const python = "/consumer/venv/bin/python";
	await stages.phase("install offline", async () => {
		const { commands } = await stages.run("install", {
			files: {},
			mounts: [
				{ source: assets, target: "/assets" },
				{ source: consumer, target: "/consumer", writable: true },
			],
			commands: [
				{
					id: "environment",
					argv: ["python3", "-I", "-m", "venv", "--without-pip", "/consumer/venv"],
					cwd: "/tmp",
					env,
					timeoutMs: MINUTE,
				},
				{
					id: "install",
					argv: [
						"python3",
						"-I",
						"-m",
						"pip",
						"--python",
						python,
						"install",
						"--no-index",
						"--no-deps",
						"--no-cache-dir",
						"--no-input",
						"--only-binary=:all:",
						"--disable-pip-version-check",
						`/assets/${assetNames(version).wheel}`,
					],
					cwd: "/tmp",
					env,
					timeoutMs: 2 * MINUTE,
				},
			],
		});
		requireSuccess(commands, "environment", "SDK_INSTALL_FAILED");
		requireSuccess(commands, "install", "SDK_INSTALL_FAILED");
	});
	await stages.execute(
		consumer,
		[python, "-I", "-B", "/inputs/consumer/main.py"],
		{
			files: {
				"consumer/main.py": sources.programs.python,
				"consumer/installed.py": sources.programs.installed,
			},
			commands: [
				{
					id: "installed",
					argv: [python, "-I", "-B", "/inputs/consumer/installed.py"],
					cwd: "/tmp",
					env: { PATH, HOME },
					timeoutMs: 30 * SECOND,
				},
			],
		},
		(commands) => {
			const { stdout } = requireSuccess(commands, "installed", "SDK_INSTALL_FAILED");
			checkPythonInstall(stdout, { version, wheelSha256 }, RUNTIMES.python.version);
		},
	);
}

/** Reads the repository itself over HTTPS, and checks the result with the public database. */
export const GO_SETTINGS = {
	GOPROXY: "direct",
	GOSUMDB: "sum.golang.org",
	GOWORK: "off",
	GOTOOLCHAIN: "local",
	GOFLAGS: "-modcacherw",
	GOAUTH: "off",
	GOPRIVATE: "",
	GONOPROXY: "",
	GONOSUMDB: "",
	GOINSECURE: "",
	GOVCS: "",
};
const GO_ENV = {
	PATH: `/usr/local/go/bin:${PATH}`,
	HOME,
	GOPATH: "/tmp/go",
	GOMODCACHE: "/work/modules",
	GOENV: "off",
	CGO_ENABLED: "0",
};
const GIT_ENV = {
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_TERMINAL_PROMPT: "0",
	GIT_ALLOW_PROTOCOL: "https",
};

async function verifyGo(
	stages: SdkStages,
	sources: SdkSources,
	release: Pick<Release, "version" | "commit">,
	origins: Origins,
): Promise<NonNullable<SdkEvidence["go"]>> {
	const { version } = release;
	const work = stages.storage("work");
	const settings = { ...GO_SETTINGS, ...origins.go.settings };
	const module = await stages.phase("acquire and verify", async () => {
		const env = { ...GO_ENV, ...GIT_ENV, ...origins.git, GOCACHE: "/work/cache", ...settings };
		const { commands } = await stages.run("acquire", {
			files: origins.files,
			mounts: [{ source: work, target: "/work", writable: true }, ...origins.mounts],
			commands: [
				{
					id: "settings",
					argv: ["go", "env", "-json"],
					cwd: "/tmp",
					env,
					timeoutMs: 30 * SECOND,
				},
				{
					id: "download",
					argv: ["go", "mod", "download", "-json", `${GO_MODULE}@v${version}`],
					cwd: "/tmp",
					env,
					timeoutMs: 2 * MINUTE,
				},
			],
		});
		const { stdout } = requireSuccess(commands, "settings", "TOOL_SETTINGS_MISMATCH");
		checkGoSettings(stdout, RUNTIMES.go.version, settings);
		const download = commands.download;
		if (!download) throw new CheckError("STAGE_CRASHED");
		const found = checkGoModule(download, release);
		if (origins.go.database)
			checkGoDatabase(readStageFile(join(work, "modules", goLookupPath(version))), version, found);
		return found;
	});
	const consumer = stages.storage("consumer");
	await stages.phase("build offline", async () => {
		const env = {
			...GO_ENV,
			...GO_SETTINGS,
			GOPROXY: "off",
			GOFLAGS: "-mod=readonly",
			GOCACHE: "/consumer/cache",
			GOTMPDIR: "/consumer",
		};
		const command = (id: string, timeoutMs: number, ...args: string[]): Command => ({
			id,
			argv: ["go", ...args],
			cwd: "/inputs/consumer",
			env,
			timeoutMs,
		});
		const { commands } = await stages.run("install", {
			files: {
				"consumer/go.mod": `module rolebook-published-go\n\ngo 1.27\n\nrequire ${GO_MODULE} v${version}\n`,
				// The checked sums, so the offline build accepts no other bytes.
				"consumer/go.sum": `${GO_MODULE} v${version} ${module.sum}\n${GO_MODULE} v${version}/go.mod ${module.goModSum}\n`,
				"consumer/main.go": sources.programs.go,
			},
			mounts: [
				{ source: work, target: "/work" },
				{ source: consumer, target: "/consumer", writable: true },
			],
			commands: [
				command("verify", MINUTE, "mod", "verify"),
				command("build", 5 * MINUTE, "build", "-trimpath", "-o", "/consumer/client", "."),
				command("version", 30 * SECOND, "version", "-m", "-json", "/consumer/client"),
			],
		});
		requireSuccess(commands, "verify", "GO_CHECKSUM_MISMATCH");
		requireSuccess(commands, "build", "SDK_INSTALL_FAILED");
		const { stdout } = requireSuccess(commands, "version", "SDK_INSTALL_FAILED");
		checkGoBuild(stdout, version, module);
	});
	await stages.execute(consumer, ["/consumer/client"], { files: {}, commands: [] });
	return module;
}

async function verifyRust(
	stages: SdkStages,
	sources: SdkSources,
	release: Pick<Release, "version" | "commit">,
	origins: Origins,
): Promise<NonNullable<SdkEvidence["rust"]>> {
	const work = stages.storage("work");
	const files = {
		"consumer/Cargo.toml": cargoManifest(release.version),
		"consumer/src/main.rs": sources.programs.rust,
	};
	const env = {
		PATH: `/usr/local/cargo/bin:${PATH}`,
		HOME,
		RUSTUP_HOME: "/usr/local/rustup",
		CARGO_HOME: "/work/cargo",
		CARGO_TERM_COLOR: "never",
	};
	const acquired = await stages.phase("acquire and verify", async () => {
		const { commands } = await stages.run("acquire", {
			files: { ...origins.files, ...files },
			mounts: [{ source: work, target: "/work", writable: true }, ...origins.mounts],
			commands: [
				{ id: "version", argv: ["cargo", "--version"], cwd: "/tmp", env, timeoutMs: 30 * SECOND },
				{
					id: "copy",
					argv: ["cp", "-R", "/inputs/consumer", "/work/project"],
					cwd: "/tmp",
					env,
					timeoutMs: 30 * SECOND,
				},
				{
					id: "fetch",
					argv: ["cargo", "fetch", "--target", "host-tuple"],
					cwd: "/work/project",
					env: { ...env, ...GIT_ENV, ...origins.git, ...origins.cargo },
					timeoutMs: 5 * MINUTE,
				},
			],
		});
		const { stdout } = requireSuccess(commands, "version", "TOOL_VERSION_MISMATCH");
		if (!stdout.startsWith(`cargo ${RUNTIMES.rust.version} `))
			throw new CheckError("TOOL_VERSION_MISMATCH");
		requireSuccess(commands, "copy", "STAGE_CRASHED");
		// A failed fetch is inconclusive, unless Cargo got other bytes than the index lists.
		const mismatch = /failed to verify the checksum/.test(commands.fetch?.stderr ?? "");
		requireSuccess(commands, "fetch", mismatch ? "RUST_CHECKSUM_MISMATCH" : "RUST_FETCH_FAILED");
		const lock = readStageFile(join(work, "project/Cargo.lock"));
		return { lock: lock ?? "", dependencies: checkCargoLock(lock, release) };
	});
	const consumer = stages.storage("consumer");
	await stages.phase("build offline", async () => {
		const { commands } = await stages.run("install", {
			// The text that passed the check, not the file beside the downloads.
			files: { ...files, "consumer/Cargo.lock": acquired.lock },
			mounts: [
				{ source: work, target: "/work" },
				{ source: consumer, target: "/consumer", writable: true },
			],
			commands: [
				{
					id: "build",
					argv: ["cargo", "build", "--frozen", "--target-dir", "/consumer/target"],
					cwd: "/inputs/consumer",
					env,
					timeoutMs: 10 * MINUTE,
				},
			],
		});
		requireSuccess(commands, "build", "SDK_INSTALL_FAILED");
	});
	await stages.execute(consumer, [`/consumer/target/debug/${RUST_CONSUMER}`], {
		files: {},
		commands: [],
	});
	return { lockSha256: sha256(acquired.lock), dependencies: acquired.dependencies };
}

/** Runs all three clients to their own results, so one failure does not hide another. */
export async function verifyClients(
	context: Context,
	sources: SdkSources,
	release: Pick<Release, "version" | "commit">,
	assets: string,
	evidence: SdkEvidence,
	origins: Origins = PUBLISHED,
): Promise<SdkOutcome> {
	const source = { version: release.version, commit: origins.commit ?? release.commit };
	const wheel = evidence.assets[assetNames(release.version).wheel] ?? "";
	const stages = (id: SdkId) => new SdkStages(context, sources, id, RUNTIMES[id].image);
	const clients: [SdkId, () => Promise<void>][] = [
		["python", () => verifyPython(stages("python"), sources, release.version, assets, wheel)],
		[
			"go",
			async () => {
				evidence.go = await verifyGo(stages("go"), sources, source, origins);
			},
		],
		[
			"rust",
			async () => {
				evidence.rust = await verifyRust(stages("rust"), sources, source, origins);
			},
		],
	];
	const settled = await Promise.allSettled(clients.map(([, verify]) => verify()));
	const failures = settled.flatMap((result, index) => {
		if (result.status === "fulfilled") return [];
		const { reason, subject } = toCheckError(result.reason);
		return [
			{
				consumer: clients[index]?.[0] ?? "",
				reason,
				...(subject === undefined ? {} : { subject }),
			},
		];
	});
	return { exitCode: aggregate(failures.map(({ reason }) => REASONS[reason])), failures };
}

export function pullRuntimes(context: Context): Promise<void> {
	return phase(context.phases, "sdks: prepare images", async () => {
		await settleAll(
			Object.values(RUNTIMES).map(({ image }) => context.docker.pull(PULL_TIMEOUT, image)),
		);
	});
}

/** Verifies one published SDK release. It is given only the version, never a local artifact. */
export async function verifySdks(
	context: Context,
	sources: SdkSources,
	version: string,
	evidence: SdkEvidence,
): Promise<SdkOutcome> {
	const { network, phases, scratch } = context;
	const release = await phase(phases, "sdks: read release", () => readRelease(version, network));
	evidence.commit = release.commit;
	// Only the five assets go here, because release.py refuses a directory with anything else.
	const assets = join(scratch, "sdk-assets");
	await phase(phases, "sdks: download assets", async () => {
		mkdirSync(assets);
		await settleAll(
			release.assets.map(async (asset) => {
				const bytes = await downloadAsset(asset, network);
				evidence.assets[asset.name] = sha256(bytes);
				writeFileSync(join(assets, asset.name), bytes);
			}),
		);
	});
	await pullRuntimes(context);
	await verifyAssets(context, sources, release, assets);
	return verifyClients(context, sources, release, assets, evidence);
}

export function emptyEvidence(version: string): SdkEvidence {
	const { python, go, rust } = RUNTIMES;
	return {
		version,
		images: { python: python.image, go: go.image, rust: rust.image },
		assets: {},
	};
}
