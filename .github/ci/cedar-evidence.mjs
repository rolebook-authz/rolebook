/* global console, process */
// Published Cedar comparison evidence is append-only: a change may add a replication, but never
// alter or remove what its base has, and the committed summaries must be the ones report.mjs writes.
// verification/comparison/cedar/README.md explains the rules. The recorded runs of the missing facts
// comparison only grow too, as its README explains.
import { execFileSync, spawnSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

const CEDAR = "verification/comparison/cedar";
const RESULTS = `${CEDAR}/results`;
const REGISTRY = `${RESULTS}/replications.json`;
const SESSION_FILE = /^(s1|s2|confirm)-(bun|node|native)\.jsonl$/;
/** What `results/` itself holds besides the session files of the first experiment. */
const FIRST_FILES = new Set(["originals.json", "replications.json", "summary.md"]);

const FACTS = "verification/comparison/missing-facts";
const FACTS_RESULTS = `${FACTS}/results`;
const FACTS_RUN = /^run-[1-9]\d*\.jsonl$/;

/** The summary of the first experiment or of a replication, which report.mjs writes. */
const isSummary = (path) =>
	path.startsWith(`${RESULTS}/`) &&
	/^(?:[^/]+\/)?summary\.md$/.test(path.slice(RESULTS.length + 1));

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const git = (...args) =>
	execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const fields = (output) => output.split("\0").filter(Boolean);

/** Every path that differs from the base, with its status. A rename is a deletion and an addition. */
function changesSince(base, directory) {
	const args = ["diff", "--no-renames", "--ignore-submodules=none", "--name-status", "-z"];
	const output = fields(git(...args, base, "HEAD", "--", directory));
	const changes = [];
	for (let index = 0; index < output.length; index += 2)
		changes.push({ status: output[index], path: output[index + 1] });
	return changes;
}

/** Every committed entry at or below a directory, including links and submodules. */
const committed = (revision, directory) =>
	fields(git("ls-tree", "-r", "-z", revision, "--", directory)).map((line) => {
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

function changeProblems(changes, before) {
	const problems = [];
	const inResults = ({ path }) => path === RESULTS || path.startsWith(`${RESULTS}/`);
	const results = changes.filter(inResults);
	for (const { status, path } of results) {
		const mutable = path === REGISTRY || isSummary(path);
		if (status !== "A" && !(status === "M" && mutable))
			problems.push(`${path}: published evidence was changed or removed (git status ${status})`);
		const [directory, ...rest] = path.slice(RESULTS.length + 1).split("/");
		if (
			status === "A" &&
			path.startsWith(`${RESULTS}/`) &&
			rest.length > 0 &&
			Object.hasOwn(before?.replications ?? {}, directory)
		)
			problems.push(`${path}: a published replication takes no new file`);
	}
	// A harness change may alter what report.mjs writes, so it may regenerate the existing summaries.
	if (results.some(({ status, path }) => !(status === "M" && isSummary(path))))
		for (const { path } of changes.filter((change) => !inResults(change)))
			if (path !== `${CEDAR}/README.md`)
				problems.push(
					`${path}: a change to results/ beyond existing summaries may change nothing else here but README.md`,
				);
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
		if (!path.startsWith(`${RESULTS}/`)) {
			problems.push(`${path}: not a directory`);
			continue;
		}
		const [directory, ...rest] = path.slice(RESULTS.length + 1).split("/");
		if (rest.length === 0) {
			if (!FIRST_FILES.has(directory) && !SESSION_FILE.test(directory))
				problems.push(`${path}: not a file of the first experiment`);
			continue;
		}
		if (!Object.hasOwn(registry?.replications ?? {}, directory)) unregistered.add(directory);
		const name = rest.join("/");
		if (name !== "summary.md" && !SESSION_FILE.test(name))
			problems.push(`${path}: a replication holds only summary.md and its session files`);
	}
	for (const directory of unregistered)
		problems.push(`${RESULTS}/${directory}/: not registered in replications.json`);
	return problems;
}

function reportProblems(directory) {
	const { status, signal, error } = spawnSync(process.execPath, [`${directory}/report.mjs`], {
		stdio: "inherit",
	});
	if (status !== 0)
		return [`${directory}/report.mjs failed: ${error?.message ?? signal ?? `exit code ${status}`}`];
	const options = ["status", "--porcelain", "--untracked-files=all"];
	// Results that an ignore rule hides are not committed either.
	const lines = [
		...git(...options, "--", directory).split("\n"),
		...git(...options, "--ignored", "--", `${directory}/results`).split("\n"),
	];
	return [...new Set(lines.filter(Boolean))].map(
		(line) => `The working tree differs from the commit after report.mjs: ${line}`,
	);
}

/** A run is added once and never changes. Only the summary, which report.mjs writes, may. */
function factsProblems(base) {
	const summary = `${FACTS_RESULTS}/summary.md`;
	const problems = changesSince(base, FACTS_RESULTS)
		.filter(({ status, path }) => status !== "A" && !(status === "M" && path === summary))
		.map(
			({ status, path }) =>
				`${path}: published evidence was changed or removed (git status ${status})`,
		);
	const entries = committed("HEAD", FACTS_RESULTS);
	for (const { mode, path } of entries) {
		if (mode !== "100644") problems.push(`${path}: git mode ${mode}, expected 100644`);
		if (path !== summary && !FACTS_RUN.test(path.slice(FACTS_RESULTS.length + 1)))
			problems.push(`${path}: not a run or the summary`);
	}
	return entries.length === 0 ? problems : [...problems, ...reportProblems(FACTS)];
}

function check(baseSha) {
	if (!/^[a-f0-9]{40}$/.test(baseSha ?? ""))
		throw new Error(`BASE_SHA must be a full commit SHA, not ${JSON.stringify(baseSha)}`);
	process.chdir(git("rev-parse", "--show-toplevel").trimEnd());
	const base = git("merge-base", baseSha, "HEAD").trim();
	const before = registryAt(base, committed(base, RESULTS));
	const entries = committed("HEAD", RESULTS);
	const registry = registryAt("HEAD", entries);
	return [
		...changeProblems(changesSince(base, CEDAR), before),
		...registryProblems(before, registry),
		...layoutProblems(entries, registry),
		...reportProblems(CEDAR),
		...factsProblems(base),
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
else
	console.log(
		"The Cedar evidence only grew, and its summaries are current. So did the missing facts runs.",
	);
