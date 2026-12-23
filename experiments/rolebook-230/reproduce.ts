/**
 * ROLEBOOK-230 reproducer. Run it after `bun ci`, with the four URLs of a disposable
 * PostgreSQL 18 that README.md lists:
 *
 *   bun experiments/rolebook-230/reproduce.ts [--profile | --bench [benchmark options]]
 *
 * It applies catalog-access.patch to a temporary copy of `HEAD`, makes a second copy of the package
 * there that uses the alternative SQL, and runs the experiment. The checkout never changes. It also
 * checks the committed records with evidence.ts.
 * --profile and --bench run the timed profile or comparison instead of the tests.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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

/** The tests of catalog-access.test.ts in order. A missing, skipped or renamed one fails the run. */
const NAMES = [
	"the alternative changes four fragments and nothing else in the query",
	"evidence: the two registered tables in database mode",
	"evidence: the two registered tables in checked mode",
	"evidence: enums, a schema of their own and unique identity under another name",
	"evidence: nested domains, a domain over an enum, generated columns and quoted names",
	"evidence: nested partitions with unique indexes",
	"evidence: repeated collations are read once, and changed evidence never compares equal",
	"evidence: active row level security with the tenant setting",
	"evidence: a search configuration, joined dimensions and a relationship",
	"database: both copies drain the same 400 grants with interchangeable cursors and totals",
	"checked: both copies drain the same 400 grants with interchangeable cursors and totals",
	"every operation of the trial uses the alternative once, and registration never does",
	"typed selections, aggregates, projections and search return the same from both copies",
	"a cursor stays bound to its mode in both copies",
	"membership, privilege, name, constraint, index and policy changes are seen by both copies",
	"enum, domain, collation and partition changes are seen by both copies",
	"active RLS receives each operation's own tenant through the alternative",
	"a changed session role is refused by both copies",
	"concurrent DDL waits for an operation, and an operation waits for concurrent DDL",
	"failed statements keep the original codes, rollback and connection handling",
	"two connections run overlapping operations with the alternative",
	"unsupported registrations keep their refusal and never reach the alternative",
	"a server that is not PostgreSQL 18 keeps the original text",
	"the comparison passes, confirms, stops or stays inconclusive by the fixed rules",
	"only a complete pass in both sessions is a go",
	"the benchmark refuses options that could mix up two runs, and leaves the file alone",
	"an interrupted block or confirmation stays unrun when its file is resumed",
];
/** The tests of evidence.test.ts, which run in the checkout and need no database. */
const EVIDENCE_NAMES = [
	"the committed records pass",
	"no block and four empty blocks fail, although the frozen verdict calls the four a go",
	"a repeated, unfinished or later block fails",
	"a missing, repeated or renamed workload or work record fails",
	"missing or invalid counters of an arm fail",
	"block counts are zero only for the workloads that were not replayed",
	"a missing series of the profile fails, also without its median",
	"a sample that is no number fails, also when no percentile changes",
	"missing idle CPU, connection waits and profile counters fail",
	"a statement count that is no number fails",
	"a pre-start idle CPU share that is no number fails",
	"a session that is no number fails",
	"edited samples, counters, classifications and verdicts fail",
	"an edited profile fails",
	"other plan or patch bytes fail",
	"idle CPU and logs that disagree fail",
	"one changed character in a record fails its digest",
];

const [mode, ...options] = process.argv.slice(2);
const work = mkdtempSync(join(tmpdir(), "rolebook-230-"));
const copy = join(work, "rolebook");
const suite = join(copy, "packages/query-postgres");
const trial = join(copy, "packages/query-postgres-trial");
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
// Replaces exactly one occurrence, or fails.
function edit(from: string, to: string, before: string, after: string) {
	const parts = readFileSync(from, "utf8").split(before);
	if (parts.length !== 2) throw Error(`expected one \`${before}\` in ${from}`);
	writeFileSync(to, parts.join(after));
}
// Both forms of the original SQL have to keep every byte. The function is exported only for this.
const EXPOSE = ["const sql = (search", "export const sql = (search"] as const;
const COMPARE = `
import { sql as head } from "./src/head-sql.ts";
import { sql as trial } from "../query-postgres-trial/src/trial-sql.ts";
for (const search of [false, true]) {
	if (trial(search, false) !== head(search)) throw Error("the original SQL changed");
	if (trial(search, true) === head(search)) throw Error("the alternative SQL is missing");
}
console.log("the original SQL has the same bytes, with and without search");`;
function unescape(text: string) {
	const entities: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
	return text.replace(/&(lt|gt|quot|apos|amp|#39);/g, (_, name) => entities[name] ?? "'");
}
function checkReport(file: string, path: string, expected: readonly string[]) {
	const report = readFileSync(file, "utf8");
	const totals = /<testsuites\b[^>]*>/.exec(report)?.[0] ?? "";
	if (!totals.includes(' failures="0"') || !totals.includes(' skipped="0"'))
		throw Error(`expected no failed and no skipped test, got ${totals}`);
	const tags = (name: string) =>
		[...report.matchAll(new RegExp(`<${name}\\b[^>]*>`, "g"))]
			.map(([tag]) => tag)
			.filter((tag) => tag.includes(` file="${path}"`));
	const own = tags("testsuite");
	if (own.length !== 1 || !own[0]?.includes(` tests="${expected.length}"`))
		throw Error(`expected ${expected.length} tests in ${path}, got ${own}`);
	const names = tags("testcase").map((tag) => unescape(/\sname="([^"]*)"/.exec(tag)?.[1] ?? ""));
	if (JSON.stringify(names) !== JSON.stringify(expected))
		throw Error(`${path} did not run the expected tests:\n${names.join("\n")}`);
	console.log(`${totals}\n${names.length} tests of ${path} ran in order`);
}
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

try {
	if (mode !== undefined && mode !== "--profile" && mode !== "--bench")
		throw Error("the first option can only be --profile or --bench");
	if (mode === "--bench") {
		if (options.includes("--profile")) throw Error("--bench takes no --profile");
		const profile = JSON.parse(readFileSync(join(import.meta.dir, "profile.json"), "utf8"));
		if (profile.verdict !== "BUILD") throw Error("profile.json does not allow the comparison");
	}
	for (const name of [
		"ROLEBOOK_POSTGRES_TEST_URL",
		"ROLEBOOK_QUERY_READER_URL",
		"ROLEBOOK_POSTGRES_SETUP_URL",
		"ROLEBOOK_POSTGRES_MAINTENANCE_URL",
	])
		if (!process.env[name]) throw Error(`${name} is required`);
	if (!readFileSync(join(import.meta.dir, "README.md"), "utf8").includes(digest(PATCH)))
		throw Error(`README.md does not record the patch's SHA-256 ${digest(PATCH)}`);
	if (mode === undefined) {
		run(ROOT, "bun", join(import.meta.dir, "evidence.ts"));
		const report = join(work, "evidence.xml");
		const file = "experiments/rolebook-230/evidence.test.ts";
		run(ROOT, "bun", "test", file, "--reporter=junit", `--reporter-outfile=${report}`);
		checkReport(report, file, EVIDENCE_NAMES);
		// The estimated cost of the alternative is above the default jit_above_cost in some tests, and
		// four of them reached their time limit on the hosted image. That suggests JIT compilation, but
		// its effect was not isolated. These runs check results and not time, so they go without JIT.
		// --profile and --bench keep the server's setting.
		process.env.PGOPTIONS = `${process.env.PGOPTIONS ?? ""} -c jit=off`.trim();
	}

	mkdirSync(copy);
	run(ROOT, "git", "archive", "--format=tar", "-o", join(work, "head.tar"), "HEAD");
	const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" });
	process.env.ROLEBOOK_230_REVISION = `${head.stdout.trim()}, patch ${digest(PATCH)}, plan ${digest(PLAN)}`;
	run(ROOT, "tar", "-xf", join(work, "head.tar"), "-C", copy);
	edit(join(suite, "src/catalog.ts"), join(suite, "src/head-sql.ts"), ...EXPOSE);
	run(copy, "git", "apply", ...SHARED.map((file) => `--include=${TESTS}/${file}`), BASE);
	// When this fails, README.md explains how to regenerate the patch.
	run(copy, "git", "apply", "--verbose", PATCH);
	copyFileSync(PLAN, join(copy, TESTS, "catalog-access-plan.ts"));
	// `git apply` can skip every file and still exit 0 when it resolves paths against another root.
	if (!existsSync(join(suite, "tests/catalog-access.test.ts")))
		throw Error("git apply exited 0 without applying the patch");
	run(copy, "bun", "ci", "--offline");
	run(copy, "bun", "run", "build");
	run(join(copy, "packages/query-testkit"), "bun", "run", "build");
	// The second copy differs in one literal.
	cpSync(suite, trial, { recursive: true, verbatimSymlinks: true });
	const lease = join(trial, "src/lease.ts");
	edit(lease, lease, "const probeAccess = false;", "const probeAccess = true;");
	edit(join(trial, "src/catalog.ts"), join(trial, "src/trial-sql.ts"), ...EXPOSE);
	run(suite, "bun", "-e", COMPARE);
	for (const file of [join(suite, "src/head-sql.ts"), join(trial, "src/trial-sql.ts")])
		rmSync(file);
	rmSync(join(trial, "src/head-sql.ts"));

	// The benchmark runs in the caller's directory, so a relative --out or --resume outlives the copy.
	const bench = join(suite, "tests/catalog-access.bench.ts");
	if (mode === "--profile") run(process.cwd(), "bun", bench, "--profile", ...options);
	else if (mode === "--bench") run(process.cwd(), "bun", bench, ...options);
	else {
		const lint = ["oxlint", "--deny-warnings", "--report-unused-disable-directives"];
		run(copy, "bunx", "--no-install", ...lint, "packages/query-postgres");
		run(copy, "bunx", "--no-install", "oxfmt", "--check", "packages/query-postgres");
		run(suite, "bun", "run", "typecheck");
		run(suite, "bun", "run", "typecheck:tests");
		// The whole suite of the package with its coverage gate, in both copies.
		for (const [name, directory] of Object.entries({ suite, trial })) {
			const report = join(work, `${name}.xml`);
			const junit = ["--reporter=junit", `--reporter-outfile=${report}`];
			run(directory, "bun", "run", "test:coverage", "--timeout", "120000", ...junit);
			checkReport(report, "tests/catalog-access.test.ts", NAMES);
		}
		run(copy, "bun", bench, "--profile", "--smoke");
		run(copy, "bun", bench, "--smoke");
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
