import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { RolebookPolicy } from "@rolebook/core";
import { parseStrictJson } from "@rolebook/http";
import { loadCore } from "./core.js";
import { CliError } from "./io.js";
import { JsonRefusal, NOT_AN_OBJECT, parseStrictDocument, readBoundedFile } from "./json-file.js";
import { POLICY_CODES } from "./policy-codes.js";
import { SCOPED_PACKAGES } from "./project.js";

export const MODULE_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".ts", ".mts"]);
const MAX_BYTES = 4 * 1024 * 1024;
const MODULE_TIMEOUT_MS = 10_000;

/** " (CODE)" for a known core policy error code, otherwise nothing. */
function policyCode(code: unknown): string {
	return typeof code === "string" && POLICY_CODES.has(code) ? ` (${code})` : "";
}

function invalid(message: string): CliError {
	return new CliError("POLICY_INVALID", message);
}

/** The worker beside this file: the built .js, or the .ts source when run from source. */
function workerPath(): string {
	const built = fileURLToPath(new URL("./policy-worker.js", import.meta.url));
	return existsSync(built) ? built : fileURLToPath(new URL("./policy-worker.ts", import.meta.url));
}

/** The part of a child process the worker clean-up needs. */
export interface WorkerHandle {
	readonly pid?: number | undefined;
	kill(signal: NodeJS.Signals): boolean;
}

/**
 * Ends the worker. On POSIX it runs as its own process group, so the group is killed, helpers it
 * started included. Where group signals are unavailable (Windows), or no valid pid exists, only the
 * worker itself is killed.
 */
export function endWorker(child: WorkerHandle, platform: string = process.platform): void {
	const pid = child.pid;
	try {
		if (platform !== "win32" && Number.isInteger(pid) && (pid as number) > 0) {
			process.kill(-(pid as number), "SIGKILL");
		} else child.kill("SIGKILL");
	} catch {
		// Already gone.
	}
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** Sends the signal to this process again, once its own handlers are gone. */
export function raiseAgain(signal: NodeJS.Signals): void {
	process.kill(process.pid, signal);
}

/** The workers running now, across every loadPolicy call of this process. */
const live = new Set<WorkerHandle>();
/** Whether this process belongs to the rolebook bin, which may end it on a signal. */
let ownsProcess = false;
let raise: (signal: NodeJS.Signals) => void = raiseAgain;

/**
 * Called by the bin, which owns its process: after ending the workers, a signal is raised again so
 * the process ends as it would have. When runCli runs inside another program, it never is: that
 * program owns the process and its signals, whatever listeners it has or adds, in whatever order.
 */
export function ownProcessSignals(owned = true): void {
	ownsProcess = owned;
}

function endLiveWorkers(): void {
	for (const child of live) endWorker(child);
}

/**
 * One handler per signal, shared by every live worker. It ends them all, then, in the bin only,
 * raises the signal again. In a host program the signal is left to the host: if it has no handler,
 * the signal does not end it while a worker runs.
 */
function onSignal(signal: NodeJS.Signals): void {
	endLiveWorkers();
	live.clear();
	uninstall();
	if (ownsProcess) raise(signal);
}

function install(): void {
	process.on("exit", endLiveWorkers);
	for (const signal of SIGNALS) process.on(signal, onSignal);
}

function uninstall(): void {
	process.off("exit", endLiveWorkers);
	for (const signal of SIGNALS) process.off(signal, onSignal);
}

/**
 * While a worker runs, ending this process ends the worker's group too: on exit, and on Ctrl-C,
 * SIGTERM or SIGHUP. Returns the release, which may be called more than once. `raiseWith` replaces
 * the re-raise, for tests.
 */
export function watchWorker(
	child: WorkerHandle,
	raiseWith: (signal: NodeJS.Signals) => void = raiseAgain,
): () => void {
	raise = raiseWith;
	if (live.size === 0) install();
	live.add(child);
	return () => {
		if (!live.delete(child)) return;
		if (live.size === 0) uninstall();
	};
}

/** The shared handlers, for tests. */
export const workerHandlers = { onExit: endLiveWorkers, onSignal } as const;

/**
 * Runs a policy module in a child process and returns the canonical JSON of the policy that core's
 * definePolicy built from its export, inside that child.
 *
 * - The CLI passes the child only PATH as its environment, so its credentials are not passed on.
 *   It runs in a new empty working directory, and under Bun with `--no-env-file` and
 *   `--no-install`, so no `.env` file is loaded and no missing import is fetched from a registry.
 * - Its stdout and stderr are discarded, its answer arrives on a separate pipe, and its error text
 *   is never shown: only a fixed code, and for a policy error core's error code, comes back.
 * - On POSIX it runs as its own process group. Once a complete answer has arrived and it has
 *   exited, after `timeoutMs`, or when this process is interrupted, the whole group is killed and
 *   the pipe closed, so a helper that keeps the pipe open cannot hold this command, or the MCP
 *   server, waiting. On Windows only the worker itself is killed.
 *
 * This is not a sandbox. The module runs with the user's own file-system and network access, and
 * on some systems a process can read its parent's environment through the process table.
 */
async function moduleJson(
	absolute: string,
	path: string,
	exportName: string | undefined,
	timeoutMs: number,
): Promise<string> {
	const neutral = await mkdtemp(join(tmpdir(), "rolebook-policy-"));
	let child: ChildProcess | undefined;
	let channel: Readable | undefined;
	let release: (() => void) | undefined;
	try {
		// Under Bun: no .env loading, and no auto-install, which would fetch and run a registry
		// package for an import the project has not installed.
		const flags = process.versions.bun === undefined ? [] : ["--no-env-file", "--no-install"];
		child = spawn(process.execPath, [...flags, workerPath(), absolute, exportName ?? ""], {
			cwd: neutral,
			env: { PATH: process.env.PATH ?? "" },
			stdio: ["ignore", "ignore", "ignore", "pipe"],
			detached: process.platform !== "win32",
			windowsHide: true,
		});
		release = watchWorker(child);
		channel = (child.stdio[3] ?? undefined) as Readable | undefined;
		return await readWorkerAnswer(child, channel, path, exportName, timeoutMs);
	} finally {
		release?.();
		if (child !== undefined) endWorker(child);
		channel?.destroy();
		// Best effort: a failed clean-up must not replace the answer.
		await Promise.allSettled([rm(neutral, { recursive: true, force: true })]);
	}
}

/**
 * Bun can deliver data on fd 3 after the child's "close". Only the pipe itself can tell us that
 * no more bytes are coming. Conversely a helper may keep it open after a complete answer, so a
 * successful exit and one complete JSON document suffice, in either order.
 */
export async function readWorkerAnswer(
	child: Pick<NodeJS.EventEmitter, "on">,
	channel: Readable | undefined,
	path: string,
	exportName: string | undefined,
	timeoutMs: number,
): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	let exited = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const status = await new Promise<unknown>((settle, reject) => {
			child.on("error", settle);
			if (channel === undefined) {
				reject(invalid(`Could not load ${path}; no pipe to the worker`));
				return;
			}
			const check = (final: boolean) => {
				if (!exited && !final) return;
				if (parseStrictJson(Buffer.concat(chunks).toString("utf8")).ok) {
					if (exited) settle(0);
				} else if (final) settle("incomplete");
			};
			const exit = (code: number | null) => {
				if (code !== 0) return settle(code);
				exited = true;
				check(false);
			};
			child.on("exit", exit);
			child.on("close", exit);
			channel.on("error", settle);
			channel.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_BYTES) return settle("too large");
				chunks.push(chunk);
				check(false);
			});
			const end = () => check(true);
			channel.on("end", end);
			channel.on("close", end);
			timer = setTimeout(settle, timeoutMs, "timeout");
		});
		return answerOf(status, Buffer.concat(chunks).toString("utf8"), path, exportName, timeoutMs);
	} finally {
		clearTimeout(timer);
	}
}

function answerOf(
	status: unknown,
	text: string,
	path: string,
	exportName: string | undefined,
	timeoutMs: number,
): string {
	const parsed = status === 0 ? parseStrictJson(text) : undefined;
	const value = parsed?.ok
		? (parsed.value as { ok?: unknown; json?: unknown; code?: unknown; policyCode?: unknown })
		: undefined;
	if (value?.ok === true && typeof value.json === "string") return value.json;
	if (value?.code === "NO_EXPORT") {
		const names = exportName === undefined ? '"policy" or "default"' : `"${exportName}"`;
		throw invalid(`${path} has no ${names} export`);
	}
	if (value?.code === "POLICY_INVALID") {
		throw invalid(`${path} is not a valid policy${policyCode(value.policyCode)}`);
	}
	if (value?.code === "PEER_FAILED") {
		throw new CliError("PEER_FAILED", "The installed @rolebook/core package could not be loaded");
	}
	if (value?.code === "MISSING_PEER") {
		throw new CliError(
			"MISSING_PEER",
			`${path} needs @rolebook/core, which is not installed. ${SCOPED_PACKAGES}`,
		);
	}
	if (status === "timeout") throw invalid(`${path} did not finish within ${timeoutMs} ms`);
	throw invalid(`Could not load ${path}; run it with Node to see why`);
}

/**
 * Loads a policy and checks it with `definePolicy`. A `.json` file is read as data. A module
 * (`.js`, `.mjs`, and `.ts` or `.mts` where the runtime strips types) runs in a child process
 * whose environment does not carry this process's credentials, and only its export, as JSON data,
 * comes back. Either way
 * the JSON is parsed strictly: a duplicate key is refused, never resolved to the last value.
 */
export async function loadPolicy(
	path: string,
	cwd: string,
	exportName?: string,
	options: { readonly timeoutMs?: number } = {},
): Promise<RolebookPolicy> {
	const absolute = resolve(cwd, path);
	const extension = extname(absolute).toLowerCase();
	let info;
	try {
		info = await stat(absolute);
	} catch {
		throw new CliError("POLICY_NOT_FOUND", `No policy file at ${path}`);
	}
	if (!info.isFile()) throw new CliError("POLICY_NOT_FOUND", `${path} is not a file`);
	let value: unknown;
	if (extension === ".json") {
		// Read through its descriptor: a symbolic link is refused (O_NOFOLLOW), and a file that
		// grows after the check above still cannot pass 4 MiB.
		const bytes = readBoundedFile(path, cwd, {
			missing: "POLICY_NOT_FOUND",
			invalid: "POLICY_INVALID",
			noun: "policy file",
		});
		// Parsed from the bytes themselves: malformed UTF-8, a byte-order mark, an unpaired
		// surrogate, a repeated key, or too deep or too large a document is refused, never repaired.
		try {
			value = parseStrictDocument(bytes).root;
		} catch (error) {
			if (!(error instanceof JsonRefusal)) throw error;
			if (error.message === NOT_AN_OBJECT) throw invalid(`${path} is not a valid policy`);
			throw invalid(`${path} is not valid JSON: ${error.message}`);
		}
	} else if (MODULE_EXTENSIONS.has(extension)) {
		// Refused before a worker starts: the module would be read and run only to be discarded.
		if (info.size > MAX_BYTES) throw invalid(`${path} is larger than 4 MiB`);
		const text = await moduleJson(
			absolute,
			path,
			exportName,
			options.timeoutMs ?? MODULE_TIMEOUT_MS,
		);
		const parsed = parseStrictJson(text);
		if (!parsed.ok) throw invalid(`${path} is not valid JSON, or repeats a key`);
		value = parsed.value;
	} else {
		throw invalid(`${path}: use a .json, .js, .mjs, .ts or .mts file`);
	}
	// Loaded only here, so commands that never read a policy run without the @rolebook/core peer.
	const { definePolicy, PolicyError } = await loadCore();
	try {
		const check = definePolicy as unknown as (policy: unknown) => RolebookPolicy;
		return check(value);
	} catch (error) {
		// For a data file, core's message names the part of your file at fault. For a module, the
		// answer came from code that could have written anything to the pipe: only the code is shown.
		if (!(error instanceof PolicyError)) throw invalid(`${path} is not a valid policy`);
		throw invalid(
			`${path} is not a valid policy${extension === ".json" ? `: ${error.message}` : policyCode(error.code)}`,
		);
	}
}
