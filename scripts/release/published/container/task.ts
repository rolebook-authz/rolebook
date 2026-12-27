import { readFileSync } from "node:fs";
import type { Reason } from "../reasons.ts";

export type Target = { name: string; version: string; integrity: string };
export type Request = {
	node: string;
	npm: string;
	targets: Target[];
	timeouts: { install: number; smoke: number };
	programs: { id: string; file: string }[];
	/** The locations the offline install must reproduce. Empty until acquisition has proved them. */
	installed: string[];
};
/** What acquisition proved: signed integrity, who built the targets, and what npm installed. */
export type Acquired = {
	signed: Target[];
	packages: (Target & { sourceCommit: string })[];
	installed: string[];
};
export type TaskResult =
	| { ok: true; value: unknown }
	| { ok: false; reason: Reason; subject?: string };

/** A check that did not pass. The message is the reason code, so no child output can leak. */
export class CheckError extends Error {
	readonly reason: Reason;
	readonly subject: string | undefined;
	constructor(reason: Reason, subject?: string) {
		super(reason);
		this.reason = reason;
		this.subject = subject;
	}
}

export function readRequest(path = "/inputs/request.json"): Request {
	return JSON.parse(readFileSync(path, "utf8")) as Request;
}

export function assertNode(expected: string, actual = process.version): void {
	if (actual !== `v${expected}`) throw new CheckError("TOOL_VERSION_MISMATCH");
}

/** Runs one container stage and prints its result as the only line on stdout. */
export async function runTask(task: () => Promise<unknown>): Promise<void> {
	let result: TaskResult;
	try {
		result = { ok: true, value: await task() };
	} catch (error) {
		result =
			error instanceof CheckError
				? {
						ok: false,
						reason: error.reason,
						...(error.subject === undefined ? {} : { subject: error.subject }),
					}
				: { ok: false, reason: "STAGE_CRASHED" };
	}
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
