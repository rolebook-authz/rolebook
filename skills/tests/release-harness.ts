import { mock, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { PACKAGE_DIRS, SKILLS_ROOT } from "../scripts/lib/manifest.js";
import { releaseCheck } from "../scripts/release-check.js";

export interface NpmReply {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

export interface Install {
	readonly name: string;
	readonly dir: string;
	readonly dependencies: Readonly<Record<string, string>>;
}

export interface ReleaseRun {
	/** Packages passed to `npm view`, in order. */
	readonly lookups: string[];
	readonly installs: Install[];
	/** Install directories the API assertions were compiled in. */
	readonly compiled: string[];
	readonly receipt: Record<string, unknown>;
}

type Exec = (file: string, args: readonly string[], options: { cwd: string }) => string;

const realExec = childProcess.execFileSync;
let stub: Exec | undefined;

// Bun keeps a module mock until the process ends, so this one calls the real function
// unless a release run is active.
void mock.module("node:child_process", () => ({
	...childProcess,
	execFileSync: (...args: unknown[]) =>
		stub
			? stub(...(args as Parameters<Exec>))
			: (realExec as (...input: unknown[]) => unknown)(...args),
}));

export function npmVersions(versions: readonly string[]): NpmReply {
	return { exitCode: 0, stdout: JSON.stringify(versions), stderr: "" };
}

/**
 * Writes a stand-in for every requested package. Workspace packages keep their real manifest, with
 * `types` pointing at the built declarations so that nothing is copied.
 */
function writeInstall(dir: string): Install {
	const project = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as Install;
	for (const name of Object.keys(project.dependencies)) {
		const target = resolve(dir, "node_modules", name);
		mkdirSync(resolve(target, "dist"), { recursive: true });
		writeFileSync(resolve(target, "dist/index.js"), "export {};\n");
		writeFileSync(resolve(target, "dist/index.d.ts"), "export {};\n");
		const workspace = PACKAGE_DIRS[name];
		const source = workspace ? resolve(SKILLS_ROOT, workspace) : undefined;
		const manifest: unknown = source
			? JSON.parse(readFileSync(resolve(source, "package.json"), "utf8"), (key, value: unknown) =>
					key === "types" && typeof value === "string" ? resolve(source, value) : value,
				)
			: { name, version: "1.0.0", main: "./dist/index.js", types: "./dist/index.d.ts" };
		writeFileSync(resolve(target, "package.json"), JSON.stringify(manifest));
	}
	return { name: project.name, dir, dependencies: project.dependencies };
}

/**
 * Runs the whole release check with npm, git, installs, compilation and test runs replaced.
 * `reply` answers each `npm view`; `call` counts the lookups made before it in this run.
 */
export async function runReleaseCheck(
	reply: (packageName: string, call: number) => NpmReply,
): Promise<ReleaseRun> {
	const releaseDir = resolve(SKILLS_ROOT, ".release/release-check-test");
	const lookups: string[] = [];
	const installs: Install[] = [];
	const compiled: string[] = [];
	const spawn = spyOn(Bun, "spawnSync").mockImplementation(((options: { cmd: string[] }) => {
		const [command, action, packageName] = options.cmd;
		if (command !== "npm" || action !== "view" || !packageName) {
			throw new Error(`unexpected command ${options.cmd.join(" ")}`);
		}
		const result = reply(packageName, lookups.length);
		lookups.push(packageName);
		return {
			exitCode: result.exitCode,
			stdout: Buffer.from(result.stdout),
			stderr: Buffer.from(result.stderr),
		};
	}) as unknown as typeof Bun.spawnSync);
	stub = (file, args, options) => {
		if (file === "git") return args[0] === "rev-parse" ? "0".repeat(40) : "";
		if (file === "bunx") {
			const names = readdirSync(resolve(args[2] ?? "", "skills"));
			return args[1] === "discover"
				? `Found 1 local plugin\nrolebook ${names.length} skills\n`
				: `${names.join("\n")}\n`;
		}
		if (file === "bun" && args[0] === "install") installs.push(writeInstall(options.cwd));
		else if (file.endsWith("/tsc")) compiled.push(options.cwd);
		else if (file !== "bun" || args[0] !== "test") throw new Error(`unexpected command ${file}`);
		return "";
	};
	let receipt: Record<string, unknown> = {};
	try {
		await releaseCheck(releaseDir);
		receipt = JSON.parse(readFileSync(resolve(releaseDir, "receipt.json"), "utf8"));
	} finally {
		stub = undefined;
		spawn.mockRestore();
		rmSync(releaseDir, { recursive: true, force: true });
	}
	return { lookups, installs, compiled, receipt };
}
