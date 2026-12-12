import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { requireSha } from "./policy";

export function command(dir: string, args: string[], input?: string) {
	const [tool, ...rest] = args;
	if (!tool) throw new Error("Missing command");
	return execFileSync(tool, rest, {
		cwd: dir,
		input: input ?? "",
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["pipe", "pipe", "inherit"],
		env: { ...process.env, GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
	}).trimEnd();
}
export const git = (dir: string, ...args: string[]) => command(dir, ["git", ...args]);
export const gh = (...args: string[]) => command(process.cwd(), ["gh", ...args]);
export const api = <T>(path: string): T => JSON.parse(gh("api", path));
export const head = (repo: string) =>
	requireSha(api<{ sha: string }>(`repos/${repo}/commits/main`).sha);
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
	execFileSync(tool, rest, { cwd: dir, stdio: "inherit", env: config });
}
