/* global console, process */
// Asks every library and adds one run. A recorded run is never changed or replaced.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { buildDigest, REPO } from "../casbin/lib/pins.mjs";
import { answerProblems, compare, formatRun, loadRuns, RESULTS } from "./lib/evidence.mjs";
import { observe } from "./lib/observe.mjs";
import { fixtureJson, readJson, ROOT, sha256 } from "./lib/pins.mjs";

const observed = await observe();
const problems = answerProblems(observed.answers, fixtureJson("cases.json"));
if (problems.length > 0) throw new Error(`Not recorded:\n${problems.join("\n")}`);

const pins = sha256(`${ROOT}pins.json`);
const latest = loadRuns().at(-1);
if (latest?.pins === pins && compare(latest, observed).failures.length === 0)
	throw new Error(`Not recorded: run ${latest.number} already has these pins and answers`);

const git = (...args) => {
	const { status, stdout } = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
	if (status !== 0) throw new Error(`git ${args[0]} failed`);
	return stdout.trim();
};
if (git("status", "--porcelain", "--", "src") !== "")
	throw new Error("Not recorded: src/ has local changes, so the commit does not name this build");

const name = `run-${(latest?.number ?? 0) + 1}.jsonl`;
const run = {
	recorded: new Date().toISOString().slice(0, 10),
	runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
	platform: `${process.platform}-${process.arch}`,
	rolebook: {
		version: readJson(`${REPO}package.json`).version,
		commit: git("rev-parse", "HEAD"),
		dist: buildDigest(),
	},
	pins,
	...observed,
};
writeFileSync(`${RESULTS}${name}`, formatRun(run), { flag: "wx" });
console.log(`${name} recorded. Run report.mjs next`);
