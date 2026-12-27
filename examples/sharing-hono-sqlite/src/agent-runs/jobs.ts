/**
 * Jobs: a signed-in owner gives one agent one task, on the pages of one folder.
 *
 * The application authenticates a run, not Rolebook. `startRun` creates a random credential, stores
 * only its digest beside the run it was issued for, and returns it once. `verifyRun` turns a
 * presented credential back into that stored run. Nothing the agent sends besides the credential
 * decides which run, agent, owner or organization it acts for.
 */
import { hkdfSync, randomBytes } from "node:crypto";
import type { TenantContext } from "@rolebook/sharing";
import {
	type ImmediateSqliteTransaction,
	type MutationReceipt,
	type ParameterizedSqliteExecutor,
	withImmediateRetry,
} from "@rolebook/sharing-sqlite";
import {
	type AgentRunBinding,
	AgentRunBindingConflictError,
	type AgentRunRef,
	type AgentRuns,
	type TaskMandate,
	type VerifiedRun,
} from "@rolebook/sharing/agent-runs";

const RUN_MS = 20 * 60_000;
export const MAX_RUN_MS = 30 * 60_000;

/**
 * The one-way digest a credential is stored and looked up by. HKDF is fast, which suits a random
 * 256-bit credential (`randomBytes(32)`) that nobody can guess. Never use it for a password a person
 * chose: that needs a slow, salted password hash.
 */
export const secretDigest = (secret: string) =>
	Buffer.from(
		hkdfSync("sha256", secret, "rolebook-example-sharing-hono-sqlite", "credential-digest", 32),
	).toString("hex");

const JOB = `SELECT owner_id, mandate, cancelled_at, run_id, audience, restore_epoch
	FROM agent_job WHERE organization_id = ? AND id = ?`;

/** Saves the run in the job, inside the transaction that starts it. A job has one run for good. */
export async function recordBinding(
	tx: ImmediateSqliteTransaction,
	{ owner, idempotencyKey: jobId, run }: AgentRunBinding,
) {
	const [job] = (await tx.query(JOB, [owner.tenantId, jobId])).rows;
	if (job === undefined || job.owner_id !== owner.actor.id)
		throw new AgentRunBindingConflictError();
	if (job.run_id !== null) {
		// A repeated start of the job's own run succeeds, even after a cancellation.
		if (
			job.run_id === run.runId &&
			job.audience === run.audience &&
			job.restore_epoch === run.restoreEpoch
		)
			return;
		throw new AgentRunBindingConflictError();
	}
	if (job.cancelled_at !== null) throw new AgentRunBindingConflictError();
	await tx.query(
		"UPDATE agent_job SET run_id = ?, audience = ?, restore_epoch = ? WHERE organization_id = ? AND id = ?",
		[run.runId, run.audience, run.restoreEpoch, owner.tenantId, jobId],
	);
}

/** The run a credential was issued for, exactly as stored, or `undefined`. */
export async function verifyRun(
	executor: ParameterizedSqliteExecutor,
	credential: string,
): Promise<VerifiedRun | undefined> {
	const { rows } = await executor.query(
		"SELECT organization_id, mandate, run_id, audience, restore_epoch FROM agent_job WHERE credential_digest = ?",
		[secretDigest(credential)],
	);
	const [job] = rows;
	if (job === undefined) return undefined;
	const { agent } = JSON.parse(String(job.mandate)) as TaskMandate;
	return {
		tenantId: String(job.organization_id),
		audience: String(job.audience),
		runId: String(job.run_id),
		restoreEpoch: String(job.restore_epoch),
		agent,
	};
}

export type StartJobResult =
	| { readonly ok: true; readonly run: AgentRunRef; readonly credential: string }
	| {
			readonly ok: false;
			readonly code: "NOT_FOUND" | "CONFLICT" | "REFUSED" | "INVALID_REQUEST" | "UNAVAILABLE";
	  };

export function createJobs(
	executor: ParameterizedSqliteExecutor,
	runs: AgentRuns<string, MutationReceipt>,
) {
	return {
		/**
		 * Starts the job's run and issues its credential. Repeating it with the same `jobId` finds the
		 * same run and issues a new credential in place of the earlier one, whose response was lost.
		 */
		async startRun(
			owner: TenantContext,
			input: { readonly jobId: string; readonly agentId: string; readonly folderId: string },
		): Promise<StartJobResult> {
			const { tenantId, actor } = owner;
			// The mandate is saved once, before the first start: its expiry must not move on a retry.
			const saved = await withImmediateRetry(
				executor,
				async (tx): Promise<TaskMandate | "NOT_FOUND" | "CONFLICT"> => {
					const [job] = (await tx.query(JOB, [tenantId, input.jobId])).rows;
					if (job !== undefined) {
						const mandate = JSON.parse(String(job.mandate)) as TaskMandate;
						return job.owner_id === actor.id &&
							mandate.agent.id === input.agentId &&
							mandate.anchor.resource.id === input.folderId
							? mandate
							: "CONFLICT";
					}
					const [folder] = (
						await tx.query("SELECT incarnation FROM folder WHERE organization_id = ? AND id = ?", [
							tenantId,
							input.folderId,
						])
					).rows;
					if (folder === undefined) return "NOT_FOUND";
					const mandate: TaskMandate = {
						agent: { type: "agent", id: input.agentId },
						anchor: {
							resource: { type: "folder", id: input.folderId },
							incarnationId: String(folder.incarnation),
							appliesTo: "descendants",
						},
						operations: [
							{ profile: "check", permission: "page:read", fields: { resourceWide: true } },
							{
								profile: "managed.update",
								permission: "page:update",
								fields: { resourceWide: false, exact: ["title"] },
							},
						],
						expiresAt: Date.now() + RUN_MS,
						idempotencyKey: input.jobId,
					};
					await tx.query(
						"INSERT INTO agent_job (organization_id, id, owner_id, mandate) VALUES (?, ?, ?, ?)",
						[tenantId, input.jobId, actor.id, JSON.stringify(mandate)],
					);
					return mandate;
				},
			);
			if (typeof saved === "string") return { ok: false, code: saved };
			const started = await runs.start(owner, saved);
			if (!started.ok) return started;
			const credential = randomBytes(32).toString("base64url");
			// A replayed start succeeds for a cancelled job too, so the job is read again here.
			const published = await withImmediateRetry(executor, (tx) =>
				tx.query(
					"UPDATE agent_job SET credential_digest = ? WHERE organization_id = ? AND id = ? AND run_id = ? AND cancelled_at IS NULL RETURNING id",
					[secretDigest(credential), tenantId, input.jobId, started.run.runId],
				),
			);
			if (published.rows.length !== 1) return { ok: false, code: "CONFLICT" };
			return { ok: true, run: started.run, credential };
		},

		/** Cancels the job first and then stops its run, so no start can slip in between. */
		async stopRun(
			owner: TenantContext,
			jobId: string,
		): Promise<{
			readonly ok: boolean;
			readonly code: "APPLIED" | "NOT_FOUND" | "INVALID_REQUEST" | "REFUSED" | "UNAVAILABLE";
		}> {
			const { tenantId, actor } = owner;
			const job = await withImmediateRetry(executor, async (tx) => {
				await tx.query(
					"UPDATE agent_job SET cancelled_at = ? WHERE organization_id = ? AND id = ? AND owner_id = ? AND cancelled_at IS NULL",
					[new Date().toISOString(), tenantId, jobId, actor.id],
				);
				const [found] = (await tx.query(JOB, [tenantId, jobId])).rows;
				return found?.owner_id === actor.id ? found : undefined;
			});
			if (job === undefined) return { ok: false, code: "NOT_FOUND" };
			if (job.run_id === null) return { ok: true, code: "APPLIED" };
			return runs.stop(owner, {
				tenantId,
				audience: String(job.audience),
				runId: String(job.run_id),
				restoreEpoch: String(job.restore_epoch),
			});
		},
	};
}
