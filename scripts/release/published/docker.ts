import type { ChildResult, runChild } from "./container/process";
import { CheckError, type TaskResult } from "./container/task";
import { isReason } from "./reasons";

/** Node 24.22.2 for linux/amd64 and linux/arm64, pinned by the digest of the image index. */
export const NODE_IMAGE =
	"node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9";
const LABEL = "dev.rolebook.verify-published";

export type Mount = { source: string; target: string; writable?: boolean };
export type Stage = {
	id: string;
	script: "acquire" | "install" | "execute";
	/** What an SDK stage runs. The default is the npm stage script on the pinned Node. */
	program?: { image: string; command: readonly [string, ...string[]] };
	mounts: readonly Mount[];
	timeoutMs: number;
};
export type Execute = typeof runChild;

export function containerName(run: string, id: string): string {
	return `rolebook-verify-${run}-${id}`;
}

/** Only acquisition gets a network. Every stage is unprivileged and gets only the mounts it names. */
export function runArguments(run: string, user: string, stage: Stage): string[] {
	const { image, command } = stage.program ?? {
		image: NODE_IMAGE,
		command: ["node", `/inputs/scripts/${stage.script}.ts`] as const,
	};
	const [entrypoint, ...args] = command;
	return [
		"run",
		"--rm",
		`--name=${containerName(run, stage.id)}`,
		`--label=${LABEL}=${run}`,
		"--pull=never",
		`--network=${stage.script === "acquire" ? "bridge" : "none"}`,
		`--user=${user}`,
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges=true",
		"--read-only",
		"--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777",
		"--memory=2g",
		"--memory-swap=2g",
		"--cpus=2",
		"--pids-limit=256",
		"--ulimit=fsize=268435456",
		"--log-driver=none",
		"--env=HOME=/tmp",
		"--workdir=/tmp",
		...stage.mounts.map(
			({ source, target, writable }) =>
				`--mount=type=bind,source=${source},target=${target}${writable ? "" : ",readonly"}`,
		),
		`--entrypoint=${entrypoint}`,
		image,
		...args,
	];
}

export function readTaskResult(result: ChildResult): unknown {
	if (result.timedOut) throw new CheckError("STAGE_TIMEOUT");
	let task: TaskResult | null;
	try {
		task = JSON.parse(result.stdout);
	} catch {
		throw new CheckError("STAGE_CRASHED");
	}
	if (task?.ok === false && isReason(task.reason)) throw new CheckError(task.reason, task.subject);
	if (task?.ok !== true || result.status !== 0 || result.truncated)
		throw new CheckError("STAGE_CRASHED");
	return task.value;
}

/** Runs containers on the local daemon, with an empty Docker configuration and no credentials. */
export class Docker {
	readonly #execute: Execute;
	readonly #run: string;
	readonly #user: string;
	readonly #env: Record<string, string>;
	readonly #signal: AbortSignal;

	private constructor(
		execute: Execute,
		run: string,
		user: string,
		env: Record<string, string>,
		signal: AbortSignal,
	) {
		this.#execute = execute;
		this.#run = run;
		this.#user = user;
		this.#env = env;
		this.#signal = signal;
	}

	static async open(options: {
		execute: Execute;
		run: string;
		user: string;
		hostEnv: Record<string, string | undefined>;
		configDirectory: string;
		signal: AbortSignal;
	}): Promise<Docker> {
		const { execute, hostEnv, signal } = options;
		const read = async (args: string[], env: Record<string, string>) => {
			let result: ChildResult;
			try {
				result = await execute("docker", args, {
					env,
					timeoutMs: 15_000,
					maxOutputBytes: 64 * 1024,
					signal,
				});
			} catch (error) {
				if (signal.aborted) throw error;
				throw new CheckError("DOCKER_UNAVAILABLE");
			}
			if (result.status !== 0) throw new CheckError("DOCKER_UNAVAILABLE");
			return result.stdout.trim();
		};
		// The caller's settings only choose the daemon. After that, none of them are used.
		const selection = Object.fromEntries(
			["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"].flatMap((key) =>
				hostEnv[key] === undefined ? [] : [[key, hostEnv[key]]],
			),
		);
		const host = await read(
			["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
			selection,
		);
		// Bind mounts need a local daemon, and a remote one could need credentials.
		if (!/^unix:\/\/\/\S+$/.test(host)) throw new CheckError("DOCKER_UNAVAILABLE");
		const env = {
			PATH: hostEnv.PATH ?? "",
			HOME: options.configDirectory,
			DOCKER_CONFIG: options.configDirectory,
			DOCKER_HOST: host,
		};
		if ((await read(["version", "--format", "{{.Server.Os}}"], env)) !== "linux")
			throw new CheckError("DOCKER_UNAVAILABLE");
		return new Docker(execute, options.run, options.user, env, signal);
	}

	#docker(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<ChildResult> {
		return this.#execute("docker", args, {
			env: this.#env,
			timeoutMs,
			// As large as a lock may be. The evidence for a package is shorter than its lock entry.
			maxOutputBytes: 8 * 1024 * 1024,
			...(signal ? { signal } : {}),
		});
	}

	async pull(timeoutMs: number, image = NODE_IMAGE): Promise<void> {
		const present = ["image", "inspect", "--format", "{{.Id}}", image];
		if ((await this.#docker(present, 15_000, this.#signal)).status === 0) return;
		for (let attempt = 0; attempt < 2; attempt++) {
			const args = ["pull", "--quiet", image];
			if ((await this.#docker(args, timeoutMs, this.#signal)).status === 0) return;
		}
		throw new CheckError("IMAGE_UNAVAILABLE");
	}

	async stage(stage: Stage): Promise<unknown> {
		const args = runArguments(this.#run, this.#user, stage);
		const result = await this.#docker(args, stage.timeoutMs, this.#signal);
		if (result.timedOut || result.truncated) {
			// The CLI was killed. Stop this stage now, even if other consumers are still busy.
			// Final cleanup checks the whole run again if removal races --rm or fails.
			const name = containerName(this.#run, stage.id);
			await this.#docker(["rm", "--force", "--volumes", name], 30_000).catch(() => {});
		}
		return readTaskResult(result);
	}

	/** Removes the containers of this run only. Killing the client does not stop a container. */
	async cleanup(): Promise<void> {
		const filter = `label=${LABEL}=${this.#run}`;
		const list = () =>
			this.#docker(["ps", "--all", "--quiet", "--no-trunc", "--filter", filter], 15_000);
		const listed = await list();
		const ids = listed.stdout.split("\n").filter((id) => /^[0-9a-f]{64}$/.test(id));
		if (listed.status === 0 && ids.length === 0) return;
		if (ids.length > 0) await this.#docker(["rm", "--force", "--volumes", ...ids], 30_000);
		const left = await list();
		if (left.status !== 0 || left.stdout.trim() !== "") throw new CheckError("CLEANUP_FAILED");
	}
}
