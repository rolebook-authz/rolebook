import { spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/**
 * The terminal side of the CLI: questions to a person at a terminal, and the programs init may
 * run. The bin wires these to the real process; tests pass streams and programs of their own.
 */

export interface Terminal {
	/** Writes the question and resolves to the next line of input, or undefined at end of input. */
	readonly ask: (question: string) => Promise<string | undefined>;
	readonly close: () => void;
}

/**
 * One reader over `input` for the whole run, opened on the first question, so lines typed ahead
 * are kept for the next question and a command that never asks never touches standard input.
 */
export function createTerminal(input: Readable, output: Writable): Terminal {
	let lines: AsyncIterator<string> | undefined;
	let reader: Interface | undefined;
	return {
		ask: async (question) => {
			if (lines === undefined) {
				reader = createInterface({ input, terminal: false });
				lines = reader[Symbol.asyncIterator]();
			}
			output.write(question);
			const next = await lines.next();
			return next.done === true ? undefined : next.value;
		},
		close: () => reader?.close(),
	};
}

export interface ExecOptions {
	readonly cwd: string;
	/** Send the program's standard output to standard error, so JSON on stdout stays one document. */
	readonly stdoutToStderr: boolean;
}

/** Runs a program directly, with no shell, and resolves to its exit status (1 when it cannot start). */
export function runProgram(
	command: string,
	args: readonly string[],
	options: ExecOptions,
): Promise<number> {
	// Windows starts package managers through their .cmd shims, which need cmd.exe. Each argument
	// is quoted there so cmd.exe keeps a range such as ^4.0.0 as it is.
	const windows = process.platform === "win32";
	const argv: string[] = [];
	for (const arg of args) argv.push(windows ? `"${arg}"` : arg);
	return new Promise((resolve) => {
		const child = spawn(command, argv, {
			cwd: options.cwd,
			stdio: ["inherit", options.stdoutToStderr ? process.stderr : "inherit", "inherit"],
			shell: windows,
		});
		child.once("error", () => resolve(1));
		child.once("close", (code) => resolve(code ?? 1));
	});
}
