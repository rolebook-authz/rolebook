/* global process */
import { execFileSync } from "node:child_process";
import { arch, cpus, loadavg, release, totalmem, type } from "node:os";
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

/** Windows has no load average, and its runtimes answer `[0, 0, 0]`. `os` starts with `os.type()`. */
export const isWindows = (os) => /^win/i.test(os);

/**
 * Idle CPU share over two seconds, with the load averages. They are kept unrounded, because a rounded
 * value could pass a limit that the real one exceeds. Windows gets `null`.
 */
export async function hostSample({ wait = 2_000, averages = loadavg, os = type() } = {}) {
	const before = totals();
	await sleep(wait);
	const after = totals();
	return {
		at: new Date().toISOString(),
		idleCpu: (after.idle - before.idle) / (after.all - before.all),
		load: isWindows(os) ? null : averages(),
	};
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
export const isShare = (value) => isNumber(value) && value >= 0 && value <= 1;
export const isLoad = (value) =>
	Array.isArray(value) && value.length === 3 && value.every((each) => isNumber(each) && each >= 0);
export const isCount = (value) => Number.isSafeInteger(value) && value > 0;

/** Never throws. A value that is missing, converted or out of range is never idle. */
export const isIdle = (sample, { minimumIdleCpu, maximumLoadPerCpu }, logicalCpus) =>
	isShare(sample?.idleCpu) &&
	sample.idleCpu >= minimumIdleCpu &&
	isLoad(sample.load) &&
	isCount(logicalCpus) &&
	sample.load[0] / logicalCpus <= maximumLoadPerCpu;

/**
 * Specifications and digests only. Nothing here may identify a machine or a person, so runtime flags are
 * recorded as set or not set and never with their text.
 */
export function environment(pins) {
	const git = (...args) => execFileSync("git", ["-C", REPO, ...args], { encoding: "utf8" }).trim();
	return {
		runtime,
		casbin: pins.packages.casbin.version,
		os: `${type()} ${release()} ${arch()}`,
		cpu: cpus()[0]?.model?.trim() || "unknown",
		logicalCpus: cpus().length,
		memoryGiB: Math.round(totalmem() / 2 ** 30),
		rolebookCommit: git("rev-parse", "HEAD"),
		rolebookSourceTree: git("rev-parse", "HEAD:src"),
		rolebookSourceClean: git("status", "--porcelain", "--", "src") === "",
		rolebookBuildSha256: buildDigest(),
		nodeOptionsSet: Boolean(process.env.NODE_OPTIONS),
		execArgvNonEmpty: process.execArgv.length > 0,
	};
}
