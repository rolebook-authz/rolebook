/**
 * Proves that the authoring editor cannot silently lose, reorder or repeat a value operator.
 *
 * Each case edits the offered list in its own disposable copy of the repository's sources, then
 * runs the real source type check (`bun run typecheck`) there and, where the case depends on them,
 * the introspector tests:
 *
 * - the untouched copy passes both;
 * - removing any one operator fails the type check with exactly the missing-operator error naming
 *   it, and independently fails the handwritten order test;
 * - an entry widened to `ValueOperator` or typed `any`, or a spread of unknown or conditional length
 *   in place of an entry, counts as missing;
 * - a spread asserted as `never`, in place of one entry or of all, leaves every operator missing;
 * - an unknown entry fails the type check, and so does any entry that is not a `ValueOperator` when
 *   the list's own `satisfies` is gone, because the assignment that uses the list checks it again;
 * - swapping two entries fails the order test, and repeating one fails the uniqueness test.
 *
 * The list may hold only comma-separated double-quoted operators. The script refuses anything else
 * (an assertion, a comment, a spread) before editing, because rebuilding such a list would repair
 * it and prove nothing about the real source. `tests/v4-authoring-operator-omissions.test.ts`
 * checks those refusals.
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
/** Returns why the run does not prove its case, or `undefined` when it does. */
type Judge = (run: Run) => string | undefined;
export type Case = {
	readonly name: string;
	/** The edited list as TypeScript expressions; without it, the copied source stays untouched. */
	readonly entries?: readonly string[];
	/** Replaces the end of the list's declaration, from its closing bracket on. */
	readonly ending?: string;
	readonly typecheck: Judge;
	/** The introspector tests run only for a case that judges them. */
	readonly suite?: Judge;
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

const passesTypecheck: Judge = (run) =>
	run.exitCode === 0 && compilerErrors(run.output).length === 0
		? undefined
		: "the type check failed";

/** Requires exactly one compiler error, the one whose missing-operator type is printed like this. */
const reportsMissingType =
	(missing: string): Judge =>
	(run) => {
		const errors = compilerErrors(run.output);
		if (run.exitCode === 0) return "the type check passed";
		if (errors.length !== 1) return `expected one compiler error, got ${errors.length}`;
		const [error] = errors as [string];
		if (!error.startsWith(`${SOURCE}(`) || !error.includes(": error TS2322: "))
			return "the compiler error is not an assignment error in the introspector";
		if (!error.includes(`required in type '{ readonly missingOperator: ${missing}; }'`))
			return `the compiler error does not name ${missing} as missing`;
		return undefined;
	};

const reportsMissing = (...operators: readonly string[]): Judge =>
	reportsMissingType(operators.map(quoted).join(" | "));

/** The compiler prints the union of all value operators by its name. */
const reportsAllMissing = reportsMissingType("ValueOperator");

/** Requires exactly one compiler error: the introspector's `satisfies` rejecting this entry type. */
const reportsForeign =
	(type: string): Judge =>
	(run) => {
		const errors = compilerErrors(run.output);
		if (run.exitCode === 0) return "the type check passed";
		if (errors.length !== 1) return `expected one compiler error, got ${errors.length}`;
		const [error] = errors as [string];
		return error.startsWith(`${SOURCE}(`) &&
			error.includes(": error TS1360: ") &&
			error.includes("does not satisfy the expected type 'readonly ValueOperator[]'") &&
			error.includes(`Type '${type}' is not assignable to type 'ValueOperator'`)
			? undefined
			: `the compiler error does not reject an entry of type ${type}`;
	};

const failsTest =
	(name: string): Judge =>
	(run) => {
		if (run.exitCode === 0) return "the introspector tests passed";
		return failedTests(run.output).includes(name) ? undefined : `"${name}" did not fail`;
	};

const quoted = (operator: string): string => `"${operator}"`;
const ENTRIES = OPERATORS.map(quoted);
const WIDENED = [`${ENTRIES[0]} as ValueOperator`, ...ENTRIES.slice(1)];

/** The entries with the one for `operator` replaced by another expression. */
const replacing = (operator: string, expression: string): string[] =>
	ENTRIES.map((entry) => (entry === quoted(operator) ? expression : entry));

const swapped = [...ENTRIES];
[swapped[9], swapped[10]] = [swapped[10] as string, swapped[9] as string];

const CASES: readonly Case[] = [
	{
		name: "baseline",
		typecheck: passesTypecheck,
		suite: (run) =>
			run.exitCode === 0 && failedTests(run.output).length === 0
				? undefined
				: "the introspector tests failed",
	},
	...OPERATORS.map((operator): Case => ({
		name: `omit ${operator}`,
		entries: ENTRIES.filter((entry) => entry !== quoted(operator)),
		typecheck: reportsMissing(operator),
		suite: failsTest(ORDER_TEST),
	})),
	{
		name: "widen equals to ValueOperator",
		entries: WIDENED,
		typecheck: reportsMissing("equals"),
	},
	{
		name: "widen equals to ValueOperator and omit lessThanOrEqual",
		entries: WIDENED.filter((entry) => entry !== quoted("lessThanOrEqual")),
		typecheck: reportsMissing("equals", "lessThanOrEqual"),
	},
	{
		name: "replace lessThanOrEqual with a spread of ValueOperator[]",
		entries: replacing("lessThanOrEqual", "...([] as readonly ValueOperator[])"),
		typecheck: reportsMissing("lessThanOrEqual"),
	},
	...["equals", "lessThanOrEqual"].map((operator): Case => ({
		name: `replace ${operator} with an empty spread typed as ${operator}`,
		entries: replacing(operator, `...([] as readonly ${quoted(operator)}[])`),
		typecheck: reportsMissing(operator),
	})),
	{
		name: "replace lessThanOrEqual with a conditional spread",
		entries: replacing(
			"lessThanOrEqual",
			'...(Math.random() > 0 ? (["lessThanOrEqual"] as const) : ([] as const))',
		),
		typecheck: reportsMissing("lessThanOrEqual"),
	},
	{
		name: "replace lessThanOrEqual with a spread of never",
		entries: replacing("lessThanOrEqual", "...([] as never)"),
		typecheck: reportsAllMissing,
	},
	{
		name: "replace every entry with a spread of never",
		entries: ["...([] as never)"],
		typecheck: reportsAllMissing,
	},
	{
		name: "replace lessThanOrEqual with an implicit any",
		entries: replacing("lessThanOrEqual", String.raw`JSON.parse("\"equals\"")`),
		typecheck: reportsMissing("lessThanOrEqual"),
	},
	{
		name: "assert equals as any",
		entries: replacing("equals", '"equals" as any'),
		typecheck: reportsMissing("equals"),
	},
	{
		name: "add an unknown operator",
		entries: [...ENTRIES, quoted("resembles")],
		typecheck: (run) =>
			run.exitCode !== 0 &&
			compilerErrors(run.output).some(
				(error) =>
					error.startsWith(`${SOURCE}(`) &&
					error.includes(`Type '"resembles"' is not assignable to type 'ValueOperator'`),
			)
				? undefined
				: "the type check did not reject the unknown operator",
	},
	...(
		[
			[quoted("resembles"), quoted("resembles")],
			["123", "123"],
			["{}", "{}"],
			["null", "null"],
			["...([] as string[])", "string"],
			["...([] as unknown[])", "unknown"],
		] as const
	).map(([entry, type]): Case => ({
		name: `add ${entry} to a list without its own satisfies`,
		entries: [...ENTRIES, entry],
		ending: "] as const;",
		typecheck: reportsForeign(type),
	})),
	{
		name: `swap ${OPERATORS[9]} and ${OPERATORS[10]}`,
		entries: swapped,
		typecheck: passesTypecheck,
		suite: failsTest(ORDER_TEST),
	},
	{
		name: `repeat ${OPERATORS[0]}`,
		entries: [...ENTRIES, quoted(OPERATORS[0] as string)],
		typecheck: passesTypecheck,
		suite: failsTest(UNIQUENESS_TEST),
	},
];

const LIST =
	/^(const OFFERED_OPERATORS = \[)([\s\S]*?)(\] as const satisfies readonly ValueOperator\[\];)$/gm;

/** The operators in a list of comma-separated double-quoted literals; anything else is refused. */
function literalEntries(initializer: string): string[] {
	const literal = /\s*"([^"\\\n]*)"\s*(?:,|$)/y;
	const entries: string[] = [];
	for (let rest = initializer; rest.trim() !== ""; rest = initializer.slice(literal.lastIndex)) {
		const entry = literal.exec(initializer);
		if (entry === null)
			throw new Error(
				`${SOURCE}: the offered list may hold only double-quoted operators, found: ${rest.trim().split("\n", 1)[0]}`,
			);
		entries.push(entry[1] as string);
	}
	return entries;
}

/** Splits the source around the offered list, refusing a source this script no longer describes. */
function offeredList(source: string): (entries: readonly string[], ending?: string) => string {
	const matches = [...source.matchAll(LIST)];
	if (matches.length !== 1)
		throw new Error(`${SOURCE}: expected one offered-operator list, found ${matches.length}`);
	const operators = literalEntries(matches[0]?.[2] ?? "");
	if (JSON.stringify(operators) !== JSON.stringify(OPERATORS))
		throw new Error(`${SOURCE}: the offered list is not the expected one: ${operators.join(", ")}`);
	return (entries, ending) =>
		source.replace(LIST, (_all, open: string, _initializer, close: string) =>
			[open, ...entries.map((entry) => `\t${entry},`), ending ?? close].join("\n"),
		);
}

type Child = {
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	readonly exited: Promise<number>;
	kill(): void;
};
/** The file system, process and output access of the check, replaced by its unit tests. */
export type Host = {
	readFile(path: string, encoding: "utf8"): Promise<string>;
	writeFile(path: string, content: string): Promise<unknown>;
	mkdtemp(prefix: string): Promise<string>;
	mkdir(path: string): Promise<unknown>;
	cp(from: string, to: string, options: { recursive: true }): Promise<unknown>;
	symlink(target: string, path: string, type: "dir"): Promise<unknown>;
	rm(path: string, options: { recursive: true; force: true }): Promise<unknown>;
	spawn(cwd: string, args: readonly string[]): Child;
	log(message: string): void;
};
const HOST: Host = {
	readFile,
	writeFile,
	mkdtemp,
	mkdir,
	cp,
	symlink,
	rm,
	spawn: (cwd, args) =>
		Bun.spawn([process.execPath, ...args], {
			cwd,
			env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: TIMEOUT_MS,
		}),
	log: (message) => console.log(message),
};

/**
 * Runs every case, at most `CONCURRENCY` at once, and returns how many were proven. The first
 * failure of the check itself (not of a case) stops further cases. It is thrown once every started
 * case and command has ended and the workspace is removed, so nothing still runs in it.
 */
export async function proveCases(cases: readonly Case[] = CASES, host = HOST): Promise<number> {
	const withEntries = offeredList(await host.readFile(join(ROOT, SOURCE), "utf8"));
	const workspace = await host.mkdtemp(join(tmpdir(), "rolebook-operator-omissions-"));
	let failed = false;
	let failure: unknown;
	const fail = (error: unknown) => {
		if (!failed) failure = error;
		failed = true;
	};

	async function run(cwd: string, args: readonly string[]): Promise<Run> {
		let child: Child | undefined;
		try {
			child = host.spawn(cwd, args);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { exitCode, output: `${stdout}\n${stderr}` };
		} catch (error) {
			// Recorded at once: the worker sees it only after the case's other command has ended.
			fail(error);
			child?.kill();
			await child?.exited;
			throw error;
		}
	}

	async function prove(entry: Case, index: number): Promise<boolean> {
		const copy = join(workspace, String(index));
		await host.mkdir(copy);
		for (const path of COPIED)
			await host.cp(join(ROOT, path), join(copy, path), { recursive: true });
		await host.symlink(join(ROOT, "node_modules"), join(copy, "node_modules"), "dir");
		if (entry.entries !== undefined)
			await host.writeFile(join(copy, SOURCE), withEntries(entry.entries, entry.ending));
		const commands = [
			run(copy, ["run", "typecheck"]),
			entry.suite && run(copy, ["test", SUITE]),
		] as const;
		await Promise.allSettled(commands);
		const [typecheck, suite] = await Promise.all(commands);
		const problem = entry.typecheck(typecheck) ?? (suite && entry.suite?.(suite));
		host.log(`${problem === undefined ? "ok  " : "FAIL"} ${entry.name}`);
		if (problem !== undefined)
			host.log(
				`${problem}\n--- typecheck\n${typecheck.output}\n--- tests\n${suite?.output ?? "not run"}`,
			);
		return problem === undefined;
	}

	let proven = 0;
	const queue = [...cases.entries()];
	const work = async () => {
		while (!failed) {
			const next = queue.shift();
			if (next === undefined) return;
			try {
				if (await prove(next[1], next[0])) proven++;
			} catch (error) {
				fail(error);
			}
		}
	};
	try {
		await Promise.allSettled(Array.from({ length: CONCURRENCY }, work));
	} finally {
		// A failed removal must not hide the failure that came before it.
		await host.rm(workspace, { recursive: true, force: true }).catch(fail);
	}
	if (failed) throw failure;
	return proven;
}

if (import.meta.main) {
	const proven = await proveCases();
	console.log(`${proven} of ${CASES.length} cases proven with Bun ${Bun.version}`);
	if (proven !== CASES.length) process.exit(1);
}
