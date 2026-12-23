/**
 * ROLEBOOK-206 reproducer. Run it after `bun ci`, with the three URLs of a disposable
 * PostgreSQL 18 from docs/MAINTAINING.md:
 *
 *   bun experiments/rolebook-206/reproduce.ts [--bench [benchmark options]]
 *
 * It applies prepared-catalog.patch to a temporary copy of `HEAD` and runs the experiment there.
 * The checkout never changes. --bench runs the benchmark instead of the tests.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const PATCH = join(import.meta.dir, "prepared-catalog.patch");
/** Update this together with the patch. A skipped test fails the run. */
const TESTS = 20;

const bench = process.argv[2] === "--bench" ? process.argv.slice(3) : undefined;
const work = mkdtempSync(join(tmpdir(), "rolebook-206-"));
const copy = join(work, "rolebook");
const suite = join(copy, "packages/query-postgres");
// The terminal or the runner signals the running command too. It ends, `run` throws, and the
// cleanup below still happens.
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) process.on(signal, () => {});

function run(cwd: string, ...command: string[]) {
	console.log(`\n$ ${command.join(" ")}`);
	const [file = "", ...args] = command;
	const { status, signal } = spawnSync(file, args, {
		cwd,
		stdio: "inherit",
		env: {
			...process.env,
			ROLEBOOK_REQUIRE_POSTGRES: "1",
			// The copy is not a repository. Git must neither find one above it nor use the caller's.
			...(cwd === ROOT
				? {}
				: {
						GIT_CEILING_DIRECTORIES: work,
						GIT_DIR: undefined,
						GIT_WORK_TREE: undefined,
						GIT_INDEX_FILE: undefined,
						GIT_COMMON_DIR: undefined,
					}),
		},
	});
	if (status !== 0) throw Error(`\`${command.join(" ")}\` ended with ${signal ?? status}`);
}

try {
	for (const name of ["TEST", "SETUP"])
		if (!process.env[`ROLEBOOK_POSTGRES_${name}_URL`])
			throw Error(`ROLEBOOK_POSTGRES_${name}_URL is required`);
	if (!process.env.ROLEBOOK_QUERY_READER_URL) throw Error("ROLEBOOK_QUERY_READER_URL is required");
	const digest = createHash("sha256").update(readFileSync(PATCH)).digest("hex");
	if (!readFileSync(join(import.meta.dir, "README.md"), "utf8").includes(digest))
		throw Error(`README.md does not record the patch's SHA-256 ${digest}`);

	mkdirSync(copy);
	run(ROOT, "git", "archive", "--format=tar", "-o", join(work, "head.tar"), "HEAD");
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
	process.env.ROLEBOOK_206_REVISION = `${head.stdout.trim()} with patch ${digest}`;
	run(ROOT, "tar", "-xf", join(work, "head.tar"), "-C", copy);
	// When this fails, README.md explains how to regenerate the patch.
	run(copy, "git", "apply", "--verbose", PATCH);
	// `git apply` can skip every file and still exit 0 when it resolves paths against another root.
	if (!existsSync(join(suite, "tests/catalog-prepared.test.ts")))
		throw Error("git apply exited 0 without applying the patch");
	run(copy, "bun", "ci", "--offline");
	run(copy, "bun", "run", "build");
	run(join(copy, "packages/query-testkit"), "bun", "run", "build");
	// The benchmark runs in the caller's directory, so a relative --out or --resume outlives the copy.
	if (bench) run(process.cwd(), "bun", join(suite, "tests/catalog-prepared.bench.ts"), ...bench);
	else {
		const lint = ["oxlint", "--deny-warnings", "--report-unused-disable-directives"];
		run(copy, "bunx", "--no-install", ...lint, "packages/query-postgres");
		run(copy, "bunx", "--no-install", "oxfmt", "--check", "packages/query-postgres");
		run(suite, "bun", "run", "typecheck");
		run(suite, "bun", "run", "typecheck:tests");
		const report = join(work, "suite.xml");
		const junit = ["--reporter=junit", `--reporter-outfile=${report}`];
		run(suite, "bun", "test", "tests/catalog-prepared.test.ts", "--timeout", "60000", ...junit);
		const totals = /<testsuites\b[^>]*>/.exec(readFileSync(report, "utf8"))?.[0] ?? "";
		if (!totals.includes(` tests="${TESTS}"`) || !totals.includes(' skipped="0"'))
			throw Error(`expected ${TESTS} tests and none skipped, got ${totals}`);
		// The package's own suite and coverage gate, now with the candidate wired in.
		run(suite, "bun", "run", "test:coverage", "--timeout", "120000");
		// Two pairs per workload check the harness. A smoke run withholds every timing.
		run(copy, "bun", join(suite, "tests/catalog-prepared.bench.ts"), "--smoke");
	}
	console.log("\nROLEBOOK-206 reproduced");
} catch (error) {
	console.error(
		`\nROLEBOOK-206 reproducer failed: ${error instanceof Error ? error.message : error}`,
	);
	process.exitCode = 1;
} finally {
	rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
