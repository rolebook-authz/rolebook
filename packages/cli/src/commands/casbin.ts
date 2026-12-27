import type { Stats } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import {
	booleanFlag,
	noPositionals,
	type ParsedArgs,
	parseArgs,
	requiredFlag,
	usage,
} from "../args.js";
import { CliError, type CliIo, EXIT } from "../io.js";
import { assertFilePath, openFlags, sameFile } from "../json-file.js";
import { emit } from "../output.js";
import { type CasbinPeer, type CasbinReportShape, loadMigrateCasbin } from "../peers.js";

export const CASBIN_HELP = `Usage: rolebook migrate casbin --model <path> --policy <path> [--json]
Check whether a Casbin model and its policy CSV have the domain role shape the migration guide covers.

  --model <path>    The Casbin model file, at most 64 KiB
  --policy <path>   The policy CSV file, at most 1 MiB
  --json            Print the report as JSON

Both files are read as text and nothing in them runs. The command writes no file and plans no
import. The report names codes, lines and totals, never a subject, role, domain or object. It never
authorizes a cutover. Needs @rolebook/migrate 1.1.0 or later in your project.

Exit status: 0 recognized, 1 review_required or refused, 2 the command could not run.`;

function fileError(message: string): CliError {
	return new CliError("FILE", message);
}

function openError(error: unknown, path: string): CliError {
	const { code } = error as { code?: unknown };
	const absent = code === "ENOENT" || code === "ENOTDIR";
	return fileError(absent ? `No file at ${path}` : `Could not open ${path}`);
}

/** Reads from the handle until `buffer` is full or the file ends. */
async function fill(handle: FileHandle, buffer: Uint8Array): Promise<number> {
	let total = 0;
	while (total < buffer.length) {
		const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
		if (bytesRead === 0) break;
		total += bytesRead;
	}
	return total;
}

/**
 * Reads at most `limit + 1` bytes of one regular file and decodes them as strict UTF-8, keeping a
 * byte-order mark. As for the CLI's other data files, a symbolic link is refused and a FIFO or
 * device never blocks. The text of a file over the limit is itself over the limit.
 */
export async function readBoundedText(path: string, cwd: string, limit: number): Promise<string> {
	assertFilePath(path, "FILE");
	const absolute = resolve(cwd, path);
	let before: Stats;
	let handle: FileHandle;
	try {
		before = await lstat(absolute);
		if (before.isSymbolicLink())
			throw fileError(`${path} is a symbolic link; give the file it points to`);
		if (!before.isFile()) throw fileError(`${path} is not a file`);
		handle = await open(absolute, openFlags());
	} catch (error) {
		throw error instanceof CliError ? error : openError(error, path);
	}
	let bytes: Uint8Array;
	try {
		const info = await handle.stat();
		if (!info.isFile() || !sameFile(before, info))
			throw fileError(`${path} changed while it was opened`);
		const buffer = new Uint8Array(limit + 1);
		bytes = buffer.subarray(0, await fill(handle, buffer));
	} catch (error) {
		throw error instanceof CliError ? error : fileError(`Could not read ${path}`);
	} finally {
		await handle.close();
	}
	const oversized = bytes.length > limit;
	try {
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			bytes,
			// The read may stop inside a character, which is not invalid UTF-8.
			{ stream: oversized },
		);
		// The three bytes of U+FFFD replace a character the read cut, so the text stays over the limit.
		return oversized && Buffer.byteLength(text) <= limit ? `${text}\ufffd` : text;
	} catch {
		throw fileError(`${path} is not valid UTF-8`);
	}
}

/** A required path. A help flag is never taken as one, however it is spelled. */
function pathFlag(args: ParsedArgs, name: string): string {
	const path = requiredFlag(args, name);
	if (path === "--help" || path === "-h") throw usage(`--${name} needs a value`);
	return path;
}

function reportLines(report: CasbinReportShape, guidance: CasbinPeer["CASBIN_FINDING_GUIDANCE"]) {
	const { counts, findings } = report;
	return [
		`Status: ${report.status}`,
		`Profile: ${report.profile}`,
		`Model digest: ${report.modelDigest}`,
		`Policy digest: ${report.policyDigest}`,
		`Rows: ${counts.rows} (${counts.policyRows} policy, ${counts.roleLinks} role links)`,
		`Effects: ${counts.allowRows} allow, ${counts.denyRows} deny`,
		`Distinct: ${counts.users} users, ${counts.roles} roles, ${counts.domains} domains, ${counts.objects} objects, ${counts.actions} actions`,
		`Longest role chain: ${counts.maxRoleDepth}`,
		`Findings: ${findings.length}${report.truncated ? " (more were left out, so the input is refused)" : ""}`,
		...findings.map(({ code, severity, source, line }) => {
			const place = line === undefined ? source : `${source} line ${line}`;
			return `  ${severity} ${code} (${place}): ${guidance[code] ?? "See the migration guide."}`;
		}),
		report.note,
	];
}

export async function runCasbin(argv: readonly string[], io: CliIo): Promise<number> {
	const args = parseArgs(argv, { model: "string", policy: "string", json: "boolean" });
	noPositionals(args);
	const modelPath = pathFlag(args, "model");
	const policyPath = pathFlag(args, "policy");
	const { analyzeCasbin, CASBIN_FINDING_GUIDANCE, CASBIN_LIMITS } = await loadMigrateCasbin();
	const model = await readBoundedText(modelPath, io.cwd, CASBIN_LIMITS.modelBytes);
	const policy = await readBoundedText(policyPath, io.cwd, CASBIN_LIMITS.policyBytes);
	const report = analyzeCasbin({ model, policy });
	emit(io, booleanFlag(args, "json"), report, () => reportLines(report, CASBIN_FINDING_GUIDANCE));
	return report.status === "recognized" ? EXIT.ok : EXIT.negative;
}
