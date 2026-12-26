/* global console, process */
// Published Cedar comparison evidence is append-only: a change may add a replication, but never
// alter or remove what its base has, and the committed summaries must be the ones report.mjs writes.
// verification/comparison/cedar/README.md explains the rules.
import { execFileSync, spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

const CEDAR = "verification/comparison/cedar";
const RESULTS = `${CEDAR}/results`;
const REGISTRY = `${RESULTS}/replications.json`;
const SESSION_FILE = /^(s1|s2|confirm)-(bun|node|native)\.jsonl$/;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const git = (...args) =>
	execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const fields = (output) => output.split("\0").filter(Boolean);

/** Every path that differs from the base, with its status. A rename is a deletion and an addition. */
function changesSince(base) {
	const args = ["diff", "--no-renames", "--ignore-submodules=none", "--name-status", "-z"];
	const output = fields(git(...args, base, "HEAD", "--", CEDAR));
	const changes = [];
	for (let index = 0; index < output.length; index += 2)
		changes.push({ status: output[index], path: output[index + 1] });
	return changes;
}

/** Every committed entry at or below `results/`, including links and submodules. */
const committed = (revision) =>
	fields(git("ls-tree", "-r", "-z", revision, "--", RESULTS)).map((line) => {
		const tab = line.indexOf("\t");
		return { mode: line.slice(0, line.indexOf(" ")), path: line.slice(tab + 1) };
	});

/** The registry at a revision, or undefined when that revision has none. */
function registryAt(revision, entries) {
	if (!entries.some(({ path }) => path === REGISTRY)) return undefined;
	const content = JSON.parse(git("show", `${revision}:${REGISTRY}`));
	if (!(isObject(content) && isObject(content.first) && isObject(content.replications)))
		throw new Error(`${REGISTRY} at ${revision} has no first or replications object`);
	return content;
}

function changeProblems(changes) {
	const problems = [];
	const inResults = ({ path }) => path === RESULTS || path.startsWith(`${RESULTS}/`);
	const results = changes.filter(inResults);
	for (const { status, path } of results) {
		const frozen = path.endsWith(".jsonl") || path === `${RESULTS}/originals.json`;
		if (status !== "A" && (status !== "M" || frozen))
			problems.push(`${path}: published evidence was changed or removed (git status ${status})`);
	}
	if (results.length > 0)
		for (const { path } of changes.filter((change) => !inResults(change)))
			if (path !== `${CEDAR}/README.md`)
				problems.push(`${path}: a change to results/ may change nothing else here but README.md`);
	return problems;
}

/** Key order does not matter, and everything the base registered must still be there unchanged. */
function registryProblems(before, after) {
	if (!after) return [`${REGISTRY}: missing`];
	return ["first", "replications"].flatMap((group) =>
		Object.entries(before?.[group] ?? {})
			.filter(
				([name, entry]) =>
					!Object.hasOwn(after[group], name) || !isDeepStrictEqual(after[group][name], entry),
			)
			.map(([name]) => `${REGISTRY}: ${group}.${name} was changed or removed`),
	);
}

function layoutProblems(entries, registry) {
	const problems = [];
	const unregistered = new Set();
	for (const { mode, path } of entries) {
		if (mode !== "100644") problems.push(`${path}: git mode ${mode}, expected 100644`);
		const [directory, ...rest] = path.slice(RESULTS.length + 1).split("/");
		if (rest.length === 0) continue;
		if (!Object.hasOwn(registry?.replications ?? {}, directory)) unregistered.add(directory);
		const name = rest.join("/");
		if (name !== "summary.md" && !SESSION_FILE.test(name))
			problems.push(`${path}: a replication holds only summary.md and its session files`);
	}
	for (const directory of unregistered)
		problems.push(`${RESULTS}/${directory}/: not registered in replications.json`);
	return problems;
}

function reportProblems() {
	const { status, signal, error } = spawnSync(process.execPath, [`${CEDAR}/report.mjs`], {
		stdio: "inherit",
	});
	if (status !== 0)
		return [`${CEDAR}/report.mjs failed: ${error?.message ?? signal ?? `exit code ${status}`}`];
	const options = ["status", "--porcelain", "--untracked-files=all"];
	// Results that an ignore rule hides are not committed either.
	const lines = [
		...git(...options, "--", CEDAR).split("\n"),
		...git(...options, "--ignored", "--", RESULTS).split("\n"),
	];
	return [...new Set(lines.filter(Boolean))].map(
		(line) => `The working tree differs from the commit after report.mjs: ${line}`,
	);
}

function check(baseSha) {
	if (!/^[a-f0-9]{40}$/.test(baseSha ?? ""))
		throw new Error(`BASE_SHA must be a full commit SHA, not ${JSON.stringify(baseSha)}`);
	process.chdir(git("rev-parse", "--show-toplevel").trimEnd());
	const base = git("merge-base", baseSha, "HEAD").trim();
	const entries = committed("HEAD");
	const registry = registryAt("HEAD", entries);
	return [
		...changeProblems(changesSince(base)),
		...registryProblems(registryAt(base, committed(base)), registry),
		...layoutProblems(entries, registry),
		...reportProblems(),
	];
}

let problems;
try {
	problems = check(process.env.BASE_SHA);
} catch (error) {
	problems = [error.message];
}
for (const problem of problems) console.error(`::error::${problem.replaceAll("\n", "%0A")}`);
if (problems.length > 0) process.exitCode = 1;
else console.log("The Cedar evidence only grew, and its summaries are current.");
