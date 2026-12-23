/**
 * What the experiment reproducers share: a temporary copy of the committed tree, the experiments'
 * patches applied to it in order, and the checks that run there. The checkout itself is never
 * changed.
 *
 * A reproducer is one process with one temporary directory, so importing this module creates that
 * directory and handles interrupts. `reproduce` removes it.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ROOT = resolve(import.meta.dir, "..");

export interface Experiment {
	readonly ticket: string;
	/** Absolute path of the patch. The README.md beside it records its SHA-256. */
	readonly patch: string;
	/** A file the patch adds, which proves that `git apply` applied it. */
	readonly adds: string;
	/** Names the patch adds. None may reach a public declaration file. */
	readonly names: RegExp;
	/** The test file the patch adds. */
	readonly suite: string;
	/** Absolute path of the list of every test in `suite`, one `group > test` per line, in order. */
	readonly tests: string;
}

const work = mkdtempSync(join(tmpdir(), "rolebook-experiment-"));
const copy = join(work, "rolebook");
const temporary = join(work, "tmp");
/** Process group leaders of the commands that are running. */
const groups = new Set<number>();
let interrupted: number | undefined;

/** Signals a whole process group. False when nothing in it is left to signal. */
function signalGroup(leader: number, signal: NodeJS.Signals | 0): boolean {
	try {
		return process.kill(-leader, signal);
	} catch {
		return false;
	}
}

/** Ends whatever a finished command left running, so that nothing writes to the copy after it. */
async function endGroup(leader: number): Promise<void> {
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (!signalGroup(leader, signal)) return;
		for (let waited = 0; waited < 5000; waited += 50) {
			if (!signalGroup(leader, 0)) return;
			await Bun.sleep(50);
		}
	}
	throw new Error(`process group ${leader} is still running`);
}

// An interrupt only ends the running commands. `run` then throws, and the one cleanup in
// `reproduce` removes the copy after every command has exited.
for (const [signal, code] of [
	["SIGHUP", 129],
	["SIGINT", 130],
	["SIGTERM", 143],
] as const)
	process.on(signal, () => {
		if (interrupted !== undefined) return;
		interrupted = code;
		for (const leader of groups) signalGroup(leader, "SIGTERM");
		setTimeout(() => {
			for (const leader of groups) signalGroup(leader, "SIGKILL");
		}, 5000).unref();
	});

function environment(cwd: string): Record<string, string | undefined> {
	const env = { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary };
	if (cwd === ROOT) return env;
	// A copy is not a repository. Git must neither look for one above it nor use the caller's, which
	// hooks and `git rebase --exec` pass in these variables.
	return {
		...env,
		GIT_CEILING_DIRECTORIES: work,
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
		GIT_INDEX_FILE: undefined,
		GIT_COMMON_DIR: undefined,
	};
}

/** Runs one command to its end, then prints its whole output and returns it. */
export async function run(command: readonly string[], cwd: string): Promise<string> {
	if (interrupted !== undefined) throw new Error("interrupted");
	const started = performance.now();
	const child = Bun.spawn([...command], {
		cwd,
		env: environment(cwd),
		// Its own process group: a package script runs under a shell, and signalling only that shell
		// would leave the script's own processes running.
		detached: true,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	groups.add(child.pid);
	const outputs = Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const code = await child.exited;
	await endGroup(child.pid);
	groups.delete(child.pid);
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	const output = (await outputs).join("");
	console.log(`\n$ ${command.join(" ")} (exit ${code}, ${seconds}s)\n${output}`.trimEnd());
	if (interrupted !== undefined) throw new Error("interrupted");
	if (code !== 0) throw new Error(`\`${command.join(" ")}\` exited with ${code}`);
	return output;
}

/** Writes the committed tree to `name` in the temporary directory, without any patch. */
export async function extractHead(name: string): Promise<string> {
	const target = join(work, name);
	const archive = join(work, `${name}.tar`);
	mkdirSync(target);
	mkdirSync(temporary, { recursive: true });
	await run(["git", "archive", "--format=tar", "-o", archive, "HEAD"], ROOT);
	await run(["tar", "-xf", archive, "-C", target], ROOT);
	rmSync(archive);
	return target;
}

function checkPatchDigest({ patch }: Experiment): void {
	const digest = createHash("sha256").update(readFileSync(patch)).digest("hex");
	console.log(`${basename(patch)} sha256 ${digest}`);
	if (!readFileSync(join(dirname(patch), "README.md"), "utf8").includes(digest))
		throw new Error(`README.md does not record the SHA-256 of ${basename(patch)}; update it too`);
}

async function applyPatch({ ticket, patch, adds }: Experiment): Promise<void> {
	try {
		await run(["git", "apply", "--check", patch], copy);
	} catch (cause) {
		if (interrupted !== undefined) throw cause;
		throw new Error(
			[
				`${basename(patch)} no longer applies to this commit.`,
				`This check keeps the unpublished ${ticket} experiment working against the current Core`,
				"sources, so a change to a file it patches, or to a source file that the decision-contract",
				"manifest pins, has to update the patch in the same pull request. For the commands, see",
				`${relative(ROOT, dirname(patch))}/README.md#when-main-changes-a-patched-file`,
			].join("\n"),
			{ cause },
		);
	}
	await run(["git", "apply", patch], copy);
	// `git apply` can skip every file and still exit 0 when it resolves paths against another root.
	if (!existsSync(join(copy, adds)))
		throw new Error(`git apply exited 0 without applying ${basename(patch)}`);
}

/** Creates the patched copy. Every patch applies on top of the ones before it. */
async function prepareCopy(experiments: readonly Experiment[]): Promise<void> {
	await extractHead(basename(copy));
	for (const experiment of experiments) await applyPatch(experiment);
	// A link to the checkout's node_modules is not enough: the core tests build workspace packages,
	// which need their own node_modules, and `@rolebook/core` would resolve to the unpatched checkout.
	// The checkout's own `bun ci` has filled the cache, so this needs no registry.
	await run(["bun", "ci", "--offline"], copy);
}

function checkPublicDeclarations(experiments: readonly Experiment[]): void {
	for (const file of ["dist/index.d.ts", "dist/authoring.d.ts"])
		for (const { names } of experiments) {
			const name = names.exec(readFileSync(join(copy, file), "utf8"))?.[0];
			if (name !== undefined) throw new Error(`${file} mentions ${name}`);
		}
	console.log("\ndist/index.d.ts and dist/authoring.d.ts do not mention the experiment");
}

/** What the strict compiler must answer for tests/rolebook-baseline/strict-cases.json. */
const STRICT_CASES = { baseline: 75, expectedCore: 45, expectedRefusal: 30, strictExecuted: 75 };

async function countStrictCases(): Promise<void> {
	const load = (path: string) => import(pathToFileURL(join(copy, path)).href);
	const { compileStrictPolicy } = (await load("dist/internal/strict-policy.js")) as {
		compileStrictPolicy: unknown;
	};
	const { checkCases } = (await load("tests/rolebook-baseline/strict-cases.mjs")) as {
		checkCases(compile: unknown): typeof STRICT_CASES;
	};
	const count = checkCases(compileStrictPolicy);
	console.log(
		`\nROLEBOOK-175: ${count.strictExecuted} cases executed, ${count.expectedCore} unchanged, ${count.expectedRefusal} refused`,
	);
	if (!isDeepStrictEqual(count, STRICT_CASES))
		throw new Error(
			`strict cases: expected ${JSON.stringify(STRICT_CASES)}, got ${JSON.stringify(count)}`,
		);
}

const ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	apos: "'",
	gt: ">",
	lt: "<",
	quot: '"',
};

function attribute(element: string, name: string): string {
	const value = new RegExp(` ${name}="([^"]*)"`).exec(element)?.[1] ?? "";
	return value.replace(/&(\w+);/g, (entity, key: string) => ENTITIES[key] ?? entity);
}

/**
 * Runs one suite, compares the names of the tests that passed with the recorded list, and checks the
 * report's totals. `bun test` exits 0 when tests are skipped or missing, so its exit code alone does
 * not show that each one ran, and the names alone do not show a skipped test that is not listed.
 */
async function runSuite({ suite, tests }: Experiment): Promise<void> {
	const report = join(work, `${basename(suite)}.xml`);
	await run(["bun", "test", suite, "--reporter=junit", `--reporter-outfile=${report}`], copy);
	const xml = readFileSync(report, "utf8");
	// A test that passed is an element without children; `<skipped />` and `<failure />` are children.
	const ran = [...xml.matchAll(/<testcase\b[^>]*\/>/g)].map(
		([element]) => `${attribute(element, "classname")} > ${attribute(element, "name")}`,
	);
	const expected = readFileSync(tests, "utf8").trimEnd().split("\n");
	if (!isDeepStrictEqual(ran, expected)) {
		const without = (list: readonly string[], other: readonly string[]) =>
			list.filter((name) => !other.includes(name)).map((name) => `  ${name}`);
		throw new Error(
			[
				`${suite}: ${ran.length} tests passed, ${relative(ROOT, tests)} lists ${expected.length}.`,
				"Listed, but did not pass:",
				...without(expected, ran),
				"Passed, but not listed:",
				...without(ran, expected),
			].join("\n"),
		);
	}
	const root = /<testsuites\b[^>]*>/.exec(xml)?.[0] ?? "";
	// An attribute that is missing reads as "", which equals no total.
	const totals = { tests: "", failures: "", skipped: "" };
	for (const key of ["tests", "failures", "skipped"] as const) totals[key] = attribute(root, key);
	const complete = { tests: String(expected.length), failures: "0", skipped: "0" };
	if (!isDeepStrictEqual(totals, complete))
		throw new Error(
			`${suite}: expected ${JSON.stringify(complete)}, got ${JSON.stringify(totals)}`,
		);
	const counts = new Map<string, number>();
	for (const name of ran) {
		const group = name.split(" > ", 1)[0] as string;
		counts.set(group, (counts.get(group) ?? 0) + 1);
	}
	console.log(`\n${suite}: all ${ran.length} listed tests passed`);
	for (const [group, count] of counts) console.log(`  ${group}: ${count}`);
}

/** Applies the patches to a fresh copy and runs every check there. */
export async function checkPatchedCopy(experiments: readonly Experiment[]): Promise<void> {
	for (const experiment of experiments) checkPatchDigest(experiment);
	await prepareCopy(experiments);
	await run(["bun", "run", "build"], copy);
	checkPublicDeclarations(experiments);
	await countStrictCases();
	for (const experiment of experiments) await runSuite(experiment);
	await run(
		[
			"bun",
			"packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts",
			"--check",
		],
		copy,
	);
	// Last and alone: the core tests rebuild the copy, which deletes the dist/ that the steps above
	// read. Some of them spawn compilers under Bun's default five-second limit; a longer default
	// changes no assertion and no coverage threshold.
	await run(["bun", "run", "test:coverage", "--timeout", "60000"], copy);
}

/** Runs one reproducer, reports its outcome and removes everything it created. */
export async function reproduce(ticket: string, steps: () => Promise<void>): Promise<void> {
	try {
		await steps();
		console.log(`\n${ticket} reproduced`);
	} catch (error) {
		console.error(
			`\n${ticket} reproducer failed: ${error instanceof Error ? error.message : error}`,
		);
		process.exitCode = 1;
	} finally {
		rmSync(work, { recursive: true, force: true, maxRetries: 3 });
		if (interrupted !== undefined) process.exitCode = interrupted;
	}
}
