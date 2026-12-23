/**
 * Proves that the authoring editor cannot silently lose, reorder or repeat a value operator.
 *
 * Each case edits the offered list in its own disposable copy of the repository's sources, then
 * runs the real source type check (`bun run typecheck`) and the introspector tests there:
 *
 * - the unmodified copy passes both;
 * - removing any one operator fails the type check with exactly the missing-operator error naming
 *   it, and independently fails the handwritten order test;
 * - an unknown entry fails the type check;
 * - swapping two entries fails the order test, and repeating one fails the uniqueness test.
 *
 * A broken import, a missing compiler or any other failure does not count as a caught case.
 *
 * Run from anywhere after `bun ci`: `bun verification/authoring/operator-omissions.ts`
 */
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const SOURCE = "src/internal/authoring-introspector.ts";
const SUITE = "tests/v4-authoring-introspector.test.ts";
const COPIED = ["src", "typecheck", SUITE, "package.json", "tsconfig.json", "bunfig.toml"];
const ORDER_TEST = "offers every operator in presentation order";
const UNIQUENESS_TEST = "offers no operator twice";
const CONCURRENCY = 4;
const TIMEOUT_MS = 60_000;

// Handwritten on purpose: the source list must match this, not define it.
const OPERATORS = [
	"equals",
	"notEquals",
	"oneOf",
	"noneOf",
	"contains",
	"containsAll",
	"sizeEquals",
	"startsWith",
	"endsWith",
	"lessThan",
	"lessThanOrEqual",
	"greaterThan",
	"greaterThanOrEqual",
];

type Run = { readonly exitCode: number; readonly output: string };
type Case = {
	readonly name: string;
	readonly operators: readonly string[];
	/** Returns why the case is not proven, or `undefined` when it is. */
	readonly judge: (typecheck: Run, suite: Run) => string | undefined;
};

/** The first line of each compiler error; its indented detail lines are joined on. */
function compilerErrors(output: string): string[] {
	const errors: string[] = [];
	for (const line of output.split("\n")) {
		if (/^\S.*\(\d+,\d+\): error TS\d+: /.test(line)) errors.push(line);
		else if (line.startsWith("  ") && errors.length > 0)
			errors[errors.length - 1] += `\n${line.trimEnd()}`;
	}
	return errors;
}

const failedTests = (output: string): string[] =>
	[...output.matchAll(/^\(fail\) (?:.* > )?(.+?)(?: \[[\d.]+m?s\])?$/gm)].map(
		(match) => match[1] as string,
	);

const typecheckPassed = (run: Run): boolean =>
	run.exitCode === 0 && compilerErrors(run.output).length === 0;

function rejectsOmission(typecheck: Run, operator: string): string | undefined {
	const errors = compilerErrors(typecheck.output);
	if (typecheck.exitCode === 0) return "the type check passed";
	if (errors.length !== 1) return `expected one compiler error, got ${errors.length}`;
	const [error] = errors as [string];
	if (!error.startsWith(`${SOURCE}(`) || !error.includes(": error TS2322: "))
		return "the compiler error is not an assignment error in the introspector";
	if (!error.includes(`required in type '{ readonly missingOperator: "${operator}"; }'`))
		return `the compiler error does not name ${operator} as the missing operator`;
	return undefined;
}

function failsTest(suite: Run, name: string): string | undefined {
	if (suite.exitCode === 0) return "the introspector tests passed";
	return failedTests(suite.output).includes(name) ? undefined : `"${name}" did not fail`;
}

const swapped = [...OPERATORS];
[swapped[9], swapped[10]] = [swapped[10] as string, swapped[9] as string];

const CASES: readonly Case[] = [
	{
		name: "baseline",
		operators: OPERATORS,
		judge: (typecheck, suite) => {
			if (!typecheckPassed(typecheck)) return "the type check failed";
			return suite.exitCode === 0 && failedTests(suite.output).length === 0
				? undefined
				: "the introspector tests failed";
		},
	},
	...OPERATORS.map((operator): Case => ({
		name: `omit ${operator}`,
		operators: OPERATORS.filter((entry) => entry !== operator),
		judge: (typecheck, suite) =>
			rejectsOmission(typecheck, operator) ?? failsTest(suite, ORDER_TEST),
	})),
	{
		name: "add an unknown operator",
		operators: [...OPERATORS, "resembles"],
		judge: (typecheck) =>
			typecheck.exitCode !== 0 &&
			compilerErrors(typecheck.output).some(
				(error) =>
					error.startsWith(`${SOURCE}(`) &&
					error.includes(`Type '"resembles"' is not assignable to type 'ValueOperator'`),
			)
				? undefined
				: "the type check did not reject the unknown operator",
	},
	{
		name: `swap ${OPERATORS[9]} and ${OPERATORS[10]}`,
		operators: swapped,
		judge: (typecheck, suite) =>
			typecheckPassed(typecheck) ? failsTest(suite, ORDER_TEST) : "the type check failed",
	},
	{
		name: `repeat ${OPERATORS[0]}`,
		operators: [...OPERATORS, OPERATORS[0] as string],
		judge: (typecheck, suite) =>
			typecheckPassed(typecheck) ? failsTest(suite, UNIQUENESS_TEST) : "the type check failed",
	},
];

const LIST =
	/(const OFFERED_OPERATORS = \[)([^\]]*)(\] as const satisfies readonly ValueOperator\[\];)/g;

/** Splits the source around the offered list, refusing a source this script no longer describes. */
function offeredList(source: string): (operators: readonly string[]) => string {
	const matches = [...source.matchAll(LIST)];
	if (matches.length !== 1)
		throw new Error(`${SOURCE}: expected one offered-operator list, found ${matches.length}`);
	const entries = [...(matches[0]?.[2] ?? "").matchAll(/"([^"]*)"/g)].map((match) => match[1]);
	if (JSON.stringify(entries) !== JSON.stringify(OPERATORS))
		throw new Error(`${SOURCE}: the offered list is not the expected one: ${entries.join(", ")}`);
	return (operators) =>
		source.replace(LIST, (_all, open: string, _entries, close: string) =>
			[open, ...operators.map((operator) => `\t"${operator}",`), close].join("\n"),
		);
}

async function run(cwd: string, args: readonly string[]): Promise<Run> {
	const child = Bun.spawn([process.execPath, ...args], {
		cwd,
		env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
		stdout: "pipe",
		stderr: "pipe",
		timeout: TIMEOUT_MS,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { exitCode, output: `${stdout}\n${stderr}` };
}

const withOperators = offeredList(await readFile(join(ROOT, SOURCE), "utf8"));
const workspace = await mkdtemp(join(tmpdir(), "rolebook-operator-omissions-"));

async function prove(entry: Case, index: number): Promise<boolean> {
	const copy = join(workspace, String(index));
	await mkdir(copy);
	for (const path of COPIED) await cp(join(ROOT, path), join(copy, path), { recursive: true });
	await symlink(join(ROOT, "node_modules"), join(copy, "node_modules"), "dir");
	await writeFile(join(copy, SOURCE), withOperators(entry.operators));
	const [typecheck, suite] = await Promise.all([
		run(copy, ["run", "typecheck"]),
		run(copy, ["test", SUITE]),
	]);
	const problem = entry.judge(typecheck, suite);
	console.log(`${problem === undefined ? "ok  " : "FAIL"} ${entry.name}`);
	if (problem !== undefined)
		console.log(`${problem}\n--- typecheck\n${typecheck.output}\n--- tests\n${suite.output}`);
	return problem === undefined;
}

let proven = 0;
try {
	const queue = [...CASES.entries()];
	await Promise.all(
		Array.from({ length: CONCURRENCY }, async () => {
			for (let next = queue.shift(); next !== undefined; next = queue.shift())
				if (await prove(next[1], next[0])) proven++;
		}),
	);
} finally {
	await rm(workspace, { recursive: true, force: true });
}
console.log(`${proven} of ${CASES.length} cases proven with Bun ${Bun.version}`);
if (proven !== CASES.length) process.exit(1);
