/**
 * Runs the cases of `operator-omissions.ts`, each in its own disposable copy of the repository's
 * sources. Its unit tests replace the host, so they need no real files or processes.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SOURCE = "src/internal/authoring-introspector.ts";
export const SUITE = "tests/v4-authoring-introspector.test.ts";
export const COPIED = ["src", "typecheck", SUITE, "package.json", "tsconfig.json", "bunfig.toml"];
export const CONCURRENCY = 4;

export type Run = { readonly exitCode: number; readonly output: string };
/** Returns why the run does not prove its case, or `undefined` when it does. */
export type Judge = (run: Run) => string | undefined;
export type Case = {
	readonly name: string;
	/** The edited list as TypeScript expressions; without it, the copied source stays untouched. */
	readonly entries?: readonly string[];
	/** Replaces the end of the list's declaration, from its closing bracket on. */
	readonly ending?: string;
	readonly typecheck: Judge;
	/** The introspector tests run only for a case that judges them. */
	readonly suite?: Judge;
};

/** Returns the source with the offered list replaced by these entries and, if given, this ending. */
export type Rewrite = (entries: readonly string[], ending?: string) => string;

export type Child = {
	readonly stdout: ReadableStream<Uint8Array>;
	readonly stderr: ReadableStream<Uint8Array>;
	readonly exited: Promise<number>;
	kill(): void;
};
/** The file system, process and output access of the check, replaced by its unit tests. */
export type Host = {
	readFile(path: string, encoding: "utf8"): Promise<string>;
	writeFile(path: string, content: string): Promise<unknown>;
	mkdtemp(prefix: string): Promise<string>;
	mkdir(path: string): Promise<unknown>;
	cp(from: string, to: string, options: { recursive: true }): Promise<unknown>;
	symlink(target: string, path: string, type: "dir"): Promise<unknown>;
	rm(path: string, options: { recursive: true; force: true }): Promise<unknown>;
	spawn(cwd: string, args: readonly string[]): Child;
	log(message: string): void;
};

/**
 * Runs every case, at most `CONCURRENCY` at once, and returns how many were proven. The first
 * failure of the check itself (not of a case) stops further cases. It is thrown once every started
 * case and command has ended and the workspace is removed, so nothing still runs in it.
 *
 * `rewriter` receives the source under `root` before anything is copied, and may refuse it.
 */
export async function proveCases(
	cases: readonly Case[],
	host: Host,
	root: string,
	rewriter: (source: string) => Rewrite,
): Promise<number> {
	const rewrite = rewriter(await host.readFile(join(root, SOURCE), "utf8"));
	const workspace = await host.mkdtemp(join(tmpdir(), "rolebook-operator-omissions-"));
	let failed = false;
	let failure: unknown;
	const fail = (error: unknown) => {
		if (!failed) failure = error;
		failed = true;
	};

	async function run(cwd: string, args: readonly string[]): Promise<Run> {
		let child: Child | undefined;
		try {
			child = host.spawn(cwd, args);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { exitCode, output: `${stdout}\n${stderr}` };
		} catch (error) {
			// Recorded at once: the worker sees it only after the case's other command has ended.
			fail(error);
			child?.kill();
			await child?.exited;
			throw error;
		}
	}

	async function prove(entry: Case, index: number): Promise<boolean> {
		const copy = join(workspace, String(index));
		await host.mkdir(copy);
		for (const path of COPIED)
			await host.cp(join(root, path), join(copy, path), { recursive: true });
		await host.symlink(join(root, "node_modules"), join(copy, "node_modules"), "dir");
		if (entry.entries !== undefined)
			await host.writeFile(join(copy, SOURCE), rewrite(entry.entries, entry.ending));
		const commands = [
			run(copy, ["run", "typecheck"]),
			entry.suite && run(copy, ["test", SUITE]),
		] as const;
		await Promise.allSettled(commands);
		const [typecheck, suite] = await Promise.all(commands);
		const problem = entry.typecheck(typecheck) ?? (suite && entry.suite?.(suite));
		host.log(`${problem === undefined ? "ok  " : "FAIL"} ${entry.name}`);
		if (problem !== undefined)
			host.log(
				`${problem}\n--- typecheck\n${typecheck.output}\n--- tests\n${suite?.output ?? "not run"}`,
			);
		return problem === undefined;
	}

	let proven = 0;
	const queue = [...cases.entries()];
	const work = async () => {
		while (!failed) {
			const next = queue.shift();
			if (next === undefined) return;
			try {
				if (await prove(next[1], next[0])) proven++;
			} catch (error) {
				fail(error);
			}
		}
	};
	try {
		await Promise.allSettled(Array.from({ length: CONCURRENCY }, work));
	} finally {
		// A failed removal must not hide the failure that came before it.
		await host.rm(workspace, { recursive: true, force: true }).catch(fail);
	}
	if (failed) throw failure;
	return proven;
}
