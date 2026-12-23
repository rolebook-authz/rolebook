/* global process */
import { execFileSync } from "node:child_process";
import { arch, cpus, loadavg, release, totalmem, type } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { REPO, sha256 } from "./pins.mjs";

export const runtime = process.versions.bun
	? `bun ${process.versions.bun}`
	: `node ${process.versions.node}`;

const totals = () =>
	cpus().reduce(
		(sum, { times }) => ({
			idle: sum.idle + times.idle,
			all: sum.all + Object.values(times).reduce((left, right) => left + right, 0),
		}),
		{ idle: 0, all: 0 },
	);

/** Idle CPU share over two seconds, with the one-minute load average. */
export async function hostSample() {
	const before = totals();
	await sleep(2_000);
	const after = totals();
	return {
		at: new Date().toISOString(),
		idleCpu: (after.idle - before.idle) / (after.all - before.all),
		load: loadavg().map((value) => Number(value.toFixed(2))),
	};
}

/** The CPU count is the one of the sampled host, which need not be the host that reads the sample. */
export const isIdle = (sample, { minimumIdleCpu, maximumLoadPerCpu }, logicalCpus) =>
	sample.idleCpu >= minimumIdleCpu && sample.load[0] / logicalCpus <= maximumLoadPerCpu;

export function environment() {
	const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();
	return {
		runtime,
		os: `${type()} ${release()} ${arch()}`,
		cpu: cpus()[0]?.model,
		logicalCpus: cpus().length,
		memoryGiB: Math.round(totalmem() / 2 ** 30),
		rolebookCommit: git("rev-parse", "HEAD"),
		rolebookSourceTree: git("rev-parse", "HEAD:src"),
		rolebookSourceClean: git("status", "--porcelain", "--", "src") === "",
		rolebookRuntimeSha256: sha256(`${REPO}dist/internal/runtime.js`),
	};
}
