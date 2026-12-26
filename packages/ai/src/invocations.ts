import type { RunAttemptHandle, RunUpdate } from "@rolebook/sharing/agent-runs";

/** One tool call of one agent run. */
export interface ToolInvocationKey {
	readonly tenantId: string;
	readonly runId: string;
	readonly toolCallId: string;
}

/** The exact change a tool call stands for. Every value is JSON. */
export interface ToolInvocation {
	readonly invocationId: string;
	/** Binds the tool, its input, the user, the run and `update` together. */
	readonly digest: string;
	readonly update: RunUpdate;
	/** True from just before the first commit attempt. */
	readonly attempted: boolean;
	readonly attemptHandle?: RunAttemptHandle;
}

/**
 * Durable storage for edit tool calls. Commit each write before it resolves, in its own
 * transaction: the record must survive a crash during the edit.
 */
export interface ToolInvocationStore {
	load(key: ToolInvocationKey): Promise<ToolInvocation | undefined>;
	/** Inserts the invocation if the key is free. Returns the stored one either way. */
	reserve(key: ToolInvocationKey, invocation: ToolInvocation): Promise<ToolInvocation>;
	/** Sets `attempted`, and `attemptHandle` when given. Rejects when the key is absent. */
	markAttempted(key: ToolInvocationKey, attemptHandle?: RunAttemptHandle): Promise<void>;
}

/** An in-process store for tests and demos. It loses every record when the process ends. */
export function createMemoryInvocationStore(): ToolInvocationStore {
	const rows = new Map<string, ToolInvocation>();
	const id = (key: ToolInvocationKey) => JSON.stringify([key.tenantId, key.runId, key.toolCallId]);
	return {
		async load(key) {
			return rows.get(id(key));
		},
		async reserve(key, invocation) {
			const stored = rows.get(id(key)) ?? invocation;
			rows.set(id(key), stored);
			return stored;
		},
		async markAttempted(key, attemptHandle) {
			const stored = rows.get(id(key));
			if (!stored) throw new Error("Unknown tool invocation");
			rows.set(id(key), {
				...stored,
				attempted: true,
				...(attemptHandle === undefined ? {} : { attemptHandle }),
			});
		},
	};
}
