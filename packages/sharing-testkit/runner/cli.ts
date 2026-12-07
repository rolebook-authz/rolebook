import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CORE_FIXTURE_ERROR_CODES,
	CORE_FIXTURE_REPORT_SCHEMA,
	CORE_FIXTURE_REPORT_VERSION,
	type CoreFixtureErrorCode,
	type CoreFixtureReport,
	type CoreFixtureSourceMetadata,
	createErrorReport,
	formatReportText,
	isPlainJsonObject,
	isSafeFixtureId,
	MAX_FIXTURE_CASES,
	serializeReportJson,
	verifyNormalReportAccounting,
} from "../src/core-decision-report.js";
import {
	MAX_IPC_PAYLOAD_BYTES,
	WORKER_JOB_TYPE,
	WORKER_PROTOCOL_VERSION,
	WORKER_RESULT_TYPE,
	type WorkerJobPayload,
} from "./protocol.js";

export type CliOutputFormat = "text" | "json";

export type ParsedCliCommand =
	| { readonly kind: "help" }
	| {
			readonly kind: "test";
			readonly file: string;
			readonly format: CliOutputFormat;
			readonly timeoutMs: number;
	  }
	| { readonly kind: "error"; readonly code: "CLI_INVALID" };

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 60_000;
export const MAX_WORKER_STDIO_BYTES = 65_536;
export const MAX_METADATA_STDIO_BYTES = 1_048_576;
export const MAX_METADATA_TIME_MS = 1000;
export const KILL_GRACE_MS = 100;
export const REAP_WAIT_MS = 900;
export const STDOUT_FLUSH_TIMEOUT_MS = 1000;

export const CLI_USAGE_TEXT = [
	"Usage:",
	"  bun .github/scripts/rolebook-cli.ts --help",
	"  bun .github/scripts/rolebook-cli.ts test --help",
	"  bun .github/scripts/rolebook-cli.ts test <suite.json> [--format text|json] [--timeout-ms N]",
	"",
	"Options:",
	"  --format text|json   Report output format (default: text)",
	"  --timeout-ms N       Wall timeout in milliseconds, 1..60000 (default: 30000)",
	"  --help               Print this usage text and exit 0",
	"",
].join("\n");

export function parseRolebookCliArgs(argv: readonly string[]): ParsedCliCommand {
	if (argv.length === 1 && argv[0] === "--help") {
		return { kind: "help" };
	}
	if (argv.length === 2 && argv[0] === "test" && argv[1] === "--help") {
		return { kind: "help" };
	}
	if (argv.length === 0 || argv[0] !== "test") {
		return { kind: "error", code: "CLI_INVALID" };
	}

	let format: CliOutputFormat = "text";
	let seenFormat = false;
	let timeoutMs = DEFAULT_TIMEOUT_MS;
	let seenTimeout = false;
	let file: string | undefined;

	let i = 1;
	while (i < argv.length) {
		const token = argv[i] as string;
		if (token === "--") {
			if (file !== undefined || i + 2 !== argv.length) {
				return { kind: "error", code: "CLI_INVALID" };
			}
			const remainingFile = argv[i + 1] as string;
			if (remainingFile.length === 0 || remainingFile.includes("\0")) {
				return { kind: "error", code: "CLI_INVALID" };
			}
			file = remainingFile;
			break;
		}

		if (token === "--format") {
			if (seenFormat || i + 1 >= argv.length) {
				return { kind: "error", code: "CLI_INVALID" };
			}
			const val = argv[i + 1] as string;
			if (val !== "text" && val !== "json") {
				return { kind: "error", code: "CLI_INVALID" };
			}
			seenFormat = true;
			format = val;
			i += 2;
			continue;
		}

		if (token === "--timeout-ms") {
			if (seenTimeout || i + 1 >= argv.length) {
				return { kind: "error", code: "CLI_INVALID" };
			}
			const val = argv[i + 1] as string;
			if (!/^[1-9][0-9]{0,4}$/.test(val)) {
				return { kind: "error", code: "CLI_INVALID" };
			}
			const parsedTimeout = Number(val);
			if (parsedTimeout < 1 || parsedTimeout > MAX_TIMEOUT_MS) {
				return { kind: "error", code: "CLI_INVALID" };
			}
			seenTimeout = true;
			timeoutMs = parsedTimeout;
			i += 2;
			continue;
		}

		if (token.startsWith("-")) {
			return { kind: "error", code: "CLI_INVALID" };
		}

		if (file !== undefined || token.length === 0 || token.includes("\0")) {
			return { kind: "error", code: "CLI_INVALID" };
		}
		file = token;
		i += 1;
	}

	if (file === undefined) {
		return { kind: "error", code: "CLI_INVALID" };
	}

	return {
		kind: "test",
		file,
		format,
		timeoutMs,
	};
}

export function buildSanitizedChildEnv(
	sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const env: Record<string, string> = {
		TZ: "UTC",
		LANG: "C",
		NO_COLOR: "1",
		BUN_ENV_FILES: "0",
	};
	if (typeof sourceEnv.PATH === "string") {
		env.PATH = sourceEnv.PATH;
	}
	if (platform === "win32") {
		if (typeof sourceEnv.SYSTEMROOT === "string") {
			env.SYSTEMROOT = sourceEnv.SYSTEMROOT;
		}
		if (typeof sourceEnv.WINDIR === "string") {
			env.WINDIR = sourceEnv.WINDIR;
		}
	}
	for (const tmpKey of ["TMPDIR", "TEMP", "TMP"] as const) {
		const val = sourceEnv[tmpKey];
		if (typeof val === "string") {
			env[tmpKey] = val;
		}
	}
	return env;
}

export function deriveScriptPaths(scriptUrl: string = import.meta.url): {
	readonly repoRoot: string;
	readonly workerScriptPath: string;
} {
	const scriptRealPath = realpathSync(fileURLToPath(scriptUrl));
	const parentDir = dirname(scriptRealPath);
	const grandParentDir = dirname(parentDir);
	// Works whether called from .github/scripts/<script>.ts or packages/sharing-testkit/src/<file>.ts
	const repoRoot =
		parentDir.endsWith("/.github/scripts") || parentDir.endsWith("\\.github\\scripts")
			? dirname(grandParentDir)
			: dirname(dirname(grandParentDir));
	const workerScriptPath = join(repoRoot, ".github", "scripts", "rolebook-test-worker.ts");
	return { repoRoot, workerScriptPath };
}

function getRunningBunVersion(): string {
	return (globalThis as { Bun?: { version?: string } }).Bun?.version ?? process.versions.bun ?? "";
}

export class UnsupportedBunRuntimeError extends Error {
	readonly pinnedBunVersion: string;

	constructor(pinnedBunVersion: string, runningBunVersion: string) {
		super(
			`Unsupported Bun runtime ${runningBunVersion}; this repository pins bun@${pinnedBunVersion}`,
		);
		this.name = "UnsupportedBunRuntimeError";
		this.pinnedBunVersion = pinnedBunVersion;
	}
}

export function readAndVerifyRootManifest(
	repoRoot: string,
	runningBunVersion: string = getRunningBunVersion(),
): { readonly coreVersion: string; readonly pinnedBunVersion: string } {
	const raw = readFileSync(join(repoRoot, "package.json"), "utf8");
	const parsed: unknown = JSON.parse(raw);
	if (!isPlainJsonObject(parsed)) {
		throw new Error("Root package.json is not an object");
	}
	if (
		parsed.name !== "@rolebook/core" ||
		typeof parsed.version !== "string" ||
		parsed.version.trim().length === 0 ||
		parsed.version !== parsed.version.trim()
	) {
		throw new Error("Invalid name or version in root package.json");
	}
	const pinnedBun =
		typeof parsed.packageManager === "string"
			? /^bun@(\d+\.\d+\.\d+)$/.exec(parsed.packageManager)?.[1]
			: undefined;
	if (pinnedBun === undefined) {
		throw new Error("Root package.json does not pin a Bun version");
	}
	if (runningBunVersion !== pinnedBun) {
		throw new UnsupportedBunRuntimeError(pinnedBun, runningBunVersion);
	}
	return { coreVersion: parsed.version, pinnedBunVersion: pinnedBun };
}

export interface TerminateReapController {
	accelerateKill: () => void;
	readonly promise: Promise<boolean>;
}

export function terminateAndReapChild(
	child: ChildProcess,
	options: { readonly killGraceMs?: number; readonly reapWaitMs?: number } = {},
): TerminateReapController {
	const graceMs = options.killGraceMs ?? KILL_GRACE_MS;
	const reapMs = options.reapWaitMs ?? REAP_WAIT_MS;

	let settled = child.exitCode !== null || child.signalCode !== null;
	let graceTimer: ReturnType<typeof setTimeout> | undefined;
	let reapTimer: ReturnType<typeof setTimeout> | undefined;
	let resolvePromise: ((reaped: boolean) => void) | undefined;

	const sendForceKill = (): void => {
		if (graceTimer !== undefined) {
			clearTimeout(graceTimer);
			graceTimer = undefined;
		}
		if (!settled) {
			try {
				child.kill("SIGKILL");
			} catch {
				// Ignore if already dead.
			}
		}
		if (reapTimer === undefined && !settled) {
			reapTimer = setTimeout(() => {
				if (!settled) {
					settled = true;
					resolvePromise?.(false);
				}
			}, reapMs);
		}
	};

	const promise = new Promise<boolean>((resolve) => {
		if (settled) {
			resolve(true);
			return;
		}
		resolvePromise = resolve;

		const onExit = (): void => {
			if (settled) return;
			settled = true;
			if (graceTimer !== undefined) clearTimeout(graceTimer);
			if (reapTimer !== undefined) clearTimeout(reapTimer);
			resolve(true);
		};

		child.once("exit", onExit);
		child.once("error", onExit);

		try {
			child.kill("SIGTERM");
		} catch {
			// Ignore if already dead.
		}

		graceTimer = setTimeout(() => {
			graceTimer = undefined;
			sendForceKill();
		}, graceMs);
	});

	return {
		accelerateKill: sendForceKill,
		promise,
	};
}

function releaseChildStdio(child: ChildProcess): void {
	child.stdout?.destroy();
	child.stderr?.destroy();
}

export interface FixedSubprocessResult {
	readonly status: "ok" | "failed" | "timeout" | "cancelled" | "unreaped";
	readonly stdout: string;
}

export async function runBoundedFixedSubprocess(options: {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: Record<string, string>;
	readonly timeoutMs: number;
	readonly maxBytes: number;
	/**
	 * Receives the running child and the function that terminates and reaps it. A caller that needs
	 * to stop the child early must use `terminate`, so this function also stops waiting for it.
	 */
	readonly registerActiveChild?: (
		child: ChildProcess | undefined,
		terminate?: () => TerminateReapController,
	) => void;
	readonly isCancelled?: () => boolean;
	readonly spawnImpl?: typeof spawn;
}): Promise<FixedSubprocessResult> {
	if (options.isCancelled?.()) {
		return { status: "cancelled", stdout: "" };
	}
	if (options.timeoutMs <= 0) {
		return { status: "timeout", stdout: "" };
	}

	const spawnFn = options.spawnImpl ?? spawn;
	let child: ChildProcess;
	try {
		child = spawnFn(options.command, [...options.args], {
			cwd: options.cwd,
			env: options.env,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch {
		return { status: "failed", stdout: "" };
	}

	let combinedBytes = 0;
	let overflowed = false;
	let timedOut = false;
	const stdoutChunks: Buffer[] = [];
	let reaper: TerminateReapController | undefined;
	let finishExit: ((code?: unknown, signal?: unknown) => void) | undefined;

	// Once cleanup settles, stop waiting for `close`: a descendant that inherited the stdio pipes
	// can hold them open after the child itself has exited or could not be reaped.
	const startCleanup = (): TerminateReapController => {
		if (!reaper) {
			reaper = terminateAndReapChild(child);
			void reaper.promise.then(() => {
				releaseChildStdio(child);
				finishExit?.();
			});
		}
		return reaper;
	};

	options.registerActiveChild?.(child, startCleanup);

	const timer = setTimeout(() => {
		timedOut = true;
		startCleanup();
	}, options.timeoutMs);

	child.stdout?.on("data", (chunk: Buffer) => {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		combinedBytes += buf.byteLength;
		if (combinedBytes > options.maxBytes) {
			overflowed = true;
			startCleanup();
			return;
		}
		stdoutChunks.push(buf);
	});

	child.stderr?.on("data", (chunk: Buffer) => {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		combinedBytes += buf.byteLength;
		if (combinedBytes > options.maxBytes) {
			overflowed = true;
			startCleanup();
		}
	});

	const exitOutcome = await new Promise<{
		readonly code: number | null;
		readonly signal: NodeJS.Signals | null;
	}>((resolve) => {
		let done = false;
		const finish = (code?: unknown, signal?: unknown): void => {
			if (done) return;
			done = true;
			resolve({
				code: typeof code === "number" ? code : null,
				signal: typeof signal === "string" ? (signal as NodeJS.Signals) : null,
			});
		};
		finishExit = finish;
		child.once("error", finish);
		child.once("close", finish);
	});

	clearTimeout(timer);
	options.registerActiveChild?.(undefined);

	if (reaper) {
		const reaped = await reaper.promise;
		if (!reaped) {
			return { status: "unreaped", stdout: "" };
		}
	}

	if (options.isCancelled?.()) {
		return { status: "cancelled", stdout: "" };
	}
	if (timedOut) {
		return { status: "timeout", stdout: "" };
	}
	if (overflowed || exitOutcome.code !== 0 || exitOutcome.signal !== null) {
		return { status: "failed", stdout: "" };
	}

	return {
		status: "ok",
		stdout: Buffer.concat(stdoutChunks).toString("utf8"),
	};
}

export async function collectGitSourceMetadata(options: {
	readonly repoRoot: string;
	readonly env: Record<string, string>;
	readonly remainingDeadlineMs: () => number;
	readonly registerActiveChild?: (
		child: ChildProcess | undefined,
		terminate?: () => TerminateReapController,
	) => void;
	readonly isCancelled?: () => boolean;
	readonly gitExecutable?: string;
	readonly spawnImpl?: typeof spawn;
}): Promise<
	| {
			readonly status: "ok";
			readonly sourceRevision: string | null;
			readonly sourceDirty: boolean | null;
	  }
	| { readonly status: "timeout" | "cancelled" | "unreaped" }
> {
	const gitBin = options.gitExecutable ?? "git";
	const startMs = performance.now();
	const metadataBudget = (): number => {
		const elapsed = performance.now() - startMs;
		const remainingMeta = Math.max(0, MAX_METADATA_TIME_MS - elapsed);
		return Math.min(remainingMeta, options.remainingDeadlineMs());
	};

	const runStep = async (args: readonly string[]): Promise<FixedSubprocessResult> => {
		const remDeadline = options.remainingDeadlineMs();
		if (remDeadline <= 0) {
			return { status: "timeout", stdout: "" };
		}
		const stepTimeout = metadataBudget();
		if (stepTimeout <= 0) {
			return { status: "failed", stdout: "" };
		}
		const res = await runBoundedFixedSubprocess({
			command: gitBin,
			args,
			cwd: options.repoRoot,
			env: options.env,
			timeoutMs: stepTimeout,
			maxBytes: MAX_METADATA_STDIO_BYTES,
			...(options.registerActiveChild ? { registerActiveChild: options.registerActiveChild } : {}),
			...(options.isCancelled ? { isCancelled: options.isCancelled } : {}),
			...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
		});
		if (res.status === "timeout" && options.remainingDeadlineMs() > 0) {
			return { status: "failed", stdout: "" };
		}
		return res;
	};

	const topRes = await runStep(["rev-parse", "--show-toplevel"]);
	if (
		topRes.status === "unreaped" ||
		topRes.status === "cancelled" ||
		topRes.status === "timeout"
	) {
		return { status: topRes.status };
	}
	if (topRes.status !== "ok") {
		return { status: "ok", sourceRevision: null, sourceDirty: null };
	}

	let topReal: string;
	try {
		topReal = realpathSync(topRes.stdout.trim());
	} catch {
		return { status: "ok", sourceRevision: null, sourceDirty: null };
	}
	if (topReal !== options.repoRoot) {
		return { status: "ok", sourceRevision: null, sourceDirty: null };
	}

	const headRes = await runStep(["rev-parse", "--verify", "HEAD"]);
	if (
		headRes.status === "unreaped" ||
		headRes.status === "cancelled" ||
		headRes.status === "timeout"
	) {
		return { status: headRes.status };
	}
	if (headRes.status !== "ok") {
		return { status: "ok", sourceRevision: null, sourceDirty: null };
	}
	const rev = headRes.stdout.trim();
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(rev)) {
		return { status: "ok", sourceRevision: null, sourceDirty: null };
	}

	const statusRes = await runStep([
		"status",
		"--porcelain=v1",
		"--untracked-files=normal",
		"--ignore-submodules=none",
	]);
	if (
		statusRes.status === "unreaped" ||
		statusRes.status === "cancelled" ||
		statusRes.status === "timeout"
	) {
		return { status: statusRes.status };
	}
	if (statusRes.status !== "ok") {
		return { status: "ok", sourceRevision: null, sourceDirty: null };
	}

	return {
		status: "ok",
		sourceRevision: rev,
		sourceDirty: statusRes.stdout.length > 0,
	};
}

const ALLOWED_WORKER_ERROR_CODES: ReadonlySet<CoreFixtureErrorCode> = new Set([
	"INPUT_IO",
	"INPUT_INVALID",
	"VERSION_UNSUPPORTED",
	"CORE_INTERNAL",
	"RUNTIME_ERROR",
]);

export function validateWorkerResultMessage(rawMessage: unknown): CoreFixtureReport | null {
	let serialized: string;
	let parsed: unknown;
	try {
		if (typeof rawMessage === "string") {
			if (Buffer.byteLength(rawMessage, "utf8") > MAX_IPC_PAYLOAD_BYTES) {
				return null;
			}
			serialized = rawMessage;
			parsed = JSON.parse(rawMessage);
		} else {
			serialized = JSON.stringify(rawMessage);
			if (
				typeof serialized !== "string" ||
				Buffer.byteLength(serialized, "utf8") > MAX_IPC_PAYLOAD_BYTES
			) {
				return null;
			}
			parsed = rawMessage;
		}
	} catch {
		return null;
	}

	if (!isPlainJsonObject(parsed)) {
		return null;
	}
	if (parsed.type !== WORKER_RESULT_TYPE || parsed.version !== WORKER_PROTOCOL_VERSION) {
		return null;
	}
	const report = parsed.report;
	if (!isPlainJsonObject(report)) {
		return null;
	}

	if (report.status === "error") {
		const keys = Object.keys(parsed);
		if (keys.some((k) => k !== "type" && k !== "version" && k !== "report")) {
			return null;
		}
		const rKeys = Object.keys(report);
		if (
			rKeys.length !== 4 ||
			rKeys[0] !== "schema" ||
			rKeys[1] !== "version" ||
			rKeys[2] !== "status" ||
			rKeys[3] !== "error" ||
			report.schema !== CORE_FIXTURE_REPORT_SCHEMA ||
			report.version !== CORE_FIXTURE_REPORT_VERSION ||
			!isPlainJsonObject(report.error)
		) {
			return null;
		}
		const errObj = report.error;
		const eKeys = Object.keys(errObj);
		if (
			(eKeys.length !== 1 && eKeys.length !== 2) ||
			eKeys[0] !== "code" ||
			typeof errObj.code !== "string" ||
			!CORE_FIXTURE_ERROR_CODES.has(errObj.code as CoreFixtureErrorCode) ||
			!ALLOWED_WORKER_ERROR_CODES.has(errObj.code as CoreFixtureErrorCode)
		) {
			return null;
		}
		if (eKeys.length === 2) {
			if (eKeys[1] !== "caseId" || !isSafeFixtureId(errObj.caseId)) {
				return null;
			}
			return createErrorReport(errObj.code as CoreFixtureErrorCode, errObj.caseId);
		}
		return createErrorReport(errObj.code as CoreFixtureErrorCode);
	}

	const pKeys = Object.keys(parsed);
	if (
		pKeys.length !== 4 ||
		!pKeys.includes("type") ||
		!pKeys.includes("version") ||
		!pKeys.includes("declaredCaseIds") ||
		!pKeys.includes("report") ||
		!Array.isArray(parsed.declaredCaseIds) ||
		parsed.declaredCaseIds.length < 1 ||
		parsed.declaredCaseIds.length > MAX_FIXTURE_CASES
	) {
		return null;
	}
	const declaredIds: string[] = [];
	const seenDeclared = new Set<string>();
	for (const item of parsed.declaredCaseIds) {
		if (!isSafeFixtureId(item) || seenDeclared.has(item)) {
			return null;
		}
		seenDeclared.add(item);
		declaredIds.push(item);
	}

	if (!verifyNormalReportAccounting(report, declaredIds)) {
		return null;
	}

	return report;
}

export interface WritableOutputStream {
	write(chunk: string, callback?: (error?: Error | null) => void): boolean;
	/** Real streams report a failed write through an `error` event as well as the write callback. */
	on?(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * Writes `content` and resolves `true` once the stream accepts it, or `false` when the write fails
 * or does not finish within `timeoutMs`. It never rejects and never lets a stream failure escape.
 *
 * A Node.js stream that fails a write (a closed pipe, for example) invokes the write callback and
 * then emits `error`. With no listener that event is an uncaught exception, which would end the
 * process with exit code 1 where the contract promises a diagnostic and exit code 2. The listener
 * is attached before writing and is left in place, because the event arrives after the callback.
 */
export async function writeBoundedStream(
	stream: WritableOutputStream,
	content: string,
	timeoutMs: number = STDOUT_FLUSH_TIMEOUT_MS,
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (ok: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		try {
			stream.on?.("error", () => finish(false));
			stream.write(content, (err) => {
				finish(!err);
			});
		} catch {
			finish(false);
		}
	});
}

export interface RunRolebookCliOptions {
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly bunVersion?: string;
	readonly repoRoot?: string;
	readonly workerScriptPath?: string;
	readonly workerExecPath?: string;
	readonly workerExecArgv?: readonly string[];
	readonly gitExecutable?: string;
	readonly stdout?: WritableOutputStream;
	readonly stderr?: WritableOutputStream;
	readonly flushTimeoutMs?: number;
	readonly signalSource?: {
		on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
		removeListener(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
	};
	readonly spawnImpl?: typeof spawn;
}

export interface RunRolebookCliResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

function diagnosticStderrForError(code: CoreFixtureErrorCode): string {
	return `rolebook test error: ${code}\n`;
}

export async function runRolebookCli(
	argv: readonly string[],
	options: RunRolebookCliOptions = {},
): Promise<RunRolebookCliResult> {
	let capturedStdout = "";
	let capturedStderr = "";

	const defaultStdout: WritableOutputStream = {
		write(chunk: string, cb?: (error?: Error | null) => void): boolean {
			capturedStdout += chunk;
			cb?.(null);
			return true;
		},
	};
	const defaultStderr: WritableOutputStream = {
		write(chunk: string, cb?: (error?: Error | null) => void): boolean {
			capturedStderr += chunk;
			cb?.(null);
			return true;
		},
	};

	const outStream = options.stdout ?? defaultStdout;
	const errStream = options.stderr ?? defaultStderr;
	const flushTimeoutMs = options.flushTimeoutMs ?? STDOUT_FLUSH_TIMEOUT_MS;

	const emitFinal = async (
		format: CliOutputFormat,
		report: CoreFixtureReport,
		intendedExitCode: number,
		stderrDiagnostic?: string,
	): Promise<RunRolebookCliResult> => {
		const rendered = format === "json" ? serializeReportJson(report) : formatReportText(report);
		const stdoutOk = await writeBoundedStream(outStream, rendered, flushTimeoutMs);
		if (!stdoutOk) {
			await writeBoundedStream(
				errStream,
				diagnosticStderrForError("RUNTIME_ERROR"),
				flushTimeoutMs,
			);
			return { exitCode: 2, stdout: capturedStdout, stderr: capturedStderr };
		}
		if (stderrDiagnostic !== undefined && stderrDiagnostic.length > 0) {
			await writeBoundedStream(errStream, stderrDiagnostic, flushTimeoutMs);
		}
		return { exitCode: intendedExitCode, stdout: capturedStdout, stderr: capturedStderr };
	};

	const parsedCli = parseRolebookCliArgs(argv);
	if (parsedCli.kind === "help") {
		const stdoutOk = await writeBoundedStream(outStream, CLI_USAGE_TEXT, flushTimeoutMs);
		if (!stdoutOk) {
			await writeBoundedStream(
				errStream,
				diagnosticStderrForError("RUNTIME_ERROR"),
				flushTimeoutMs,
			);
			return { exitCode: 2, stdout: capturedStdout, stderr: capturedStderr };
		}
		return { exitCode: 0, stdout: capturedStdout, stderr: capturedStderr };
	}

	if (parsedCli.kind === "error") {
		return emitFinal(
			"text",
			createErrorReport("CLI_INVALID"),
			2,
			diagnosticStderrForError("CLI_INVALID"),
		);
	}

	const deadlineAt = performance.now() + parsedCli.timeoutMs;
	const remainingDeadlineMs = (): number => Math.max(0, deadlineAt - performance.now());

	type TerminalReason =
		| {
				readonly kind: "signal";
				readonly signal: "SIGINT" | "SIGTERM";
				readonly exitCode: 130 | 143;
		  }
		| { readonly kind: "timeout" };
	let terminalReason: TerminalReason | undefined;
	const currentTerminal = (): TerminalReason | undefined => terminalReason;
	let activeChild: ChildProcess | undefined;
	let activeReaper: TerminateReapController | undefined;
	let activeTerminate: (() => TerminateReapController) | undefined;
	let finishWorkerExit: ((code?: unknown, signal?: unknown) => void) | undefined;

	// A metadata subprocess supplies its own `terminate`, which also releases its wait. The worker
	// has none, so its wait is released here once cleanup settles, whether or not `close` arrives.
	const ensureActiveChildCleanup = (): TerminateReapController | undefined => {
		if (activeChild && !activeReaper) {
			if (activeTerminate) {
				activeReaper = activeTerminate();
			} else {
				const cleanedChild = activeChild;
				activeReaper = terminateAndReapChild(cleanedChild);
				void activeReaper.promise.then(() => {
					releaseChildStdio(cleanedChild);
					finishWorkerExit?.();
				});
			}
		}
		return activeReaper;
	};

	const onSignal = (sig: "SIGINT" | "SIGTERM"): void => {
		if (!terminalReason) {
			terminalReason = {
				kind: "signal",
				signal: sig,
				exitCode: sig === "SIGINT" ? 130 : 143,
			};
			ensureActiveChildCleanup();
		} else {
			activeReaper?.accelerateKill();
		}
	};

	const onSigint = (): void => onSignal("SIGINT");
	const onSigterm = (): void => onSignal("SIGTERM");
	const sigSource = options.signalSource ?? process;
	sigSource.on("SIGINT", onSigint);
	sigSource.on("SIGTERM", onSigterm);

	try {
		let repoRoot: string;
		let workerScriptPath: string;
		try {
			const derived = deriveScriptPaths();
			repoRoot = options.repoRoot ? realpathSync(options.repoRoot) : derived.repoRoot;
			workerScriptPath = options.workerScriptPath ?? derived.workerScriptPath;
		} catch {
			return emitFinal(
				parsedCli.format,
				createErrorReport("RUNTIME_ERROR"),
				2,
				diagnosticStderrForError("RUNTIME_ERROR"),
			);
		}

		let coreVersion: string;
		try {
			const manifestInfo = readAndVerifyRootManifest(
				repoRoot,
				options.bunVersion ?? getRunningBunVersion(),
			);
			coreVersion = manifestInfo.coreVersion;
		} catch (error) {
			return emitFinal(
				parsedCli.format,
				createErrorReport("RUNTIME_ERROR"),
				2,
				error instanceof UnsupportedBunRuntimeError
					? `rolebook test error: RUNTIME_ERROR (requires bun@${error.pinnedBunVersion})\n`
					: diagnosticStderrForError("RUNTIME_ERROR"),
			);
		}

		const sanitizedEnv = buildSanitizedChildEnv(options.env ?? process.env);

		const preGitTerm = currentTerminal();
		if (preGitTerm?.kind === "signal") {
			return emitFinal(
				parsedCli.format,
				createErrorReport("CANCELLED"),
				preGitTerm.exitCode,
				diagnosticStderrForError("CANCELLED"),
			);
		}
		if (remainingDeadlineMs() <= 0) {
			return emitFinal(
				parsedCli.format,
				createErrorReport("TIMEOUT"),
				2,
				diagnosticStderrForError("TIMEOUT"),
			);
		}

		const gitMeta = await collectGitSourceMetadata({
			repoRoot,
			env: sanitizedEnv,
			remainingDeadlineMs,
			registerActiveChild: (child, terminate) => {
				activeChild = child;
				activeReaper = undefined;
				activeTerminate = terminate;
				if (child && currentTerminal()) {
					ensureActiveChildCleanup();
				}
			},
			isCancelled: () => currentTerminal()?.kind === "signal",
			...(options.gitExecutable ? { gitExecutable: options.gitExecutable } : {}),
			...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
		});

		if (gitMeta.status === "unreaped") {
			return emitFinal(
				parsedCli.format,
				createErrorReport("RUNTIME_ERROR"),
				2,
				diagnosticStderrForError("RUNTIME_ERROR"),
			);
		}
		const postGitTerm = currentTerminal();
		if (postGitTerm?.kind === "signal" || gitMeta.status === "cancelled") {
			const code = postGitTerm?.kind === "signal" ? postGitTerm.exitCode : 130;
			return emitFinal(
				parsedCli.format,
				createErrorReport("CANCELLED"),
				code,
				diagnosticStderrForError("CANCELLED"),
			);
		}
		if (gitMeta.status !== "ok" || remainingDeadlineMs() <= 0) {
			return emitFinal(
				parsedCli.format,
				createErrorReport("TIMEOUT"),
				2,
				diagnosticStderrForError("TIMEOUT"),
			);
		}

		const metadata: CoreFixtureSourceMetadata = {
			coreVersion,
			sourceRevision: gitMeta.sourceRevision,
			sourceDirty: gitMeta.sourceDirty,
		};

		const invocationCwd = options.cwd ?? process.cwd();
		const jobPayload: WorkerJobPayload = {
			type: WORKER_JOB_TYPE,
			version: WORKER_PROTOCOL_VERSION,
			inputPath: parsedCli.file,
			invocationCwd,
			metadata,
		};

		const spawnFn = options.spawnImpl ?? spawn;
		const workerExec = options.workerExecPath ?? process.execPath;
		const workerArgs = options.workerExecArgv ?? ["--no-env-file", workerScriptPath];

		let worker: ChildProcess;
		try {
			worker = spawnFn(workerExec, [...workerArgs], {
				cwd: repoRoot,
				env: sanitizedEnv,
				shell: false,
				stdio: ["ignore", "pipe", "pipe", "ipc"],
			});
		} catch {
			return emitFinal(
				parsedCli.format,
				createErrorReport("RUNTIME_ERROR"),
				2,
				diagnosticStderrForError("RUNTIME_ERROR"),
			);
		}

		activeChild = worker;
		activeReaper = undefined;
		activeTerminate = undefined;

		let workerStdioBytes = 0;
		let stdioOverflowed = false;
		let ipcProtocolViolation = false;
		let receivedMessages = 0;
		let rawWorkerMessage: unknown;

		const deadlineTimer = setTimeout(() => {
			if (!terminalReason) {
				terminalReason = { kind: "timeout" };
				ensureActiveChildCleanup();
			}
		}, remainingDeadlineMs());

		if (terminalReason) {
			ensureActiveChildCleanup();
		}

		const onWorkerStdio = (chunk: Buffer): void => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			workerStdioBytes += buf.byteLength;
			if (workerStdioBytes > MAX_WORKER_STDIO_BYTES) {
				stdioOverflowed = true;
				ensureActiveChildCleanup();
			}
		};

		worker.stdout?.on("data", onWorkerStdio);
		worker.stderr?.on("data", onWorkerStdio);

		worker.on("message", (msg: unknown) => {
			receivedMessages += 1;
			if (receivedMessages > 1) {
				ipcProtocolViolation = true;
				ensureActiveChildCleanup();
				return;
			}
			rawWorkerMessage = msg;
		});

		try {
			worker.send(JSON.stringify(jobPayload), (err) => {
				if (err && !terminalReason) {
					ipcProtocolViolation = true;
					ensureActiveChildCleanup();
				}
			});
		} catch {
			ipcProtocolViolation = true;
			ensureActiveChildCleanup();
		}

		const workerExit = await new Promise<{
			readonly code: number | null;
			readonly signal: NodeJS.Signals | null;
		}>((resolve) => {
			let settled = false;
			const finish = (code?: unknown, signal?: unknown): void => {
				if (settled) return;
				settled = true;
				resolve({
					code: typeof code === "number" ? code : null,
					signal: typeof signal === "string" ? (signal as NodeJS.Signals) : null,
				});
			};
			finishWorkerExit = finish;
			worker.once("error", finish);
			worker.once("close", finish);
		});

		clearTimeout(deadlineTimer);
		activeChild = undefined;

		if (activeReaper) {
			const reaped = await (activeReaper as TerminateReapController).promise;
			if (!reaped) {
				return emitFinal(
					parsedCli.format,
					createErrorReport("RUNTIME_ERROR"),
					2,
					diagnosticStderrForError("RUNTIME_ERROR"),
				);
			}
		}

		const postWorkerTerm = currentTerminal();
		if (postWorkerTerm?.kind === "signal") {
			return emitFinal(
				parsedCli.format,
				createErrorReport("CANCELLED"),
				postWorkerTerm.exitCode,
				diagnosticStderrForError("CANCELLED"),
			);
		}

		if (postWorkerTerm?.kind === "timeout") {
			return emitFinal(
				parsedCli.format,
				createErrorReport("TIMEOUT"),
				2,
				diagnosticStderrForError("TIMEOUT"),
			);
		}

		if (
			stdioOverflowed ||
			ipcProtocolViolation ||
			workerExit.code !== 0 ||
			workerExit.signal !== null ||
			receivedMessages !== 1
		) {
			return emitFinal(
				parsedCli.format,
				createErrorReport("RUNTIME_ERROR"),
				2,
				diagnosticStderrForError("RUNTIME_ERROR"),
			);
		}

		const validatedReport = validateWorkerResultMessage(rawWorkerMessage);
		if (!validatedReport) {
			return emitFinal(
				parsedCli.format,
				createErrorReport("RUNTIME_ERROR"),
				2,
				diagnosticStderrForError("RUNTIME_ERROR"),
			);
		}

		if (validatedReport.status === "error") {
			return emitFinal(
				parsedCli.format,
				validatedReport,
				2,
				diagnosticStderrForError(validatedReport.error.code),
			);
		}

		const finalExitCode = validatedReport.status === "passed" ? 0 : 1;
		return emitFinal(parsedCli.format, validatedReport, finalExitCode);
	} finally {
		sigSource.removeListener("SIGINT", onSigint);
		sigSource.removeListener("SIGTERM", onSigterm);
	}
}
