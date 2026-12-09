/**
 * bun .github/scripts/better-auth-compat-cli.ts resolve --lane <name=spec>… [--advisory <name>]… [--prerelease <name>]… [--registry <url>]
 *   Prints a JSON matrix ({ include: [...] }) with each lane's exact version and label. A lane that
 *   cannot be resolved is its own entry with a non-empty `error`; the others are unaffected.
 * bun .github/scripts/better-auth-compat-cli.ts run <version|dist-tag|floor|pinned> [--lane <name>] [--advisory]
 *     [--work-dir <dir>] [--keep] [--summary-file <file>] [--registry <url>]
 *   Runs the Better Auth workspaces' checks against exactly that version. Exit 0 only when every
 *   check passed, the loaded Better Auth was verified, and the workspace was restored.
 *   SIGINT, SIGTERM and SIGHUP stop the running child, run the normal cleanup, and exit non-zero.
 * bun .github/scripts/better-auth-compat-cli.ts recover
 *   After a killed run: puts back the links its marker records (refused while that run is alive),
 *   or only removes a stale marker when the links already verify.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
	fetchPackument,
	failureSummary,
	parseLanes,
	parseRunArgs,
	recoverWorkspace,
	resolveLanes,
	runCompat,
	summaryMarkdown,
	workspaceContext,
} from "./better-auth-compat.ts";

const root = join(import.meta.dir, "../..");
const [command, ...rest] = process.argv.slice(2);

function collect(argv: readonly string[], flag: string): string[] {
	const values: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		if (argv[index] !== flag) continue;
		const value = argv[index + 1];
		if (value === undefined) throw new Error(`better-auth compat: ${flag} needs a value`);
		values.push(value);
	}
	return values;
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

if (command === "resolve") {
	const known = new Set(["--lane", "--advisory", "--prerelease", "--registry"]);
	for (let index = 0; index < rest.length; index += 2) {
		if (!known.has(rest[index] ?? ""))
			throw new Error(`better-auth compat: unknown resolve argument ${rest[index]}`);
	}
	const lanes = parseLanes(collect(rest, "--lane"), {
		advisory: collect(rest, "--advisory"),
		prerelease: collect(rest, "--prerelease"),
	});
	const packument = await fetchPackument(collect(rest, "--registry")[0]).catch(asError);
	let context: ReturnType<typeof workspaceContext> | Error;
	try {
		context = workspaceContext(root);
	} catch (error) {
		context = asError(error);
	}
	console.log(JSON.stringify({ include: resolveLanes(lanes, packument, context) }));
} else if (command === "run") {
	const controller = new AbortController();
	let received: { name: string; code: number } | undefined;
	for (const [name, code] of [
		["SIGHUP", 129],
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const) {
		process.on(name, () => {
			// The first signal starts the cleanup; later ones must not cut it short.
			if (received !== undefined) return;
			received = { name, code };
			console.error(`better-auth compat: ${name} received; stopping the child and restoring`);
			controller.abort(new Error(`better-auth compat: interrupted by ${name}`));
		});
	}
	let summaryFile = process.env.GITHUB_STEP_SUMMARY;
	let args: ReturnType<typeof parseRunArgs> | undefined;
	let summary: string;
	let code: number;
	try {
		args = parseRunArgs(rest);
		summaryFile = args.summaryFile ?? summaryFile;
		const result = await runCompat({
			root,
			spec: args.spec,
			lane: args.lane,
			advisory: args.advisory,
			workDir: args.workDir,
			keep: args.keep,
			registry: args.registry,
			signal: controller.signal,
		});
		summary = summaryMarkdown(result);
		code = result.ok ? 0 : 1;
	} catch (error) {
		console.error(error);
		summary = failureSummary({
			spec: args?.spec ?? rest[0] ?? "(none)",
			lane: args?.lane,
			advisory: args?.advisory,
			error,
		});
		code = 1;
	}
	if (received !== undefined) code = received.code;
	console.log(`\n${summary}`);
	if (summaryFile) appendFileSync(summaryFile, summary);
	process.exit(code);
} else if (command === "recover") {
	let problems: string[];
	try {
		problems = recoverWorkspace(root);
	} catch (error) {
		problems = [error instanceof Error ? error.message : String(error)];
	}
	for (const problem of problems) console.error(`✗ ${problem}`);
	console.log(problems.length === 0 ? "The workspace links are in their installed state." : "");
	process.exit(problems.length === 0 ? 0 : 1);
} else {
	console.error(
		"Usage: better-auth-compat-cli.ts resolve --lane <name=spec>… | run <version|dist-tag|floor|pinned> [options] | recover",
	);
	process.exit(2);
}
