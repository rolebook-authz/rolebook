import { spawn } from "node:child_process";

export type ChildResult = {
	status: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	truncated: boolean;
};

export type ChildOptions = {
	cwd?: string;
	env: Record<string, string>;
	timeoutMs: number;
	maxOutputBytes: number;
	signal?: AbortSignal;
};

/** Runs a command in its own process group, and kills the group on timeout, abort or excess output. */
export function runChild(
	command: string,
	args: readonly string[],
	options: ChildOptions,
): Promise<ChildResult> {
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(options.signal.reason);
			return;
		}
		const child = spawn(command, args, {
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
			env: options.env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const chunks: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
		let bytes = 0;
		let timedOut = false;
		let truncated = false;
		const kill = () => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				// The group has already exited.
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, options.timeoutMs);
		const done = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", kill);
			// A child that exited may have left processes behind in its group.
			kill();
		};
		options.signal?.addEventListener("abort", kill, { once: true });
		for (const name of ["stdout", "stderr"] as const)
			child[name].on("data", (chunk: Buffer) => {
				bytes += chunk.length;
				if (bytes > options.maxOutputBytes) {
					truncated = true;
					kill();
				} else chunks[name].push(chunk);
			});
		child.on("error", (error) => {
			done();
			reject(error);
		});
		// A leftover process can hold the pipes open, so end the group before waiting for "close".
		child.on("exit", kill);
		child.on("close", (status, signal) => {
			done();
			if (options.signal?.aborted) reject(options.signal.reason);
			else
				resolve({
					status,
					signal,
					stdout: Buffer.concat(chunks.stdout).toString("utf8"),
					stderr: Buffer.concat(chunks.stderr).toString("utf8"),
					timedOut,
					truncated,
				});
		});
	});
}
