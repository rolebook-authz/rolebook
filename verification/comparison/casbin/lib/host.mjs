/* global process */
import { execFileSync } from "node:child_process";
import { arch, cpus, loadavg, platform, release, totalmem, type } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { buildDigest, REPO } from "./pins.mjs";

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

/** Idle CPU share over two seconds, with the load averages. Windows has none, so it gets `null`. */
export async function hostSample() {
	const before = totals();
	await sleep(2_000);
	const after = totals();
	return {
		at: new Date().toISOString(),
		idleCpu: (after.idle - before.idle) / (after.all - before.all),
		load: platform() === "win32" ? null : loadavg().map((value) => Number(value.toFixed(2))),
	};
}

/** A value that is missing or not a number is never idle. */
export const isIdle = (sample, { minimumIdleCpu, maximumLoadPerCpu }, logicalCpus) =>
	sample.idleCpu >= minimumIdleCpu &&
	Array.isArray(sample.load) &&
	sample.load[0] / logicalCpus <= maximumLoadPerCpu;

/** Specifications and digests only. Nothing here may identify a machine or a person. */
export function environment(pins) {
	const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();
	return {
		runtime,
		casbin: pins.packages.casbin.version,
		os: `${type()} ${release()} ${arch()}`,
		cpu: cpus()[0]?.model ?? "unknown",
		logicalCpus: cpus().length,
		memoryGiB: Math.round(totalmem() / 2 ** 30),
		rolebookCommit: git("rev-parse", "HEAD"),
		rolebookSourceTree: git("rev-parse", "HEAD:src"),
		rolebookSourceClean: git("status", "--porcelain", "--", "src") === "",
		rolebookBuildSha256: buildDigest(),
	};
}
