import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { inventoryPath } from "../policy";
import { CheckError } from "./container/task";
import { Docker, type Execute, NODE_IMAGE } from "./docker";
import { type NpmOutcome, type Phase, phase, readSources, toCheckError, verifyNpm } from "./npm";
import { type Inventory, parseArguments, parseInventory } from "./plan";
import { aggregate, type ExitCode, REASONS } from "./reasons";
import type { NPM } from "./registry";

const MIN_FREE_BYTES = 3 * 1024 ** 3;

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

export type Report = {
	schemaVersion: 1;
	ecosystem: "npm";
	exitCode: ExitCode;
	sourceCommit?: string;
	node: string;
	npm: string;
	failures: NpmOutcome["failures"];
	phases: Phase[];
	packages: NpmOutcome["packages"];
	excluded: Inventory["excluded"];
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

export async function verifyPublished(argv: readonly string[], host: Host): Promise<Report> {
	const report: Report = {
		schemaVersion: 1,
		ecosystem: "npm",
		exitCode: 0,
		node: NODE_IMAGE,
		npm: host.npm.version,
		failures: [],
		phases: [],
		packages: [],
		excluded: [],
	};
	const fail = (consumer: string, error: unknown) => {
		const { reason, subject } = toCheckError(error);
		report.failures.push({ consumer, reason, ...(subject === undefined ? {} : { subject }) });
		report.exitCode = aggregate([report.exitCode, REASONS[reason]]);
	};
	const stop = new AbortController();
	const timer = setTimeout(() => stop.abort(new CheckError("DEADLINE_EXCEEDED")), host.timeoutMs);
	const release = host.onInterrupt(() => stop.abort(new CheckError("INTERRUPTED")));
	let scratch: string | undefined;
	let docker: Docker | undefined;
	try {
		parseArguments(argv);
		if (host.platform !== "linux") throw new CheckError("HOST_UNSUPPORTED");
		const read = (path: string) => readFileSync(join(host.root, path), "utf8");
		if (JSON.parse(read("package.json")).packageManager !== `bun@${host.bun}`)
			throw new CheckError("TOOL_VERSION_MISMATCH");
		const sources = await phase(report.phases, "read sources", async () => {
			report.sourceCommit = await sourceCommit(host, stop.signal);
			const inventory = parseInventory(read(inventoryPath));
			report.excluded = inventory.excluded;
			return readSources(read, inventory);
		});

		const directory = mkdtempSync(join(host.temporary, "rolebook-verify-published-"));
		scratch = directory;
		if (host.freeBytes(directory) < MIN_FREE_BYTES) throw new CheckError("DISK_LOW");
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
		const outcome = await verifyNpm(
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
		report.exitCode = outcome.exitCode;
		report.failures = outcome.failures;
		report.packages = outcome.packages;
	} catch (error) {
		fail("run", error);
	} finally {
		clearTimeout(timer);
		try {
			await docker?.cleanup();
			if (scratch) rmSync(scratch, { recursive: true, force: true });
		} catch {
			fail("run", new CheckError("CLEANUP_FAILED"));
		}
		release();
	}
	return report;
}
