import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inventoryPath } from "../policy";
import { CheckError } from "./container/task";
import { Docker, type Execute, NODE_IMAGE } from "./docker";
import {
	type Context,
	type NpmOutcome,
	type Phase,
	phase,
	readSources,
	toCheckError,
	verifyNpm,
} from "./npm";
import { type Inventory, parseArguments, parseInventory, type Selection } from "./plan";
import { aggregate, type ExitCode, REASONS } from "./reasons";
import type { NPM } from "./registry";
import {
	emptyEvidence,
	readSdkSources,
	type SdkEvidence,
	type SdkOutcome,
	verifySdks,
} from "./sdks";

const GIB = 1024 ** 3;
/** Not yet measured on a cold machine for the SDKs, so this is a floor and not a budget. */
const MIN_FREE_BYTES = { npm: 3 * GIB, sdks: 6 * GIB, all: 9 * GIB };

export type Host = {
	root: string;
	platform: string;
	bun: string;
	uid: number;
	gid: number;
	env: Record<string, string | undefined>;
	temporary: string;
	freeBytes: (path: string) => number;
	execute: Execute;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	delay: (ms: number) => Promise<unknown>;
	npm: typeof NPM;
	timeoutMs: number;
	onInterrupt: (stop: () => void) => () => void;
};

/** What every run reports, whatever it checked. */
export type RunReport = {
	exitCode: ExitCode;
	sourceCommit?: string;
	failures: NpmOutcome["failures"];
	phases: Phase[];
};
export type Report = RunReport & {
	schemaVersion: 1;
	ecosystem: Selection["ecosystem"];
	/** With SDKs selected, the result of each ecosystem that ran. One that is absent did not. */
	results?: { npm?: ExitCode; sdks?: ExitCode };
	node?: string;
	npm?: string;
	packages?: NpmOutcome["packages"];
	excluded?: Inventory["excluded"];
	sdk?: SdkEvidence;
	/** Disk space that the run used at its end, images that it had to pull included. */
	diskUsedBytes?: number;
};

/** The commit whose inventory and example are tested. Local edits would make that untrue. */
async function sourceCommit(host: Host, signal: AbortSignal): Promise<string> {
	const git = async (...args: string[]) => {
		const result = await host
			.execute("git", args, {
				cwd: host.root,
				env: { PATH: host.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" },
				timeoutMs: 15_000,
				maxOutputBytes: 1024 * 1024,
				signal,
			})
			.catch((error) => {
				if (signal.aborted) throw error;
				throw new CheckError("SOURCE_UNREADABLE");
			});
		if (result.status !== 0) throw new CheckError("SOURCE_UNREADABLE");
		return result.stdout.trim();
	};
	const commit = await git("rev-parse", "HEAD");
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new CheckError("SOURCE_UNREADABLE");
	if ((await git("status", "--porcelain", "--untracked-files=no")) !== "")
		throw new CheckError("SOURCE_MODIFIED");
	return commit;
}

function fail(report: RunReport, consumer: string, error: unknown): void {
	const { reason, subject } = toCheckError(error);
	report.failures.push({ consumer, reason, ...(subject === undefined ? {} : { subject }) });
	report.exitCode = aggregate([report.exitCode, REASONS[reason]]);
}

/** Checks the host and the checkout, gives the work a Docker session and removes everything again. */
export async function runChecks<Sources>(
	host: Host,
	report: RunReport,
	minFreeBytes: number,
	readInputs: (read: (path: string) => string) => Sources,
	work: (context: Context, sources: Sources) => Promise<void>,
): Promise<void> {
	const stop = new AbortController();
	const timer = setTimeout(() => stop.abort(new CheckError("DEADLINE_EXCEEDED")), host.timeoutMs);
	const release = host.onInterrupt(() => stop.abort(new CheckError("INTERRUPTED")));
	let scratch: string | undefined;
	let docker: Docker | undefined;
	try {
		if (host.platform !== "linux") throw new CheckError("HOST_UNSUPPORTED");
		const read = (path: string) => readFileSync(join(host.root, path), "utf8");
		if (JSON.parse(read("package.json")).packageManager !== `bun@${host.bun}`)
			throw new CheckError("TOOL_VERSION_MISMATCH");
		const sources = await phase(report.phases, "read sources", async () => {
			report.sourceCommit = await sourceCommit(host, stop.signal);
			return readInputs(read);
		});

		const directory = mkdtempSync(join(host.temporary, "rolebook-verify-published-"));
		scratch = directory;
		if (host.freeBytes(directory) < minFreeBytes) throw new CheckError("DISK_LOW");
		const configDirectory = join(directory, "docker");
		mkdirSync(configDirectory);
		// Containers never run as root. The official Node image reserves 1000 for its own user.
		const [uid, gid] = host.uid === 0 ? [1000, 1000] : [host.uid, host.gid];
		docker = await phase(report.phases, "find Docker", () =>
			Docker.open({
				execute: host.execute,
				run: randomBytes(6).toString("hex"),
				user: `${uid}:${gid}`,
				hostEnv: host.env,
				configDirectory,
				signal: stop.signal,
			}),
		);
		await work(
			{
				docker,
				execute: host.execute,
				network: { fetch: host.fetch, delay: host.delay, signal: stop.signal },
				npm: host.npm,
				scratch: directory,
				owner: host.uid === 0 ? uid : undefined,
				phases: report.phases,
			},
			sources,
		);
	} catch (error) {
		fail(report, "run", error);
	} finally {
		clearTimeout(timer);
		try {
			await docker?.cleanup();
			if (scratch) rmSync(scratch, { recursive: true, force: true });
		} catch {
			fail(report, "run", new CheckError("CLEANUP_FAILED"));
		}
		release();
	}
}

export async function verifyPublished(argv: readonly string[], host: Host): Promise<Report> {
	const report: Report = {
		schemaVersion: 1,
		ecosystem: "npm",
		exitCode: 0,
		failures: [],
		phases: [],
	};
	const npmReport = { node: NODE_IMAGE, npm: host.npm.version, packages: [], excluded: [] };
	let selection: Selection;
	try {
		selection = parseArguments(argv);
	} catch (error) {
		fail(report, "run", error);
		return { ...report, ...npmReport };
	}
	const { ecosystem } = selection;
	const npm = ecosystem !== "sdks";
	const sdk = selection.ecosystem === "npm" ? undefined : emptyEvidence(selection.sdkVersion);
	Object.assign(report, {
		ecosystem,
		...(npm ? npmReport : {}),
		...(sdk ? { sdk } : {}),
	});
	const readInputs = (read: (path: string) => string) => {
		const inventory = npm ? parseInventory(read(inventoryPath)) : undefined;
		if (inventory) report.excluded = inventory.excluded;
		return {
			npm: inventory && readSources(read, inventory),
			sdks: sdk && readSdkSources(read),
		};
	};
	await runChecks(host, report, MIN_FREE_BYTES[ecosystem], readInputs, async (context, sources) => {
		const free = host.freeBytes(context.scratch);
		// Each ecosystem gets its own result, so a failure of the first never hides the second.
		const attempt = async (name: "npm" | "sdks", verify: () => Promise<SdkOutcome>) => {
			const before = report.failures.length;
			try {
				report.failures.push(...(await verify()).failures);
			} catch (error) {
				fail(report, name === "npm" ? "run" : name, error);
			}
			const codes = report.failures.slice(before).map(({ reason }) => REASONS[reason]);
			if (sdk) report.results = { ...report.results, [name]: aggregate(codes) };
			report.exitCode = aggregate([report.exitCode, ...codes]);
		};
		if (sources.npm) {
			const inputs = sources.npm;
			await attempt("npm", async () => {
				const outcome = await verifyNpm(context, inputs);
				report.packages = outcome.packages;
				return outcome;
			});
		}
		if (sources.sdks && sdk) {
			const { signal } = context.network;
			if (!signal.aborted) {
				const inputs = sources.sdks;
				await attempt("sdks", () => verifySdks(context, inputs, sdk.version, sdk));
			} else if (
				!report.failures.some(
					({ reason }) => reason === "INTERRUPTED" || reason === "DEADLINE_EXCEEDED",
				)
			) {
				// Cancellation can arrive just as the last npm stage succeeds.
				fail(report, "run", signal.reason);
			}
			report.diskUsedBytes = free - host.freeBytes(context.scratch);
		}
	});
	return report;
}
