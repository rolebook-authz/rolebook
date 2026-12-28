import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { requireSha } from "./policy";

// Keep process, network and clock access together so rehearsals can run entirely offline.
export const system = {
	execFileSync,
	fetch,
	delay,
	pause: Bun.sleepSync,
	now: Date.now,
	home: homedir,
};

const READ_RETRY_DELAYS = [1000, 2000, 4000, 8000, 16000];
const FETCH_RETRY_DELAYS = [1000, 2000, 4000, 8000];
const TRANSIENT_FETCH_CODES = new Set([
	"ENOTFOUND",
	"ECONNRESET",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ECONNREFUSED",
	"EPIPE",
	"ECONNABORTED",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_SOCKET",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"FailedToOpenSocket",
	"ConnectionRefused",
	"ConnectionClosed",
]);
const TRANSIENT_STATUS = new Set([500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 30_000;
// Deliberately accept only RFC 9110 delay-seconds and IMF-fixdate (failing closed on obsolete
// RFC 850 and asctime formats) to avoid JS Date.parse local-timezone and 2-digit-year ambiguity.
const IMF_FIXDATE =
	/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?:0[1-9]|[12]\d|3[01]) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} (?:[01]\d|2[0-3]):[0-5]\d:(?:[0-5]\d|60) GMT$/;

export function cleanEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	delete env.GH_DEBUG;
	delete env.DEBUG;
	delete env.CLICOLOR_FORCE;
	delete env.LC_ALL;
	env.LC_MESSAGES = "C";
	env.LANGUAGE = "C";
	env.GIT_HTTP_LOW_SPEED_LIMIT = "1";
	env.GIT_HTTP_LOW_SPEED_TIME = "60";
	env.GH_PROMPT_DISABLED = "1";
	env.GIT_TERMINAL_PROMPT = "0";
	env.GH_NO_UPDATE_NOTIFIER = "1";
	env.GH_SPINNER_DISABLED = "1";
	env.NO_COLOR = "1";
	env.CLICOLOR = "0";
	return env;
}

export function stderrText(error: unknown): string {
	if (!error || typeof error !== "object") return "";
	const raw = (error as { stderr?: unknown }).stderr;
	if (typeof raw === "string") return raw;
	if (raw instanceof Uint8Array) return Buffer.from(raw).toString("utf8");
	return "";
}

export function isGhNotFound(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const status = (error as { status?: unknown }).status;
	if (status !== 1) return false;
	return /\(HTTP 404\)|^gh: HTTP 404\b|HTTP 404:/im.test(stderrText(error));
}

export function isGhRateLimit(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const status = (error as { status?: unknown }).status;
	if (status !== 1) return false;
	return /rate limit/i.test(stderrText(error));
}

function isPermanentCommandStderr(text: string): boolean {
	return (
		/rate limit/i.test(text) ||
		/\(HTTP 4\d\d\)|^gh: HTTP 4\d\d\b|HTTP 4\d\d:|non-200 OK status code: 4\d\d\b|requested URL returned error: 4\d\d|HTTP 4\d\d curl 22\b/im.test(
			text,
		) ||
		/\bcurl 23\b/i.test(text) ||
		/authentication failed|not logged into|bad credentials|permission denied|could not read username|repository not found|access denied|forbidden/i.test(
			text,
		) ||
		/x509:|certificate|unknown authority|self-signed/i.test(text) ||
		(/\btls:/i.test(text) && !/tls handshake timeout/i.test(text))
	);
}

export function isTransientCommandError(tool: "gh" | "git", error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const record = error as { code?: unknown; status?: unknown };
	if (record.code === "ETIMEDOUT") return true;
	if (typeof record.code === "string") return false;
	if (tool === "gh" ? record.status !== 1 : record.status !== 1 && record.status !== 128)
		return false;
	const text = stderrText(error);
	if (!text.trim()) return false;
	if (isPermanentCommandStderr(text) || /(?:^|:\s+)GraphQL:/m.test(text)) return false;
	return (
		/error connecting to |dial tcp|i\/o timeout|connection reset by peer|broken pipe|unexpected eof|no such host|tls handshake timeout|could not resolve host|failed to connect|connection timed out|operation timed out|temporary failure in name resolution|network is unreachable|the remote end hung up unexpectedly|early eof|empty reply from server|http\/2 stream \d+ was not closed cleanly|client\.timeout exceeded|operation too slow|rpc failed; curl (?:18|28|52|55|56|92)\b/i.test(
			text,
		) ||
		/:\s*EOF[ \t\r]*$/m.test(text) ||
		/\bSSL_ERROR_SYSCALL\b/.test(text) ||
		/\(HTTP 50[0234]\)|^gh: HTTP 50[0234]\b|HTTP 50[0234]:|non-200 OK status code: 50[0234]\b|requested URL returned error: 50[0234]|HTTP 50[0234] curl 22\b/im.test(
			text,
		)
	);
}

// Merge-only classifier: lets propose() confirm an ambiguous server error via read-only polling
// without retrying gh pr merge, a merge queue mutation or general GraphQL reads. `gh pr merge`
// prefixes a GraphQL error with "GraphQL:", and `gh api graphql` with "gh:".
export function isAmbiguousMergeError(error: unknown): boolean {
	if (isTransientCommandError("gh", error)) return true;
	if (!error || typeof error !== "object") return false;
	const record = error as { code?: unknown; status?: unknown };
	if (typeof record.code === "string" || record.status !== 1) return false;
	const text = stderrText(error);
	if (!text.trim() || isPermanentCommandStderr(text)) return false;
	return /(?:^gh:|(?:^|:\s+)GraphQL:).*Something went wrong while executing your query/m.test(text);
}

// `gh api graphql` parses the response itself, so it reports an empty or cut off body as a JSON error.
// The mutation may still have been applied.
export function isAmbiguousQueueError(error: unknown): boolean {
	if (isAmbiguousMergeError(error)) return true;
	if (!error || typeof error !== "object") return false;
	const record = error as { code?: unknown; status?: unknown };
	if (typeof record.code === "string" || record.status !== 1) return false;
	const text = stderrText(error);
	return (
		!isPermanentCommandStderr(text) &&
		/^(?:unexpected end of JSON input|invalid character '.+)$/m.test(text)
	);
}

function withCapturedStderr(tool: "gh" | "git", error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const text = stderrText(error).trim();
	let message = error.message;
	if (text && !message.includes(text)) message = `${message}\n${text}`;
	if (tool === "gh" && isGhRateLimit(error))
		message = `${message}\nWait for GitHub rate limits to reset and resume later.`;
	if (message === error.message) return error;
	const wrapped = new Error(message, { cause: error });
	const record = wrapped as Error & {
		code?: unknown;
		status?: unknown;
		signal?: unknown;
		stderr?: unknown;
		stdout?: unknown;
	};
	const original = error as Error & {
		code?: unknown;
		status?: unknown;
		signal?: unknown;
		stderr?: unknown;
		stdout?: unknown;
	};
	if ("code" in original) record.code = original.code;
	if ("status" in original) record.status = original.status;
	if ("signal" in original) record.signal = original.signal;
	if ("stderr" in original) record.stderr = original.stderr;
	if ("stdout" in original) record.stdout = original.stdout;
	return wrapped;
}

function clampedTimeout(baseMs: number, deadline?: number): number {
	if (deadline === undefined) return baseMs;
	const remaining = deadline - system.now();
	return remaining <= 0 ? 0 : Math.min(baseMs, remaining);
}

export function command(dir: string, args: string[], input?: string) {
	const [tool, ...rest] = args;
	if (!tool) throw new Error("Missing command");
	return system
		.execFileSync(tool, rest, {
			cwd: dir,
			input: input ?? "",
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["pipe", "pipe", "inherit"],
			env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
		})
		.trimEnd();
}

// Execute a mutating command once while capturing stderr for failure classification.
export function commandCaptured(
	dir: string,
	tool: "gh" | "git",
	args: string[],
	options?: { timeoutMs?: number },
): string {
	try {
		return system
			.execFileSync(tool, args, {
				cwd: dir,
				input: "",
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
				stdio: ["pipe", "pipe", "pipe"],
				timeout: options?.timeoutMs ?? 60_000,
				killSignal: "SIGKILL",
				env: cleanEnv(),
			})
			.trimEnd();
	} catch (error) {
		throw withCapturedStderr(tool, error);
	}
}

type ReadOptions = {
	timeoutMs?: number | undefined;
	deadline?: number | undefined;
	maxBuffer?: number | undefined;
	binary?: boolean | undefined;
	killSignal?: "SIGTERM" | "SIGKILL" | undefined;
	onRetry?: (() => void) | undefined;
};

function readCommand(
	dir: string,
	tool: "gh" | "git",
	args: string[],
	options: ReadOptions & { binary: true },
): Buffer;
function readCommand(
	dir: string,
	tool: "gh" | "git",
	args: string[],
	options?: ReadOptions & { binary?: false },
): string;
function readCommand(
	dir: string,
	tool: "gh" | "git",
	args: string[],
	options: ReadOptions = {},
): string | Buffer {
	const baseTimeout = options.timeoutMs ?? 25_000;
	let lastError: unknown;
	for (let attempt = 0; attempt <= READ_RETRY_DELAYS.length; attempt++) {
		const timeout = clampedTimeout(baseTimeout, options.deadline);
		if (timeout <= 0)
			throw Object.assign(new Error(`Timed out before retrying ${tool} ${args[0] ?? ""}`.trim()), {
				code: "ETIMEDOUT",
			});
		try {
			const execOptions = {
				cwd: dir,
				input: "",
				maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
				stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
				timeout,
				killSignal: options.killSignal ?? "SIGKILL",
				env: cleanEnv(),
			};
			if (options.binary) {
				const out = system.execFileSync(tool, args, execOptions);
				return Buffer.from(out);
			}
			return system.execFileSync(tool, args, { ...execOptions, encoding: "utf8" }).trimEnd();
		} catch (error) {
			lastError = error;
			const wait = READ_RETRY_DELAYS[attempt];
			if (
				wait === undefined ||
				!isTransientCommandError(tool, error) ||
				(options.deadline !== undefined && options.deadline - system.now() <= wait)
			)
				break;
			options.onRetry?.();
			system.pause(wait);
		}
	}
	throw withCapturedStderr(tool, lastError);
}

function assertApiPath(path: string) {
	if (!path || path.startsWith("-") || /\s/.test(path)) throw new Error("Invalid GitHub API path");
	return path;
}

export function apiGet<T>(
	path: string,
	options?: {
		accept?: string | undefined;
		paginate?: boolean | undefined;
		timeoutMs?: number | undefined;
		deadline?: number | undefined;
	},
): T {
	assertApiPath(path);
	const args = options?.paginate
		? ["api", "--paginate", "--slurp", path, "-X", "GET"]
		: ["api", path, "-X", "GET"];
	if (options?.accept) args.push("-H", `Accept: ${options.accept}`);
	const output = readCommand(process.cwd(), "gh", args, {
		timeoutMs: options?.timeoutMs ?? (options?.paginate ? 60_000 : 25_000),
		deadline: options?.deadline,
	});
	return JSON.parse(output);
}

export function apiGetRaw(
	path: string,
	accept: string,
	options?: { timeoutMs?: number | undefined; deadline?: number | undefined },
): string {
	assertApiPath(path);
	return readCommand(process.cwd(), "gh", ["api", path, "-X", "GET", "-H", `Accept: ${accept}`], {
		timeoutMs: options?.timeoutMs ?? 25_000,
		deadline: options?.deadline,
	});
}

export function apiGetBinary(
	path: string,
	options?: {
		timeoutMs?: number | undefined;
		deadline?: number | undefined;
		maxBuffer?: number | undefined;
	},
): Buffer {
	assertApiPath(path);
	return readCommand(process.cwd(), "gh", ["api", path, "-X", "GET"], {
		binary: true,
		timeoutMs: options?.timeoutMs ?? 120_000,
		deadline: options?.deadline,
		maxBuffer: options?.maxBuffer ?? 128 * 1024 * 1024,
	});
}

export function ghPrRead(
	subcommand: "list" | "view" | "checks",
	args: string[],
	options?: { timeoutMs?: number | undefined; deadline?: number | undefined },
): string {
	return readCommand(process.cwd(), "gh", ["pr", subcommand, ...args], {
		timeoutMs: options?.timeoutMs ?? 25_000,
		deadline: options?.deadline,
	});
}

export function ghGraphqlRead<T>(
	query: string,
	fields: string[],
	options?: { timeoutMs?: number | undefined; deadline?: number | undefined },
): T {
	if (!/^\s*query\b/.test(query) || /\bmutation\b/i.test(query))
		throw new Error("Expected a read-only GraphQL query");
	const output = readCommand(
		process.cwd(),
		"gh",
		["api", "graphql", "-f", `query=${query}`, ...fields],
		{ timeoutMs: options?.timeoutMs ?? 25_000, deadline: options?.deadline },
	);
	return JSON.parse(output);
}

export function gitRead(
	dir: string,
	subcommand: "clone" | "fetch" | "ls-remote",
	args: string[],
	options?: {
		timeoutMs?: number | undefined;
		deadline?: number | undefined;
		killSignal?: "SIGTERM" | "SIGKILL" | undefined;
		onRetry?: (() => void) | undefined;
	},
): string {
	return readCommand(dir, "git", [subcommand, ...args], {
		timeoutMs: options?.timeoutMs ?? 60_000,
		deadline: options?.deadline,
		killSignal: options?.killSignal,
		onRetry: options?.onRetry,
	});
}

function parseRetryAfterMs(header: string | null): number | null {
	if (!header) return null;
	const value = header.trim();
	if (/^\d+$/.test(value)) {
		const ms = Number(value) * 1000;
		return ms <= MAX_RETRY_AFTER_MS ? ms : null;
	}
	if (!IMF_FIXDATE.test(value)) return null;
	const at = Date.parse(value);
	if (Number.isNaN(at)) return null;
	const ms = Math.max(0, at - system.now());
	return ms <= MAX_RETRY_AFTER_MS ? ms : null;
}

export function isTransientFetchError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const seen = new Set<unknown>();
	let current: unknown = error;
	let transient = false;
	while (current && typeof current === "object" && !seen.has(current)) {
		seen.add(current);
		const record = current as {
			name?: unknown;
			code?: unknown;
			message?: unknown;
			cause?: unknown;
		};
		const message = typeof record.message === "string" ? record.message : "";
		const code = typeof record.code === "string" ? record.code : "";
		if (
			record.name === "SyntaxError" ||
			/redirect/i.test(message) ||
			/x509|certificate|self[- ]signed|unable_to_verify|^CERT_|^ERR_TLS_/i.test(
				`${code} ${message}`,
			)
		)
			return false;
		if (record.name === "TimeoutError" || (code && TRANSIENT_FETCH_CODES.has(code)))
			transient = true;
		current = record.cause;
	}
	return transient;
}

export function isFetchRateLimit(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && (error as { status?: unknown }).status === 429
	);
}

export async function fetchText(
	url: string,
	options?: {
		timeoutMs?: number | undefined;
		deadline?: number | undefined;
		errorStyle?: "http" | "returned" | undefined;
	},
): Promise<string> {
	const baseTimeout = options?.timeoutMs ?? 20_000;
	const format = (status: number) =>
		options?.errorStyle === "returned" ? `${url} returned ${status}` : `${url} HTTP ${status}`;
	for (let attempt = 0; ; attempt++) {
		const timeout = clampedTimeout(baseTimeout, options?.deadline);
		if (timeout <= 0) throw new Error(`Timed out fetching ${url}`);
		let wait: number | null = FETCH_RETRY_DELAYS[attempt] ?? null;
		let failure: unknown;
		try {
			const response = await system.fetch(url, {
				signal: AbortSignal.timeout(timeout),
				redirect: "error",
			});
			if (!response.ok) {
				const err = Object.assign(new Error(format(response.status)), { status: response.status });
				if (TRANSIENT_STATUS.has(response.status)) {
					failure = err;
				} else if (response.status === 429) {
					const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
					if (wait === null || retryAfter === null) throw err;
					wait = Math.max(wait, retryAfter);
					failure = err;
				} else {
					throw err;
				}
			} else {
				return await response.text();
			}
		} catch (error) {
			if (failure === undefined) {
				if (!isTransientFetchError(error)) throw error;
				failure = error;
			}
		}
		if (
			wait === null ||
			(options?.deadline !== undefined && options.deadline - system.now() <= wait)
		)
			throw failure;
		await system.delay(wait);
	}
}

export const git = (dir: string, ...args: string[]) => command(dir, ["git", ...args]);
export const gh = (...args: string[]) => command(process.cwd(), ["gh", ...args]);
export const head = (repo: string, deadline?: number) =>
	requireSha(apiGet<{ sha: string }>(`repos/${repo}/commits/main`, { deadline }).sha);
export const remote = (repo: string) => `https://github.com/${repo}.git`;
export function scan(dir: string, text: string, mode = "pr") {
	const checker =
		process.env.ROLEBOOK_PUBLIC_CHECK || join(homedir(), ".local/bin/rolebook-public-check");
	command(dir, [checker, mode], text);
}
export function run(dir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
	console.log("+", args.join(" "));
	const config = { ...process.env, ...env };
	for (const key of [
		"BASE_URL",
		"ROLEBOOK_DIR",
		"ROLEBOOK_REF",
		"ROLEBOOK_REPO",
		"LOCAL_PAGES",
		"LOCAL_LINKS",
		"LOCAL_BUTTONS",
		"FLAGS",
		"VERCEL",
	])
		if (!(key in env)) delete config[key];
	const [tool, ...rest] = args;
	if (!tool) throw new Error("Missing command");
	system.execFileSync(tool, rest, { cwd: dir, stdio: "inherit", env: config });
}
