/**
 * bun .github/scripts/better-auth-compat-cli.ts resolve --lane <name=spec>… [--advisory <name>]… [--prerelease <name>]…
 *   Prints a JSON matrix ({ include: [...] }) with each lane's exact version and label.
 * bun .github/scripts/better-auth-compat-cli.ts run <version|dist-tag|floor|pinned> [--lane <name>] [--advisory]
 *     [--work-dir <dir>] [--keep] [--summary-file <file>] [--registry <url>]
 *   Runs the Better Auth workspaces' checks against exactly that version. Exit 0 only when every
 *   check passed, the loaded Better Auth was verified, and the workspace was restored.
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
	fetchPackument,
	matrixEntry,
	parseLanes,
	parseRunArgs,
	resolveForWorkspace,
	runCompat,
	summaryMarkdown,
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
	const packument = await fetchPackument(collect(rest, "--registry")[0]);
	const include = [];
	for (const lane of lanes)
		include.push(matrixEntry(lane, await resolveForWorkspace(root, lane.spec, { packument })));
	console.log(JSON.stringify({ include }));
} else if (command === "run") {
	const args = parseRunArgs(rest);
	let restore: (() => string[]) | undefined;
	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
	] as const) {
		process.on(signal, () => {
			const problems = restore?.() ?? [];
			for (const problem of problems) console.error(`✗ restore: ${problem}`);
			process.exit(code);
		});
	}
	const result = await runCompat({
		root,
		spec: args.spec,
		lane: args.lane,
		advisory: args.advisory,
		workDir: args.workDir,
		keep: args.keep,
		registry: args.registry,
		onSwapped: (fn) => {
			restore = fn;
		},
	});
	const summary = summaryMarkdown(result);
	console.log(`\n${summary}`);
	const summaryFile = args.summaryFile ?? process.env.GITHUB_STEP_SUMMARY;
	if (summaryFile) appendFileSync(summaryFile, summary);
	process.exit(result.ok ? 0 : 1);
} else {
	console.error(
		"Usage: better-auth-compat-cli.ts resolve --lane <name=spec>… | run <version|dist-tag|floor|pinned> [options]",
	);
	process.exit(2);
}
