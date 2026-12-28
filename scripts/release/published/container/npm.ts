import type { Reason } from "../reasons.ts";
import { type ChildResult, runChild } from "./process.ts";
import { CheckError } from "./task.ts";

export const REGISTRY = "https://registry.npmjs.org/";

const NETWORK_ERROR =
	/^(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|ERR_SOCKET_TIMEOUT|E(?:CONNECTION|IDLE|RESPONSE|TRANSFER)TIMEOUT|FETCH_ERROR|UND_ERR_\w+|E429|E5\d\d)$/;

/** Settings shared by every npm command. No user, global or project configuration is read. */
export const NPM_FLAGS = [
	`--registry=${REGISTRY}`,
	"--userconfig=/tmp/npmrc-user",
	"--globalconfig=/tmp/npmrc-global",
	"--ignore-scripts",
	"--strict-peer-deps",
	"--legacy-peer-deps=false",
	"--force=false",
	"--update-notifier=false",
	"--fund=false",
	"--json",
];

/** Settings for the commands that write an install tree: registry packages only, and no links. */
export const INSTALL_FLAGS = [
	...NPM_FLAGS,
	"--workspaces=false",
	"--allow-git=none",
	"--allow-remote=none",
	"--allow-file=none",
	"--allow-directory=none",
	"--bin-links=false",
	"--audit=false",
];

export function npm(
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
	cli = "/tool/bin/npm-cli.js",
): Promise<ChildResult> {
	return runChild(process.execPath, [cli, ...args], {
		cwd,
		env: { PATH: process.env.PATH ?? "", HOME: "/tmp", NO_COLOR: "1" },
		timeoutMs,
		maxOutputBytes: 64 * 1024 * 1024,
	});
}

export async function assertNpm(expected: string, cli?: string): Promise<void> {
	const result = await npm(["--version"], "/tmp", 15_000, cli);
	if (result.status !== 0 || result.stdout.trim() !== expected)
		throw new CheckError("TOOL_VERSION_MISMATCH");
}

export function npmErrorCode(stdout: string): string | undefined {
	try {
		const code = (JSON.parse(stdout) as { error?: { code?: unknown } } | null)?.error?.code;
		return typeof code === "string" ? code : undefined;
	} catch {
		return undefined;
	}
}

export function isNetworkCode(code: string | undefined): boolean {
	return code !== undefined && NETWORK_ERROR.test(code);
}

/** The reason an install did not succeed, or undefined when it did. */
export function installFailure(result: ChildResult): Reason | undefined {
	if (result.timedOut) return "STAGE_TIMEOUT";
	if (result.status === 0 && !result.truncated) return undefined;
	const code = npmErrorCode(result.stdout);
	if (isNetworkCode(code)) return "REGISTRY_UNAVAILABLE";
	if (code === "ERESOLVE" || code === "EPEERINVALID") return "PEER_CONFLICT";
	if (code === "EINTEGRITY") return "INTEGRITY_MISMATCH";
	if (code === "ENOTCACHED") return "CACHE_INCOMPLETE";
	return "INSTALL_FAILED";
}
