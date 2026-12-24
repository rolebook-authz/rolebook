import type { CapturedBinding } from "./membership-binding-config.js";
import type { Row } from "./membership-evidence.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import {
	cancelPendingRejoin,
	type CancelRejoinTicket,
	checkReadmission,
	planLifecycle,
	type LifecycleTicket,
} from "./membership-lifecycle-plan.js";
import { block, inspectJob, publish } from "./membership-reconciliation-history.js";
import type { Mandate, Phase } from "./membership-reconciliation-intent.js";
import { discover, type Work } from "./membership-reconciliation-inventory.js";
import {
	requireFact,
	session,
	type Seal,
	type Session,
} from "./membership-reconciliation-layout.js";
import { barrier, profile, verifyDeployment } from "./membership-reconciliation-plan.js";
import { withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import type { ReconcileRequest, ReconcileResult } from "./membership-reconciliation.js";

export interface Writer {
	query(text: string, values: readonly string[]): Promise<{ readonly rows: readonly Row[] }>;
}

/** One captured, authenticated reconciliation phase. Survives every retry of its transaction. */
export type PhaseTicket =
	| CancelRejoinTicket
	| LifecycleTicket
	| Readonly<{
			phase: Phase;
			request: ReconcileRequest;
			mandate: Mandate;
			/** Re-authenticates against the issuer. Throws a Refusal. */
			authorize(): void;
			remainingMs(): number;
	  }>;

/**
 * Authorize and check the deadline around every statement: a spent budget refuses `busy` and the
 * transaction rolls back. Before a metadata statement on
 * PostgreSQL, refresh both local bounds, including on a serialization retry. `run` is the
 * guarded driver behind `s`, for a second session in the same transaction.
 */
export function checked(
	c: CapturedBinding,
	tx: Writer,
	t: Pick<PhaseTicket, "authorize" | "remainingMs">,
	metadata = false,
): Readonly<{ s: Session; run: InspectionQuery }> {
	const run: InspectionQuery = async (text, values) => {
		t.authorize();
		if (metadata && c.dialect === "postgres") {
			for (const setting of ["lock_timeout", "statement_timeout"]) {
				const ms = t.remainingMs();
				requireFact(ms > 0, "busy");
				await tx.query(`SET LOCAL ${setting} = '${ms}ms'`, []);
				t.authorize();
			}
		}
		requireFact(t.remainingMs() > 0, "busy");
		const result = await tx.query(text, values);
		t.authorize();
		requireFact(t.remainingMs() > 0, "busy");
		return result.rows;
	};
	return Object.freeze({ s: session(c, run), run });
}

/**
 * The one planning body of start, step and finish, whichever transaction owner runs it:
 * profile, barrier, deployment, job, then block, discover or discover-then-publish.
 */
export async function planPhase(
	c: CapturedBinding,
	seal: Seal,
	t: PhaseTicket,
	tx: Writer,
): Promise<ReconcileResult | Work> {
	const { s } = checked(c, tx, t, true);
	const complete = <T>(value: T): T => {
		t.authorize();
		requireFact(t.remainingMs() > 0, "busy");
		return value;
	};
	if (t.phase === "lifecycle") return complete(await planLifecycle(s, seal, t));
	if (t.phase === "cancelRejoin") return complete(await cancelPendingRejoin(s, seal, t));
	const { phase, mandate: m } = t;
	return complete(
		await withPinnedSearchPath<ReconcileResult | Work>(
			s,
			async () => {
				await profile(s);
				await barrier(s, t.request.tenantId, phase !== "step");
				await verifyDeployment(s, seal);
				const readmission = await checkReadmission(s, m);
				const job = await inspectJob(s, m, phase, readmission);
				if (job.done) return { status: "already_applied" };
				if (phase === "start") {
					await block(s, m, job);
					await checkReadmission(s, m);
					return { status: "blocked" };
				}
				const work = await discover(s, m);
				if (phase === "step") return work ?? { status: "blocked" };
				requireFact(!work, "conflict");
				const status = await publish(s, m, job);
				await checkReadmission(s, m, true);
				return { status };
			},
			true,
		),
	);
}
