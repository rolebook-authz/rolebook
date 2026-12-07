import type { PolicyDiff, PolicyRule } from "@rolebook/core";
import { booleanFlag, parseArgs, stringFlag, usage } from "../args.js";
import { loadCore } from "../core.js";
import { type CliIo, EXIT } from "../io.js";
import { emit } from "../output.js";
import { loadPolicy } from "../policy-file.js";

export const POLICY_HELP = `Usage: rolebook policy diff <from> <to> [options]

Compares two policies, for example staging and production, and lists what differs: resources,
actions, roles, scopes, inheritance and rules, direct and effective.

Each policy is a .json file, or a module (.js, .mjs, and .ts or .mts where your Node strips types)
that exports a definePolicy() result. A module runs in a child process that is not given your
credentials; it is not a sandbox, so compare only your own files.

Options:
  --export <name>   The module export to read. Default: policy, then the default export
  --json            Print the diff as JSON

Exit status: 0 identical, 1 different, 2 error.`;

function rule(rule: PolicyRule): string {
	const where = rule.where === undefined ? "" : " where …";
	const fields = rule.fields === undefined ? "" : ` fields ${rule.fields.join(",")}`;
	return `${rule.effect} ${rule.permission}${fields}${where}`;
}

export function diffLines(diff: PolicyDiff, from: string, to: string): string[] {
	if (diff.identical && diff.version === undefined) return [`${from} and ${to} are identical.`];
	const lines = [
		diff.identical
			? `${from} and ${to} define the same access; only the version label differs.`
			: `${from} → ${to}`,
	];
	if (diff.version !== undefined) {
		lines.push(`Version: ${diff.version.from ?? "(none)"} → ${diff.version.to ?? "(none)"}`);
	}
	for (const name of diff.resources.added) lines.push(`+ resource ${name}`);
	for (const name of diff.resources.removed) lines.push(`- resource ${name}`);
	for (const change of diff.resources.changed) {
		lines.push(`~ resource ${change.resourceType}`);
		for (const action of change.actionsAdded) lines.push(`    + action ${action}`);
		for (const action of change.actionsRemoved) lines.push(`    - action ${action}`);
		if (change.parent !== undefined) {
			lines.push(`    parent: ${change.parent.from ?? "(none)"} → ${change.parent.to ?? "(none)"}`);
		}
		if (change.recursive !== undefined) {
			lines.push(
				`    recursive: ${change.recursive.from === true} → ${change.recursive.to === true}`,
			);
		}
	}
	for (const name of diff.roles.added) lines.push(`+ role ${name}`);
	for (const name of diff.roles.removed) lines.push(`- role ${name}`);
	for (const change of diff.roles.changed) {
		lines.push(`~ role ${change.role}`);
		if (change.scope !== undefined)
			lines.push(`    scope: ${change.scope.from} → ${change.scope.to}`);
		for (const name of change.inheritsAdded) lines.push(`    + inherits ${name}`);
		for (const name of change.inheritsRemoved) lines.push(`    - inherits ${name}`);
		for (const entry of change.rulesAdded) lines.push(`    + ${rule(entry)}`);
		for (const entry of change.rulesRemoved) lines.push(`    - ${rule(entry)}`);
		if (change.rulesReordered) lines.push("    rules reordered");
		for (const entry of change.effectiveRulesAdded) lines.push(`    + effective ${rule(entry)}`);
		for (const entry of change.effectiveRulesRemoved) lines.push(`    - effective ${rule(entry)}`);
	}
	return lines;
}

export async function runPolicy(argv: readonly string[], io: CliIo): Promise<number> {
	const [command, ...rest] = argv;
	if (command !== "diff") {
		if (command === undefined) throw usage("rolebook policy needs a command: diff");
		throw usage(`Unknown policy command ${command}`);
	}
	const args = parseArgs(rest, { export: "string", json: "boolean" });
	if (args.positionals.length !== 2) throw usage("rolebook policy diff needs two policy files");
	const [fromPath, toPath] = args.positionals as [string, string];
	const exportName = stringFlag(args, "export");
	const from = await loadPolicy(fromPath, io.cwd, exportName);
	const to = await loadPolicy(toPath, io.cwd, exportName);
	const { diffPolicies } = await loadCore();
	const diff = diffPolicies(from, to);
	emit(io, booleanFlag(args, "json"), diff, () => diffLines(diff, fromPath, toPath));
	return diff.identical && diff.version === undefined ? EXIT.ok : EXIT.negative;
}
