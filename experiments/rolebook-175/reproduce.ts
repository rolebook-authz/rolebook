/**
 * ROLEBOOK-175 reproducer. Run from anywhere in the repository, after `bun ci`:
 *
 *   bun experiments/rolebook-175/reproduce.ts
 *
 * It applies strict-point.patch to a temporary copy of the committed tree (`git archive HEAD`),
 * installs and builds that copy, and runs the experiment's checks there. The checkout itself is
 * never changed. It fails when the patch no longer applies, when a check fails or a strict test does
 * not run, or when a public declaration mentions the experiment. README.md beside this file explains the experiment and the patch.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ROOT = resolve(import.meta.dir, "../..");
const PATCH = join(import.meta.dir, "strict-point.patch");
const STRICT_SUITE = "tests/v4-strict-policy.test.ts";
/** What the patch must produce. Update these numbers together with the patch. */
const EXPECTED = {
	cases: { baseline: 75, expectedCore: 45, expectedRefusal: 30, strictExecuted: 75 },
	strictSuite: { tests: 86, failures: 0, skipped: 0 },
};
/** Names the patch adds. None may reach a public declaration file. */
const STRICT_NAMES =
	/compileStrictPolicy|createStrictPointAuthorizer|StrictPoint|StrictCompile|StrictFactValidator|StrictRefusal|strict-policy|FACTS_INVALID|evaluateOneShotPoint|CapturedPointRequest|beforeRules|validateCaptured/;

const work = mkdtempSync(join(tmpdir(), "rolebook-175-"));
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

// An interrupt only ends the running commands. `run` then throws, and the one cleanup at the end of
// this file removes the copy after every command has exited.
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
	if (cwd !== copy) return env;
	// The copy is not a repository. Git must neither look for one above it nor use the caller's, which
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

/** Runs one command, then prints its whole output, so parallel steps do not interleave. */
async function run(command: readonly string[], cwd: string): Promise<void> {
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
	const output = Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	const code = await child.exited;
	await endGroup(child.pid);
	groups.delete(child.pid);
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(
		`\n$ ${command.join(" ")} (exit ${code}, ${seconds}s)\n${(await output).join("")}`.trimEnd(),
	);
	if (interrupted !== undefined) throw new Error("interrupted");
	if (code !== 0) throw new Error(`\`${command.join(" ")}\` exited with ${code}`);
}

function checkPatchDigest(): void {
	const digest = createHash("sha256").update(readFileSync(PATCH)).digest("hex");
	console.log(`strict-point.patch sha256 ${digest}`);
	if (!readFileSync(join(import.meta.dir, "README.md"), "utf8").includes(digest))
		throw new Error("README.md does not record this patch's SHA-256; update it with the patch");
}

async function prepareCopy(): Promise<void> {
	const archive = join(work, "head.tar");
	mkdirSync(copy);
	mkdirSync(temporary);
	await run(["git", "archive", "--format=tar", "-o", archive, "HEAD"], ROOT);
	await run(["tar", "-xf", archive, "-C", copy], ROOT);
	rmSync(archive);
	try {
		await run(["git", "apply", "--check", PATCH], copy);
	} catch (cause) {
		if (interrupted !== undefined) throw cause;
		throw new Error(
			[
				"strict-point.patch no longer applies to this commit.",
				"This check keeps the unpublished ROLEBOOK-175 experiment working against the current Core",
				"sources, so a change to a file it patches, or to a source file that the decision-contract",
				"manifest pins, has to update the patch in the same pull request. For the commands, see",
				"experiments/rolebook-175/README.md#when-main-changes-a-patched-file",
			].join("\n"),
			{ cause },
		);
	}
	await run(["git", "apply", PATCH], copy);
	// `git apply` can skip every file and still exit 0 when it resolves paths against another root.
	if (!existsSync(join(copy, "src/internal/strict-policy.ts")))
		throw new Error("git apply exited 0 without applying the patch");
	// A link to the checkout's node_modules is not enough: the core tests build workspace packages,
	// which need their own node_modules, and `@rolebook/core` would resolve to the unpatched checkout.
	// The checkout's own `bun ci` has filled the cache, so this needs no registry.
	await run(["bun", "ci", "--offline"], copy);
}

function checkPublicDeclarations(): void {
	for (const file of ["dist/index.d.ts", "dist/authoring.d.ts"]) {
		const name = STRICT_NAMES.exec(readFileSync(join(copy, file), "utf8"))?.[0];
		if (name !== undefined) throw new Error(`${file} mentions ${name}`);
	}
	console.log("\ndist/index.d.ts and dist/authoring.d.ts do not mention the experiment");
}

async function countCases(): Promise<void> {
	const load = (path: string) => import(pathToFileURL(join(copy, path)).href);
	const { compileStrictPolicy } = (await load("dist/internal/strict-policy.js")) as {
		compileStrictPolicy: unknown;
	};
	const { checkCases } = (await load("tests/rolebook-baseline/strict-cases.mjs")) as {
		checkCases(compile: unknown): typeof EXPECTED.cases;
	};
	const count = checkCases(compileStrictPolicy);
	console.log(
		`\nROLEBOOK-175: ${count.strictExecuted} cases executed, ${count.expectedCore} unchanged, ${count.expectedRefusal} refused`,
	);
	expectEqual("strict cases", count, EXPECTED.cases);
}

/** `bun test` exits 0 when tests are skipped, so the report must show that every test ran. */
async function runStrictSuite(): Promise<void> {
	const report = join(work, "strict-suite.xml");
	await run(
		["bun", "test", STRICT_SUITE, "--reporter=junit", `--reporter-outfile=${report}`],
		copy,
	);
	const totals = /<testsuites\b[^>]*>/.exec(readFileSync(report, "utf8"))?.[0] ?? "";
	const total = (name: string) => Number(new RegExp(` ${name}="(\\d+)"`).exec(totals)?.[1]);
	expectEqual(
		"strict suite",
		{ tests: total("tests"), failures: total("failures"), skipped: total("skipped") },
		EXPECTED.strictSuite,
	);
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
	if (!isDeepStrictEqual(actual, expected))
		throw new Error(
			`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
		);
}

try {
	checkPatchDigest();
	await prepareCopy();
	await run(["bun", "run", "build"], copy);
	checkPublicDeclarations();
	await countCases();
	await runStrictSuite();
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
	console.log("\nROLEBOOK-175 reproduced");
} catch (error) {
	console.error(
		`\nROLEBOOK-175 reproducer failed: ${error instanceof Error ? error.message : error}`,
	);
	process.exitCode = 1;
} finally {
	rmSync(work, { recursive: true, force: true, maxRetries: 3 });
	if (interrupted !== undefined) process.exitCode = interrupted;
}
