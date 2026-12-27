import { chownSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildResult } from "./container/process";
import type { VerifiedPackage } from "./container/provenance";
import { type Acquired, CheckError, type Request, type Target } from "./container/task";
import { requireLocations } from "./container/tree";
import type { Docker, Execute } from "./docker";
import { readStageFile } from "./files";
import {
	checkDecisions,
	checkInstalled,
	checkLock,
	checkQuickstart,
	checkRecord,
	checkRoots,
	checkSigned,
	externalPins,
	type Inventory,
	quickstartExample,
	type RegistryRecord,
	rootExports,
	rootsDependencies,
} from "./plan";
import { aggregate, type ExitCode, REASONS, type Reason } from "./reasons";
import { type Network, type NPM, readLatest, readNpmTarball } from "./registry";

const NODE_VERSION = "24.22.2";
const TIMEOUTS = { install: 120_000, smoke: 30_000 };
export const PULL_TIMEOUT = 300_000;
/** The only files a container gets from the checkout, so an untracked one never enters it. */
export const CONTAINER_SCRIPTS = [
	"acquire.ts",
	"execute.ts",
	"install.ts",
	"isolation.ts",
	"npm.ts",
	"process.ts",
	"provenance.ts",
	"signatures.ts",
	"task.ts",
	"tree.ts",
];

export type Phase = { phase: string; durationMs: number; result: "passed" | Reason };
export type Sources = { inventory: Inventory; readme: string; runtimes: string; consumers: string };
export type Consumer = {
	id: "core" | "roots";
	dependencies: Record<string, string>;
	targets: Target[];
	files: Record<string, string>;
	programs: Request["programs"];
	check(results: Record<string, ChildResult>): void;
};
export type Context = {
	docker: Docker;
	execute: Execute;
	network: Network;
	npm: typeof NPM;
	scratch: string;
	/** Set when the driver runs as root: the unprivileged owner of the writable directories. */
	owner?: number | undefined;
	phases: Phase[];
};

export async function phase<T>(phases: Phase[], name: string, work: () => Promise<T>): Promise<T> {
	const started = performance.now();
	const record = (result: Phase["result"]) =>
		phases.push({ phase: name, durationMs: Math.round(performance.now() - started), result });
	try {
		const value = await work();
		record("passed");
		return value;
	} catch (error) {
		record(error instanceof CheckError ? error.reason : "INTERNAL_ERROR");
		throw error;
	}
}

/** Checks everything that needs no network, so that a bad input stops the run before any work. */
export function readSources(read: (path: string) => string, inventory: Inventory): Sources {
	const sources = {
		inventory,
		readme: read("README.md"),
		runtimes: read(".github/ci/runtimes.json"),
		consumers: read(".github/ci/package-consumers.json"),
	};
	quickstartExample(sources.readme);
	externalPins(sources.runtimes, sources.consumers);
	rootExports(inventory.published, sources.consumers);
	if (JSON.parse(sources.runtimes).current?.version !== NODE_VERSION)
		throw new CheckError("TOOL_VERSION_MISMATCH");
	return sources;
}

export function planConsumers(
	sources: Sources,
	records: ReadonlyMap<string, RegistryRecord>,
	programs: string,
): Consumer[] {
	const { published } = sources.inventory;
	const targets = published.map((entry) => checkRecord(entry, records.get(entry.name) ?? null));
	const core = targets.filter(({ name }) => name === "@rolebook/core");
	const pins = externalPins(sources.runtimes, sources.consumers);
	return [
		{
			id: "core",
			dependencies: Object.fromEntries(core.map(({ name, version }) => [name, version])),
			targets: core,
			files: {
				"quickstart.mts": quickstartExample(sources.readme),
				"decisions.mjs": readFileSync(join(programs, "decisions.mjs"), "utf8"),
			},
			programs: [
				{ id: "quickstart", file: "quickstart.mts" },
				{ id: "decisions", file: "decisions.mjs" },
			],
			check(results) {
				checkQuickstart(results.quickstart);
				checkDecisions(results.decisions);
			},
		},
		{
			id: "roots",
			dependencies: rootsDependencies(published, records, sources.runtimes, pins),
			targets,
			files: {
				"roots.mjs": readFileSync(join(programs, "roots.mjs"), "utf8"),
				"roots.json": JSON.stringify(rootExports(published, sources.consumers)),
			},
			programs: [{ id: "roots", file: "roots.mjs" }],
			check: (results) => checkRoots(results.roots, published),
		},
	];
}

export function stageScripts(source: string, target: string): void {
	mkdirSync(target);
	for (const file of CONTAINER_SCRIPTS) copyFileSync(join(source, file), join(target, file));
}

/** Each consumer has its own inputs, cache and install tree, so none can affect another. */
export class ConsumerRun {
	readonly #context: Context;
	readonly #consumer: Consumer;
	readonly #directory: string;
	#installed: string[] = [];

	constructor(context: Context, consumer: Consumer) {
		this.#context = context;
		this.#consumer = consumer;
		this.#directory = join(context.scratch, consumer.id);
		mkdirSync(this.#directory);
		for (const name of ["work", "consumer"]) {
			mkdirSync(this.#path(name));
			if (context.owner !== undefined) chownSync(this.#path(name), context.owner, context.owner);
		}
		this.#writeInputs("acquire-inputs", { "package.json": this.#manifest() });
	}

	#path(name: string): string {
		return join(this.#directory, name);
	}

	#manifest(): string {
		const { id, dependencies } = this.#consumer;
		return `${JSON.stringify({ name: `rolebook-published-${id}`, private: true, type: "module", dependencies }, null, "\t")}\n`;
	}

	#writeInputs(name: string, files: Record<string, string>): void {
		const directory = this.#path(name);
		mkdirSync(join(directory, "consumer"), { recursive: true });
		stageScripts(join(import.meta.dir, "container"), join(directory, "scripts"));
		writeFileSync(join(directory, "package.json"), '{ "type": "module" }\n');
		const request: Request = {
			node: NODE_VERSION,
			npm: this.#context.npm.version,
			targets: this.#consumer.targets,
			timeouts: TIMEOUTS,
			programs: this.#consumer.programs,
			installed: this.#installed,
		};
		writeFileSync(join(directory, "request.json"), JSON.stringify(request));
		for (const [file, text] of Object.entries(files))
			writeFileSync(join(directory, "consumer", file), text);
	}

	#stage(script: "acquire" | "install" | "execute", timeoutMs: number, writable: string[] = []) {
		const mounts = {
			acquire: { "/inputs": "acquire-inputs", "/tool": "../npm/package", "/work": "work" },
			install: {
				"/inputs": "verified-inputs",
				"/tool": "../npm/package",
				"/cache": "work/cache",
				"/consumer": "consumer",
			},
			execute: { "/inputs": "verified-inputs", "/consumer": "consumer" },
		}[script];
		return this.#context.docker.stage({
			id: `${this.#consumer.id}-${script}`,
			script,
			timeoutMs,
			mounts: Object.entries(mounts).map(([target, name]) => ({
				source: this.#path(name),
				target,
				writable: writable.includes(target),
			})),
		});
	}

	/**
	 * Downloads, installs without scripts and verifies. The lock is checked out here, against the
	 * proofs, and the text that passed is the one installed offline.
	 */
	async acquire(): Promise<VerifiedPackage[]> {
		const acquired = (await this.#stage("acquire", 3 * TIMEOUTS.install + 60_000, [
			"/work",
		])) as Partial<Acquired> | null;
		const verified = acquired?.packages;
		const { dependencies, targets, files } = this.#consumer;
		const lock = readStageFile(this.#path("work/project/package-lock.json"));
		if (lock === undefined) throw new CheckError("LOCK_INVALID");
		const packages = checkLock(lock, dependencies, targets);
		checkSigned(packages, acquired?.signed);
		if (
			!Array.isArray(verified) ||
			verified.length !== targets.length ||
			targets.some((target, index) => verified[index]?.integrity !== target.integrity)
		)
			throw new CheckError("PROVENANCE_MISSING");
		this.#installed = checkInstalled(packages, acquired?.installed);
		this.#writeInputs("verified-inputs", {
			...files,
			"package.json": this.#manifest(),
			"package-lock.json": lock,
		});
		return verified;
	}

	async install(): Promise<void> {
		const installed = await this.#stage("install", TIMEOUTS.install + 60_000, ["/consumer"]);
		// Checked here as well, so that no consumer runs without the evidence.
		requireLocations(installed, this.#installed);
	}

	async execute(): Promise<void> {
		const { programs, check } = this.#consumer;
		const results = await this.#stage("execute", programs.length * TIMEOUTS.smoke + 30_000);
		check(results as Record<string, ChildResult>);
	}

	async verify(): Promise<VerifiedPackage[]> {
		const { phases } = this.#context;
		const { id } = this.#consumer;
		const verified = await phase(phases, `${id}: acquire and verify`, () => this.acquire());
		await phase(phases, `${id}: install offline`, () => this.install());
		await phase(phases, `${id}: execute offline`, () => this.execute());
		return verified;
	}
}

/** Reads the registry, the image and the npm tool, and plans both consumers from the records. */
export async function prepare(context: Context, sources: Sources): Promise<Consumer[]> {
	const { docker, execute, network, phases, scratch } = context;
	const consumers = await phase(phases, "read registry", async () => {
		const records = new Map(
			await Promise.all(
				sources.inventory.published.map(
					async ({ name }) => [name, await readLatest(name, network)] as const,
				),
			),
		);
		return planConsumers(sources, records, join(import.meta.dir, "consumer"));
	});
	await phase(phases, "prepare tools", async () => {
		const [tarball] = await settleAll([
			readNpmTarball(context.npm, network),
			docker.pull(PULL_TIMEOUT),
		]);
		const directory = join(scratch, "npm");
		mkdirSync(directory);
		writeFileSync(join(directory, "npm.tgz"), tarball);
		const unpacked = await execute("tar", ["-xzf", "npm.tgz"], {
			cwd: directory,
			env: { PATH: process.env.PATH ?? "" },
			timeoutMs: 60_000,
			maxOutputBytes: 64 * 1024,
			signal: network.signal,
		});
		if (unpacked.status !== 0) throw new CheckError("INTERNAL_ERROR");
	});
	return consumers;
}

export type NpmOutcome = {
	exitCode: ExitCode;
	failures: { consumer: string; reason: Reason; subject?: string }[];
	packages: VerifiedPackage[];
};

/** Runs every consumer to its own result, so one failure does not hide another. */
export async function verifyNpm(context: Context, sources: Sources): Promise<NpmOutcome> {
	const consumers = await prepare(context, sources);
	const settled = await Promise.allSettled(
		consumers.map((consumer) => new ConsumerRun(context, consumer).verify()),
	);
	const failures: NpmOutcome["failures"] = [];
	let packages: VerifiedPackage[] = [];
	for (const [index, result] of settled.entries()) {
		const consumer = consumers[index]?.id ?? "";
		if (result.status === "fulfilled") {
			if (consumer === "roots") packages = result.value;
		} else {
			const error = toCheckError(result.reason);
			failures.push({
				consumer,
				reason: error.reason,
				...(error.subject === undefined ? {} : { subject: error.subject }),
			});
		}
	}
	return { exitCode: aggregate(failures.map(({ reason }) => REASONS[reason])), failures, packages };
}

export function toCheckError(error: unknown): CheckError {
	return error instanceof CheckError ? error : new CheckError("INTERNAL_ERROR");
}

/**
 * Waits for all the work, so that none of it is still running during cleanup. Then it throws the
 * most serious failure, or the first in the given order when several are equally serious.
 */
export async function settleAll<Work extends readonly unknown[]>(
	work: readonly [...Work],
): Promise<{ -readonly [Index in keyof Work]: Awaited<Work[Index]> }> {
	const settled = await Promise.allSettled(work);
	const errors = settled.flatMap((result) =>
		result.status === "rejected" ? [toCheckError(result.reason)] : [],
	);
	const exitCode = aggregate(errors.map(({ reason }) => REASONS[reason]));
	const error = errors.find(({ reason }) => REASONS[reason] === exitCode);
	if (error) throw error;
	return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as {
		-readonly [Index in keyof Work]: Awaited<Work[Index]>;
	};
}
