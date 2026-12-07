import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MutationDefinition, SourceEdit } from "./mutations.js";

/**
 * ROLEBOOK-72 mutation harness (R27). Every run starts from a fresh temporary copy of Core's
 * `src/` and of the strict decoder; the repository is never edited. A separate Bun process
 * evaluates the named assertions against the copy, so a hang is bounded by a timeout and a crash
 * cannot affect the test process.
 */
export type MutationResult =
	| { readonly status: "killed"; readonly disagreements: readonly string[] }
	| { readonly status: "survived" }
	/** Some named assertions disagree and some agree: a declared witness missed the mutation. */
	| {
			readonly status: "incomplete";
			readonly disagreements: readonly string[];
			readonly agreeing: readonly string[];
	  }
	| { readonly status: "harness_error"; readonly reason: string };

export interface HarnessOptions {
	readonly repoRoot: string;
	readonly fixtureDirectory: string;
	readonly timeoutMs?: number;
	readonly bunExecutable?: string;
}

export interface WorkerAssertion {
	readonly id: string;
	readonly verdict: "agree" | "disagree" | "fault";
	readonly detail: string;
}

export const DEFAULT_MUTATION_TIMEOUT_MS = 30_000;
const WORKER = join(import.meta.dir, "mutation-worker.ts");
const DECODER = join(import.meta.dir, "decoder.ts");

/** Copy Core's sources and the decoder into a new temporary directory. */
export function prepareIsolatedCopy(repoRoot: string): string {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-72-mutant-"));
	cpSync(join(repoRoot, "src"), join(directory, "src"), { recursive: true });
	copyFileSync(DECODER, join(directory, "decoder.ts"));
	return directory;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Apply exact edits. A target that is missing or occurs more than once, an edit that would not
 * change the text, a file outside the copy, and any read or write failure are harness errors: a
 * stale or non-applicable edit can never be mistaken for a kill or for an equivalent mutant.
 */
export function applyEdits(directory: string, edits: readonly SourceEdit[]): string | undefined {
	const root = resolve(directory);
	for (const change of edits) {
		const path = resolve(root, change.file);
		const inside = relative(root, path);
		if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
			return `edit target ${change.file} is outside the isolated copy`;
		if (change.find.length === 0) return `edit target in ${change.file} is empty`;
		if (change.find === change.replace) return `edit in ${change.file} does not change the source`;
		try {
			const text = readFileSync(path, "utf8");
			const occurrences = text.split(change.find).length - 1;
			if (occurrences !== 1)
				return `edit target in ${change.file} occurs ${occurrences} times (must be exactly once)`;
			writeFileSync(
				path,
				text.replace(change.find, () => change.replace),
			);
		} catch (error) {
			return `edit target ${change.file} could not be read or written: ${errorMessage(error)}`;
		}
	}
	return undefined;
}

const VERDICTS: readonly string[] = ["agree", "disagree", "fault"];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * Parse the worker's last stdout line. The protocol is exactly
 * `{"ok":true,"results":[{"id","verdict","detail"}...]}`: one result per named assertion, in order,
 * with `verdict` one of agree/disagree/fault, a string `detail`, and no other fields anywhere.
 * Anything else is a protocol fault, reported as a harness error rather than a kill or a survival.
 */
export function parseWorkerOutput(
	stdout: string,
	assertions: readonly string[],
): readonly WorkerAssertion[] | string {
	const line = stdout.trim().split("\n").at(-1) ?? "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return "worker output is not JSON";
	}
	if (!isPlainRecord(parsed) || !Array.isArray(parsed.results))
		return `worker reported no results: ${line.slice(0, 200)}`;
	if (!hasExactly(parsed, ["ok", "results"]) || parsed.ok !== true)
		return "worker output must be exactly {ok: true, results}";
	const results: unknown[] = parsed.results;
	if (results.length !== assertions.length)
		return "worker results do not match the named assertions";
	const checked: WorkerAssertion[] = [];
	for (const [index, result] of results.entries()) {
		if (!isPlainRecord(result) || !hasExactly(result, ["id", "verdict", "detail"]))
			return `worker result ${index} must be exactly {id, verdict, detail}`;
		if (typeof result.id !== "string" || result.id !== assertions[index])
			return "worker results do not match the named assertions";
		if (typeof result.verdict !== "string" || !VERDICTS.includes(result.verdict))
			return `worker result ${index} has an invalid verdict`;
		if (typeof result.detail !== "string") return `worker result ${index} has a non-string detail`;
		checked.push({
			id: result.id,
			verdict: result.verdict as WorkerAssertion["verdict"],
			detail: result.detail,
		});
	}
	return checked;
}

function workerEnvironment(): Record<string, string> {
	const env: Record<string, string> = { NO_COLOR: "1" };
	for (const key of ["PATH", "HOME", "TMPDIR"]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

interface WorkerRun {
	readonly error?: Error | undefined;
	readonly status: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
}

function spawnWorker(
	directory: string,
	assertions: readonly string[],
	options: HarnessOptions,
): WorkerRun {
	try {
		return spawnSync(
			options.bunExecutable ?? process.execPath,
			["--no-env-file", WORKER, directory, options.fixtureDirectory, ...assertions],
			{
				cwd: directory,
				encoding: "utf8",
				env: workerEnvironment(),
				timeout: options.timeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS,
				maxBuffer: 16 * 1024 * 1024,
			},
		);
	} catch (error) {
		return { error: error as Error, status: null, signal: null, stdout: "", stderr: "" };
	}
}

/**
 * R27: classify parsed worker results. Any fault is a harness error. A kill needs every named
 * assertion to disagree, so each listed witness must itself detect the mutation; survival needs
 * every one to agree. A mixture is `incomplete`, which is neither a kill nor a survival.
 */
export function classifyResults(results: readonly WorkerAssertion[]): MutationResult {
	const fault = results.find((result) => result.verdict === "fault");
	if (fault !== undefined)
		return { status: "harness_error", reason: `${fault.id}: ${fault.detail}` };
	const disagreements = results
		.filter((result) => result.verdict === "disagree")
		.map((result) => `${result.id}: ${result.detail}`);
	const agreeing = results
		.filter((result) => result.verdict === "agree")
		.map((result) => result.id);
	if (disagreements.length === 0) return { status: "survived" };
	if (agreeing.length === 0) return { status: "killed", disagreements };
	return { status: "incomplete", disagreements, agreeing };
}

/** Run one mutation (or the unmodified baseline, with no edits) against its named assertions. */
export function runMutation(
	definition: Pick<MutationDefinition, "edits" | "assertions">,
	options: HarnessOptions,
): MutationResult {
	if (definition.assertions.length === 0)
		return { status: "harness_error", reason: "no named assertions to evaluate" };
	let directory: string;
	try {
		directory = prepareIsolatedCopy(options.repoRoot);
	} catch (error) {
		return { status: "harness_error", reason: `isolated copy failed: ${errorMessage(error)}` };
	}
	try {
		const editError = applyEdits(directory, definition.edits);
		if (editError !== undefined) return { status: "harness_error", reason: editError };
		const run = spawnWorker(directory, definition.assertions, options);
		if (run.error !== undefined)
			return { status: "harness_error", reason: `worker did not complete: ${run.error.message}` };
		if (run.status !== 0)
			return {
				status: "harness_error",
				reason: `worker exited with ${run.status ?? run.signal}: ${run.stderr.slice(0, 500)}`,
			};
		const results = parseWorkerOutput(run.stdout, definition.assertions);
		if (typeof results === "string") return { status: "harness_error", reason: results };
		return classifyResults(results);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
