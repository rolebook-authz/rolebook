/**
 * The tools an agent framework calls. Every call verifies the run credential and binds the run
 * again, then `run.update()` decides and writes in one Rolebook transaction.
 *
 * A framework repeats a tool call when it loses the answer. The first call saves the exact update
 * under the run and `toolCallId` before applying it, so a repeated call applies it at most once.
 */
import { randomUUID } from "node:crypto";
import {
	type MutationReceipt,
	type ParameterizedSqliteExecutor,
	sharingTables,
	withImmediateRetry,
} from "@rolebook/sharing-sqlite";
import type {
	AgentRuns,
	BoundRun,
	RunAttemptHandle,
	RunRecovery,
	RunUpdate,
} from "@rolebook/sharing/agent-runs";
import { isJobActive, orUnavailable } from "./jobs.js";
import { pageDescriptor } from "./pages.js";

type Run = BoundRun<MutationReceipt>;

export interface RenamePage {
	/** The framework's ID of this tool call, the same when it repeats the call. */
	readonly toolCallId: string;
	readonly pageId: string;
	readonly title: string;
}

export type ToolResult =
	| { readonly ok: true; readonly status: "committed" | "replayed" }
	| {
			readonly ok: false;
			/**
			 * `REFUSED`: the job was cancelled, there is no authority now, or no such page. A cancelled job
			 * refuses even a repeat of a committed call, so `REFUSED` does not say whether an earlier call
			 * with this ID committed: `settle` the original `toolCallId` to check.
			 * `CONFLICT`: this tool call already stands for another update.
			 * `UNAVAILABLE`: the outcome is uncertain. Repeat the same call while the job is active, or
			 * `settle` it to give up on it. If it stays unavailable, for example because the page changed
			 * after the call was saved, `settle` it and make a new call once that answers `void`.
			 * `OUTCOME_VOID`: this call was settled and never applies.
			 */
			readonly code: "INVALID_REQUEST" | "REFUSED" | "CONFLICT" | "UNAVAILABLE" | "OUTCOME_VOID";
	  };

interface Invocation {
	readonly invocationId: string;
	readonly update: RunUpdate;
	readonly attemptHandle?: RunAttemptHandle;
}

const ATTEMPTS = 5;

export function createPageTools(
	executor: ParameterizedSqliteExecutor,
	runs: AgentRuns<string, MutationReceipt>,
	onInternalError: (error: unknown) => void,
) {
	const key = ({ run }: Run, toolCallId: string) => [run.tenantId, run.runId, toolCallId] as const;

	async function loadInvocation(run: Run, toolCallId: string): Promise<Invocation | undefined> {
		const { rows } = await executor.query(
			"SELECT invocation_id, page_update, attempt_handle FROM agent_invocation WHERE organization_id = ? AND run_id = ? AND tool_call_id = ?",
			key(run, toolCallId),
		);
		const [saved] = rows;
		if (saved === undefined) return undefined;
		return {
			invocationId: String(saved.invocation_id),
			update: JSON.parse(String(saved.page_update)) as RunUpdate,
			...(saved.attempt_handle !== null && {
				attemptHandle: String(saved.attempt_handle) as RunAttemptHandle,
			}),
		};
	}

	/** Builds the update from the page as it is now, and saves it unless this call already has one. */
	async function saveInvocation(run: Run, input: RenamePage): Promise<Invocation | undefined> {
		const { rows } = await executor.query(
			`SELECT page.version, owner.incarnation_id FROM page
				JOIN ${sharingTables(pageDescriptor).owner} AS owner
					ON owner.tenant_id = page.organization_id AND owner.resource_id = page.id
				WHERE page.organization_id = ? AND page.id = ?`,
			[run.run.tenantId, input.pageId],
		);
		const [page] = rows;
		if (page === undefined) return undefined;
		const update: RunUpdate = {
			resource: { type: "page", id: input.pageId },
			action: "update",
			incarnationId: String(page.incarnation_id),
			expectedVersion: String(page.version),
			postVersion: String(Number(page.version) + 1),
			patch: { title: input.title },
		};
		await withImmediateRetry(executor, (tx) =>
			tx.query(
				"INSERT INTO agent_invocation (organization_id, run_id, tool_call_id, invocation_id, page_update) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
				[...key(run, input.toolCallId), randomUUID(), JSON.stringify(update)],
			),
		);
		return loadInvocation(run, input.toolCallId);
	}

	const tools = {
		/** `rename_page`: change the title of one page in the run's folder. */
		async renamePage(credential: string, input: RenamePage): Promise<ToolResult> {
			const bound = await runs.bind(credential);
			if (!bound.ok) return bound;
			const { run } = bound;
			// `stopRun` cancels the job before it stops the run, so a cancelled job may still have a live
			// run. Checked here so that even a committed call is refused; `update` checks again as it writes.
			if (!(await isJobActive(executor, run.run))) return { ok: false, code: "REFUSED" };
			let invocation = await loadInvocation(run, input.toolCallId);
			if (invocation === undefined) {
				const resource = { type: "page", id: input.pageId };
				const decision = await run.check({ resource, permission: "page:read" });
				if (!decision.allowed) return { ok: false, code: decision.code };
				invocation = await saveInvocation(run, input);
			}
			if (invocation === undefined) return { ok: false, code: "REFUSED" };
			const { invocationId, update } = invocation;
			if (update.resource.id !== input.pageId || update.patch.title !== input.title)
				return { ok: false, code: "CONFLICT" };

			// SQLite has one writer. An update that finds it busy answers UNAVAILABLE and is not
			// retried by Rolebook. Repeating the same invocation is safe: it applies at most once.
			for (let attempt = 1; ; attempt += 1) {
				const result = await run.update(invocationId, update);
				if (result.attemptHandle !== undefined) {
					const handle = result.attemptHandle;
					await withImmediateRetry(executor, (tx) =>
						tx.query(
							"UPDATE agent_invocation SET attempt_handle = ? WHERE organization_id = ? AND run_id = ? AND tool_call_id = ?",
							[handle, ...key(run, input.toolCallId)],
						),
					);
				}
				if (result.ok) return { ok: true, status: result.status };
				if (result.code !== "UNAVAILABLE" || attempt === ATTEMPTS)
					return { ok: false, code: result.code };
				await Bun.sleep(attempt * 20 * (1 + Math.random()));
				if (!(await isJobActive(executor, run.run))) return { ok: false, code: "REFUSED" };
			}
		},

		/**
		 * Gives up on a tool call whose answer never arrived: `receipt` if it committed after all,
		 * otherwise `void`, after which it can never commit.
		 */
		async settle(credential: string, toolCallId: string): Promise<RunRecovery<MutationReceipt>> {
			const bound = await runs.bind(credential);
			if (!bound.ok) return { status: "unavailable" };
			const saved = await loadInvocation(bound.run, toolCallId);
			if (saved?.attemptHandle === undefined) return { status: "unavailable" };
			return bound.run.recover(saved.invocationId, saved.update, saved.attemptHandle);
		},
	};
	return {
		renamePage: orUnavailable(
			tools.renamePage,
			{ ok: false, code: "UNAVAILABLE" },
			onInternalError,
		),
		settle: orUnavailable(tools.settle, { status: "unavailable" }, onInternalError),
	};
}
