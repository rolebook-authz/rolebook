import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { type FileHandle, link, lstat, open, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	booleanFlag,
	noPositionals,
	type ParsedArgs,
	parseArgs,
	requiredFlag,
	stringFlag,
	usage,
} from "../args.js";
import { CliError, type CliIo, EXIT } from "../io.js";
import { assertFilePath, openFlags, sameFile } from "../json-file.js";
import { emit } from "../output.js";
import {
	type CasbinPeer,
	type CasbinReportShape,
	casbinPlanner,
	loadMigrateCasbin,
} from "../peers.js";
import { safeJson } from "../safe.js";

export const CASBIN_HELP = `Usage: rolebook migrate casbin --model <path> --policy <path> [--json]
       rolebook migrate casbin --model <path> --policy <path> --emit-plan --json
         --import-id <id> --resource-type <type> [--domain-type <type>] [--out <path>]
Check whether a Casbin model and its policy CSV have the domain role shape the migration guide covers.

  --model <path>    The Casbin model file, at most 64 KiB
  --policy <path>   The policy CSV file, at most 1 MiB
  --json            Print the report as JSON

Both files are read as text and nothing in them runs. Without --emit-plan the command writes no file
and plans no import. The report names codes, lines and totals, never a subject, role, domain or
object. It never authorizes a cutover. Needs @rolebook/migrate 1.1.0 or later in your project.

  --emit-plan             Plan a Rolebook policy and each domain's assignments. Needs --json
  --import-id <id>        Names the import: 1 to 128 of [A-Za-z0-9._-]
  --resource-type <type>  The Rolebook resource type for the Casbin objects
  --domain-type <type>    The parent resource type for the Casbin domains (default: tenant)
  --out <path>            Write the plan to this new file and print only totals

A plan holds the users, domains and objects of your files. A refused plan holds none of them, and
no file is written. An existing file or symbolic link at --out is never replaced or followed.

Give --out a path in a local directory you trust. Symbolic links in its parent directories are
followed. The file system must have hard links, and a network file system may not enforce that the
file is new. The file has mode 0600, so only you can read it on POSIX systems. On Windows, the
directory's access control list decides who can.

An interrupted run or a failed cleanup can leave a file named .rolebook-casbin-<random>.tmp in that
directory. It can hold plan data, so delete it when no command is running.

Exit status: 0 recognized or planned, 1 review_required or refused, 2 the command could not run.`;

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

/** A flag's value. A help flag is never taken as one, however it is spelled. */
function valueFlag(args: ParsedArgs, name: string): string | undefined {
	const value = stringFlag(args, name);
	if (value === "--help" || value === "-h") throw usage(`--${name} needs a value`);
	return value;
}

function requiredValue(args: ParsedArgs, name: string): string {
	return valueFlag(args, name) ?? requiredFlag(args, name);
}

interface PlanOptions {
	readonly importId: string;
	readonly resourceType: string;
	readonly domainType: string;
	readonly out: string | undefined;
}

const PLAN_FLAGS = ["import-id", "resource-type", "domain-type", "out"] as const;
/** The grammars `planCasbinImport` has, checked here so that a wrong flag is a usage error. */
const IMPORT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const TYPE_NAME = /^(?!(?:prototype|constructor)$)[A-Za-z][A-Za-z0-9._-]{0,127}$/;

/** The options of `--emit-plan`, or undefined without it. Its other flags mean nothing alone. */
function planOptions(args: ParsedArgs): PlanOptions | undefined {
	if (!booleanFlag(args, "emit-plan")) {
		const stray = PLAN_FLAGS.find((name) => stringFlag(args, name) !== undefined);
		if (stray !== undefined) throw usage(`--${stray} needs --emit-plan`);
		return undefined;
	}
	if (!booleanFlag(args, "json")) throw usage("--emit-plan needs --json");
	const importId = requiredValue(args, "import-id");
	const resourceType = requiredValue(args, "resource-type");
	const domainType = valueFlag(args, "domain-type") ?? "tenant";
	const out = valueFlag(args, "out");
	if (!IMPORT_ID.test(importId))
		throw usage("--import-id must be 1 to 128 characters of [A-Za-z0-9._-]");
	for (const [name, value] of [
		["resource-type", resourceType],
		["domain-type", domainType],
	] as const)
		if (!TYPE_NAME.test(value))
			throw usage(`--${name} must be a letter, then at most 127 characters of [A-Za-z0-9._-]`);
	if (resourceType === domainType)
		throw usage("--resource-type and --domain-type must be different");
	if (out !== undefined) assertFilePath(out, "FILE");
	return { importId, resourceType, domainType, out };
}

/**
 * The flags a plan is staged with. `O_EXCL` refuses anything already at the path, a symbolic link
 * included, in the same step that creates the file. Windows has no `O_NOFOLLOW`.
 */
export function createFlags(platform: { readonly O_NOFOLLOW?: number } = constants): number {
	return constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (platform.O_NOFOLLOW ?? 0);
}

function createError(error: unknown, path: string): CliError {
	const { code } = error as { code?: unknown };
	const messages: Readonly<Record<string, string>> = {
		EEXIST: `${path} already exists; choose a new file`,
		ELOOP: `${path} cannot be opened because of a symbolic link loop`,
	};
	return new CliError("WRITE_FAILED", messages[String(code)] ?? `Could not create ${path}`);
}

/**
 * Writes a new file that only its owner can read. The text goes to a private file with a random
 * name in the same directory, and that file is hard-linked to `path` once it is complete. The link
 * fails when anything is at `path`, a symbolic link included, so nothing is replaced or followed
 * and `path` never holds part of a plan. Only the private file is ever removed.
 */
export async function writeNewFile(path: string, cwd: string, text: string): Promise<void> {
	const absolute = resolve(cwd, path);
	const name = `.rolebook-casbin-${randomBytes(12).toString("hex")}.tmp`;
	const staging = join(dirname(absolute), name);
	let handle: FileHandle;
	try {
		handle = await open(staging, createFlags(), 0o600);
	} catch (error) {
		throw createError(error, path);
	}
	try {
		try {
			await handle.writeFile(text);
			await handle.close();
		} catch {
			await Promise.allSettled([handle.close()]);
			throw new CliError("WRITE_FAILED", `Could not write ${path}`);
		}
		try {
			await link(staging, absolute);
		} catch (error) {
			throw createError(error, path);
		}
	} finally {
		// Clean-up is best effort: a failure here must not hide the outcome.
		await Promise.allSettled([unlink(staging)]);
	}
}

/** Prints or writes the planner's own result. A refusal is only ever printed. */
async function emitPlan(
	peer: CasbinPeer,
	files: { readonly model: string; readonly policy: string },
	{ out, ...names }: PlanOptions,
	io: CliIo,
): Promise<number> {
	const result = casbinPlanner(peer)({ ...files, ...names });
	const text = `${safeJson(result, 2)}\n`;
	if (!result.ok || out === undefined) {
		io.stdout(text);
		return result.ok ? EXIT.ok : EXIT.negative;
	}
	await writeNewFile(out, io.cwd, text);
	const { tenants } = result.plan;
	const assignments = tenants.reduce((total, { plan }) => total + plan.assignments.length, 0);
	io.stdout(`${safeJson({ ok: true, out, tenants: tenants.length, assignments }, 2)}\n`);
	return EXIT.ok;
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
	const args = parseArgs(argv, {
		model: "string",
		policy: "string",
		json: "boolean",
		"emit-plan": "boolean",
		"import-id": "string",
		"resource-type": "string",
		"domain-type": "string",
		out: "string",
	});
	noPositionals(args);
	const modelPath = requiredValue(args, "model");
	const policyPath = requiredValue(args, "policy");
	const options = planOptions(args);
	const peer = await loadMigrateCasbin();
	const { analyzeCasbin, CASBIN_FINDING_GUIDANCE, CASBIN_LIMITS } = peer;
	// A peer without the planner is reported before a file is read.
	if (options !== undefined) casbinPlanner(peer);
	const model = await readBoundedText(modelPath, io.cwd, CASBIN_LIMITS.modelBytes);
	const policy = await readBoundedText(policyPath, io.cwd, CASBIN_LIMITS.policyBytes);
	if (options !== undefined) return emitPlan(peer, { model, policy }, options, io);
	const report = analyzeCasbin({ model, policy });
	emit(io, booleanFlag(args, "json"), report, () => reportLines(report, CASBIN_FINDING_GUIDANCE));
	return report.status === "recognized" ? EXIT.ok : EXIT.negative;
}
