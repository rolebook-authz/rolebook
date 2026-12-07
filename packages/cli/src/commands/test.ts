import type { RolebookPolicy } from "@rolebook/core";
import { booleanFlag, parseArgs, stringFlag, usage } from "../args.js";
import { loadCore } from "../core.js";
import { CliError, type CliIo, EXIT } from "../io.js";
import {
	JsonRefusal,
	parseStrictDocument,
	readBoundedFile,
	type StrictDocument,
} from "../json-file.js";
import {
	buildMatrix,
	diffMatrices,
	type MatrixDiff,
	matrixText,
	type RolePermissionMatrix,
	type RolePermissionMatrixCell,
	validateSnapshot,
} from "../matrix.js";
import { emit } from "../output.js";
import { loadPolicy } from "../policy-file.js";
import { safeText } from "../safe.js";
import {
	type CaseResult,
	CORE_FIXTURES_FORMAT,
	checkTestSuite,
	prepareCoreFixtures,
	prepareTestSuite,
	type SuiteReport,
	TEST_SUITE_FORMAT,
	runSuite,
} from "../test-suite.js";

export const TEST_HELP = `Usage: rolebook test [--policy <file>] [--export <name>] [--json] [--] <suite-file>
       rolebook test matrix <policy-file> [--export <name>] [--snapshot <file>] [--json]

Runs a suite of authorization cases against your policy, locally, with no server.

A suite is a JSON file, whatever its name: format "rolebook-test-suite" (decision cases, list
cases, named resources and bindings) or format "rolebook-core-fixtures". It is read as data and
never run as code.

Options:
  --policy <file>    Register this policy as "default" for the suite (.json, or a module)
  --export <name>    The module export to read; needs --policy. Default: policy, then default
  --json             Print the report as JSON

rolebook test matrix prints every role against every permission: allow, conditional, deny, none
or out_of_scope, with the fields each one names.

Matrix options:
  --export <name>    The module export to read. Default: policy, then the default export
  --snapshot <file>  Compare with a matrix saved earlier with --json, instead of printing it
  --json             Print the matrix, or the comparison, as JSON

A module policy (.js, .mjs, and .ts or .mts where your Node strips types) runs in a child process
that is not given your credentials; it is not a sandbox, so test only your own files.

Exit status: 0 every case passed, or the matrix matches; 1 a case failed, or the matrix differs;
2 error, including a case Core refuses as malformed input that the case did not expect.`;

type Core = typeof import("@rolebook/core");

function readDocument(path: string, cwd: string, noun: string, code: string): StrictDocument {
	const bytes = readBoundedFile(path, cwd, { missing: code, invalid: code, noun });
	try {
		return parseStrictDocument(bytes);
	} catch (error) {
		if (!(error instanceof JsonRefusal)) throw error;
		throw new CliError(code, `${path} is not strict JSON: ${error.message}`);
	}
}

function caseLine(result: CaseResult): string {
	if (result.status === "passed") return `PASS ${result.id}`;
	return `FAIL ${result.id}: expected ${JSON.stringify(result.expected)}, got ${JSON.stringify(result.actual)}`;
}

export function reportLines(report: SuiteReport): string[] {
	return [
		...report.cases.map(caseLine),
		`${report.suiteId}: ${report.counts.passed} passed, ${report.counts.failed} failed`,
	];
}

async function runSuiteMode(
	argv: readonly string[],
	io: CliIo,
	core: () => Promise<Core>,
): Promise<number> {
	const args = parseArgs(argv, { policy: "string", export: "string", json: "boolean" });
	if (args.positionals.length !== 1) throw usage("rolebook test needs exactly one suite file");
	const policyPath = stringFlag(args, "policy");
	const exportName = stringFlag(args, "export");
	if (exportName !== undefined && policyPath === undefined) throw usage("--export needs --policy");
	const suitePath = args.positionals[0] as string;
	const { root, versionToken } = readDocument(suitePath, io.cwd, "suite file", "SUITE_INVALID");
	if (root.format === CORE_FIXTURES_FORMAT && policyPath !== undefined) {
		throw usage("A rolebook-core-fixtures suite names its own policies; drop --policy");
	}
	if (root.format !== CORE_FIXTURES_FORMAT && root.format !== TEST_SUITE_FORMAT) {
		throw new CliError(
			"SUITE_INVALID",
			`${suitePath}: format must be ${TEST_SUITE_FORMAT} or ${CORE_FIXTURES_FORMAT}`,
		);
	}
	// A developer suite's envelope and ids are checked before --policy is loaded, so a suite that
	// would be refused never runs a policy module.
	const checked =
		root.format === TEST_SUITE_FORMAT
			? checkTestSuite(root, versionToken, policyPath !== undefined)
			: undefined;
	const external: RolebookPolicy | undefined =
		policyPath === undefined ? undefined : await loadPolicy(policyPath, io.cwd, exportName);
	const rolebook = await core();
	const suite =
		checked === undefined
			? prepareCoreFixtures(rolebook, root, versionToken)
			: prepareTestSuite(rolebook, checked, external);
	const report = runSuite(rolebook, suite);
	emit(io, booleanFlag(args, "json"), report, () => reportLines(report));
	return report.status === "passed" ? EXIT.ok : EXIT.negative;
}

function cellText(cell: RolePermissionMatrixCell): string {
	const notes = [
		...(cell.allowFields.length > 0 ? [`allow fields ${cell.allowFields.join(", ")}`] : []),
		...(cell.denyFields.length > 0 ? [`deny fields ${cell.denyFields.join(", ")}`] : []),
		...(cell.hasConditions ? ["conditions"] : []),
	];
	return `${cell.effect}${notes.length === 0 ? "" : ` (${notes.join("; ")})`}`;
}

export function matrixLines(matrix: RolePermissionMatrix): string[] {
	const lines = [
		`${matrix.roles.length} roles × ${matrix.permissions.length} permissions${matrix.policyVersion === undefined ? "" : `, policy ${matrix.policyVersion}`}`,
	];
	for (const { role, scope } of matrix.roles) {
		lines.push(`${role} (scope ${scope})`);
		const row = matrix.cells[role] as Readonly<Record<string, RolePermissionMatrixCell>>;
		for (const permission of matrix.permissions) {
			const cell = row[permission] as RolePermissionMatrixCell;
			if (cell.effect !== "out_of_scope") lines.push(`  ${permission}: ${cellText(cell)}`);
		}
	}
	lines.push("Permissions outside a role's scope are not listed.");
	return lines;
}

export function matrixDiffLines(diff: MatrixDiff): string[] {
	const lines = [
		diff.identical ? "The matrix matches the snapshot." : "The matrix differs from the snapshot.",
	];
	if (diff.policyVersionChange !== undefined) {
		const { from, to } = diff.policyVersionChange;
		lines.push(`Policy version: ${from ?? "(none)"} → ${to ?? "(none)"}`);
	}
	for (const { role, scope } of diff.addedRoles) lines.push(`+ role ${role} (scope ${scope})`);
	for (const { role, scope } of diff.removedRoles) lines.push(`- role ${role} (scope ${scope})`);
	for (const name of diff.addedPermissions) lines.push(`+ permission ${name}`);
	for (const name of diff.removedPermissions) lines.push(`- permission ${name}`);
	for (const change of diff.changedCells) {
		lines.push(
			`~ ${change.role} ${change.permission}: ${cellText(change.from)} → ${cellText(change.to)}`,
		);
	}
	return lines;
}

async function runMatrixMode(argv: readonly string[], io: CliIo): Promise<number> {
	const args = parseArgs(argv, { export: "string", snapshot: "string", json: "boolean" });
	if (args.positionals.length !== 1)
		throw usage("rolebook test matrix needs exactly one policy file");
	const policyPath = args.positionals[0] as string;
	const snapshotPath = stringFlag(args, "snapshot");
	const snapshot =
		snapshotPath === undefined
			? undefined
			: (() => {
					const { root, versionToken } = readDocument(
						snapshotPath,
						io.cwd,
						"snapshot file",
						"SNAPSHOT_INVALID",
					);
					return validateSnapshot(root, versionToken, snapshotPath);
				})();
	const policy = await loadPolicy(policyPath, io.cwd, stringFlag(args, "export"));
	if (policy.version !== undefined && !policy.version.isWellFormed()) {
		throw new CliError("POLICY_INVALID", `${policyPath} has a version with an unpaired surrogate`);
	}
	const matrix = buildMatrix(policy);
	const json = booleanFlag(args, "json");
	if (snapshot === undefined) {
		if (json) io.stdout(matrixText(matrix));
		else io.stdout(`${matrixLines(matrix).map(safeText).join("\n")}\n`);
		return EXIT.ok;
	}
	const diff = diffMatrices(snapshot, matrix);
	emit(io, json, diff, () => matrixDiffLines(diff));
	return diff.identical ? EXIT.ok : EXIT.negative;
}

/**
 * `rolebook test`: matrix mode only when the first argument is `matrix`, before any `--`, so
 * `rolebook test -- matrix` runs a suite file named "matrix".
 */
export async function runTest(
	argv: readonly string[],
	io: CliIo,
	core: () => Promise<Core> = () => loadCore(),
): Promise<number> {
	if (argv[0] === "matrix") return runMatrixMode(argv.slice(1), io);
	return runSuiteMode(argv, io, core);
}
