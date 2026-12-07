/**
 * Everything a command touches outside its arguments. The bin passes the real process; tests pass
 * their own, so no test needs a network, a terminal or the real environment.
 */
export interface CliIo {
	readonly stdout: (text: string) => void;
	readonly stderr: (text: string) => void;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly cwd: string;
	/** Defaults to globalThis.fetch. Only the configured Rolebook server is ever called. */
	readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
	/**
	 * Present only when a person is at a terminal: writes the question and resolves to their answer,
	 * or undefined when input ended. Without it, a command never prompts.
	 */
	readonly ask?: (question: string) => Promise<string | undefined>;
	/**
	 * Runs a program (no shell) and resolves to its exit status. init uses it only for the package
	 * manager commands its plan shows, and only when asked to install.
	 */
	readonly exec?: (
		command: string,
		args: readonly string[],
		options: { readonly cwd: string; readonly stdoutToStderr: boolean },
	) => Promise<number>;
}

/** Exit statuses shared by every command. */
export const EXIT = Object.freeze({
	/** The command did what it was asked and the answer is the good one. */
	ok: 0,
	/** The command ran, and the answer is a no: a denial, a difference, a failed check. */
	negative: 1,
	/** The command could not run: bad arguments, bad configuration, an unreachable server. */
	error: 2,
});

/** A failure that ends the command with a short, already-safe message. */
export class CliError extends Error {
	readonly code: string;
	readonly exitCode: number;
	/** True when the failure happened before a change was sent, so a retry is still safe. */
	readonly notSent: boolean;

	constructor(code: string, message: string, exitCode: number = EXIT.error, notSent = false) {
		super(message);
		this.name = "CliError";
		this.code = code;
		this.exitCode = exitCode;
		this.notSent = notSent;
	}
}
