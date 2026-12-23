/**
 * ROLEBOOK-175 reproducer. Run from anywhere in the repository, after `bun ci`:
 *
 *   bun run experiment:175
 *
 * It applies strict-point.patch to a temporary copy of the committed tree (`git archive HEAD`),
 * installs and builds that copy, and runs the experiment's checks there. The checkout itself is never changed.
 * It fails when the patch no longer applies, when any check fails, or when a public declaration
 * mentions the experiment. README.md beside this file explains the experiment and the patch.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const ROOT = resolve(import.meta.dir, "../..");
const PATCH = join(import.meta.dir, "strict-point.patch");
const EXPECTED = { baseline: 75, expectedCore: 45, expectedRefusal: 30, strictExecuted: 75 };
/** Names the patch adds. None may reach a public declaration file. */
const STRICT_NAMES =
	/compileStrictPolicy|createStrictPointAuthorizer|StrictPoint|StrictCompile|StrictFactValidator|StrictRefusal|strict-policy|FACTS_INVALID|evaluateOneShotPoint|CapturedPointRequest|beforeRules|validateCaptured/;

const work = mkdtempSync(join(tmpdir(), "rolebook-175-"));
const copy = join(work, "rolebook");
const running = new Set<Bun.Subprocess>();

function cleanUp(): void {
	for (const child of running) child.kill();
	rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
for (const [signal, code] of [
	["SIGINT", 130],
	["SIGTERM", 143],
] as const)
	process.once(signal, () => {
		cleanUp();
		process.exit(code);
	});

/** Runs one command, then prints its whole output, so parallel steps do not interleave. */
async function run(command: readonly string[], cwd: string): Promise<void> {
	const started = performance.now();
	const child = Bun.spawn([...command], {
		cwd,
		// Git must not treat the copy as part of a repository that encloses the temporary directory.
		env: { ...process.env, GIT_CEILING_DIRECTORIES: work },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	running.add(child);
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	running.delete(child);
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(`\n$ ${command.join(" ")} (exit ${code}, ${seconds}s)\n${stdout}${stderr}`.trimEnd());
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
	await run(["git", "archive", "--format=tar", "-o", archive, "HEAD"], ROOT);
	await run(["tar", "-xf", archive, "-C", copy], ROOT);
	await run(["git", "apply", "--check", PATCH], copy);
	await run(["git", "apply", PATCH], copy);
	// `git apply` can skip every file and still exit 0 when it resolves paths against another root.
	if (!existsSync(join(copy, "src/internal/strict-policy.ts")))
		throw new Error("git apply exited 0 without applying the patch");
	// A link to the checkout's node_modules is not enough: the core tests build workspace packages,
	// which need their own node_modules, and `@rolebook/core` would resolve to the unpatched checkout.
	await run(["bun", "ci"], copy);
}

function checkPublicDeclarations(): void {
	for (const file of ["dist/index.d.ts", "dist/authoring.d.ts"]) {
		const name = STRICT_NAMES.exec(readFileSync(join(copy, file), "utf8"))?.[0];
		if (name !== undefined) throw new Error(`${file} mentions ${name}`);
	}
	console.log("\ndist/index.d.ts and dist/authoring.d.ts do not mention the experiment");
}

async function countCases(): Promise<void> {
	const { compileStrictPolicy } = (await import(join(copy, "dist/internal/strict-policy.js"))) as {
		compileStrictPolicy: unknown;
	};
	const { checkCases } = (await import(join(copy, "tests/rolebook-baseline/strict-cases.mjs"))) as {
		checkCases(compile: unknown): typeof EXPECTED;
	};
	const count = checkCases(compileStrictPolicy);
	console.log(
		`\nROLEBOOK-175: ${count.strictExecuted} cases executed, ${count.expectedCore} unchanged, ${count.expectedRefusal} refused`,
	);
	if (!isDeepStrictEqual(count, EXPECTED))
		throw new Error(`expected ${JSON.stringify(EXPECTED)}, got ${JSON.stringify(count)}`);
}

try {
	checkPatchDigest();
	await prepareCopy();
	await run(["bun", "run", "build"], copy);
	checkPublicDeclarations();
	// These three only read the built copy. Wait for all of them, so that none is still running
	// when the copy is removed and every failure is reported.
	const checks = await Promise.allSettled([
		run(["bun", "test", "tests/v4-strict-policy.test.ts"], copy),
		// These steps share the machine, and some core tests spawn compilers under Bun's default
		// five-second limit. A longer default changes no assertion and no coverage threshold.
		run(["bun", "run", "test:coverage", "--timeout", "60000"], copy),
		run(
			[
				"bun",
				"packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts",
				"--check",
			],
			copy,
		),
	]);
	const failures = checks.flatMap((check) => (check.status === "rejected" ? [check.reason] : []));
	if (failures.length > 0) throw new AggregateError(failures, failures.map(String).join("; "));
	await countCases();
} catch (error) {
	console.error(`\nexperiment:175 failed: ${error instanceof Error ? error.message : error}`);
	process.exitCode = 1;
} finally {
	cleanUp();
}
