/**
 * ROLEBOOK-230 reproducer. Run it after `bun ci`, with the four URLs of a disposable
 * PostgreSQL 18 that README.md lists:
 *
 *   bun experiments/rolebook-230/reproduce.ts                      # smoke run
 *   bun experiments/rolebook-230/reproduce.ts --profile --out FILE # the timed profile
 *
 * It applies catalog-access.patch to a temporary copy of `HEAD` and runs the experiment there.
 * The checkout never changes.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const PATCH = join(import.meta.dir, "catalog-access.patch");
const PLAN = join(import.meta.dir, "plan.ts");
// Two test files come from the ROLEBOOK-206 patch: its fixture and its checkpoint file. Nothing else
// of that patch is applied, so its candidate is not there.
const BASE = resolve(import.meta.dir, "../rolebook-206/prepared-catalog.patch");
const TESTS = "packages/query-postgres/tests";
const SHARED = ["catalog-prepared-harness.ts", "catalog-prepared-checkpoint.ts"];

const bench = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "rolebook-230-"));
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
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

try {
	for (const name of [
		"ROLEBOOK_POSTGRES_TEST_URL",
		"ROLEBOOK_QUERY_READER_URL",
		"ROLEBOOK_POSTGRES_SETUP_URL",
		"ROLEBOOK_POSTGRES_MAINTENANCE_URL",
	])
		if (!process.env[name]) throw Error(`${name} is required`);
	if (!readFileSync(join(import.meta.dir, "README.md"), "utf8").includes(digest(PATCH)))
		throw Error(`README.md does not record the patch's SHA-256 ${digest(PATCH)}`);

	mkdirSync(copy);
	run(ROOT, "git", "archive", "--format=tar", "-o", join(work, "head.tar"), "HEAD");
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
	process.env.ROLEBOOK_230_REVISION = `${head.stdout.trim()}, patch ${digest(PATCH)}, plan ${digest(PLAN)}`;
	run(ROOT, "tar", "-xf", join(work, "head.tar"), "-C", copy);
	run(copy, "git", "apply", ...SHARED.map((file) => `--include=${TESTS}/${file}`), BASE);
	// When this fails, README.md explains how to regenerate the patch.
	run(copy, "git", "apply", "--verbose", PATCH);
	copyFileSync(PLAN, join(copy, TESTS, "catalog-access-plan.ts"));
	// `git apply` can skip every file and still exit 0 when it resolves paths against another root.
	if (!existsSync(join(suite, "tests/catalog-access.bench.ts")))
		throw Error("git apply exited 0 without applying the patch");
	run(copy, "bun", "ci", "--offline");
	run(copy, "bun", "run", "build");
	run(join(copy, "packages/query-testkit"), "bun", "run", "build");
	// The benchmark runs in the caller's directory, so a relative --out outlives the copy.
	const script = join(suite, "tests/catalog-access.bench.ts");
	if (bench.length > 0) run(process.cwd(), "bun", script, ...bench);
	else {
		run(suite, "bun", "run", "typecheck:tests");
		run(copy, "bun", script, "--profile", "--smoke");
	}
	console.log("\nROLEBOOK-230 reproduced");
} catch (error) {
	console.error(
		`\nROLEBOOK-230 reproducer failed: ${error instanceof Error ? error.message : error}`,
	);
	process.exitCode = 1;
} finally {
	rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
