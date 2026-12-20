import { AsyncLocalStorage } from "node:async_hooks";

import {
	approval,
	type Hold,
	type Request,
	type RolebookLifecycleHooks,
	type RolebookLifecycleContext,
	type RolebookLifecycleResult,
} from "./membership-lifecycle-authority.js";
import { lifecycleTable, operationTable } from "./membership-lifecycle-schema.js";
import { participants } from "./membership-reconciliation-history.js";
import type { Mandate } from "./membership-reconciliation-intent.js";
import {
	decimal,
	digest,
	max,
	one,
	opaque,
	requireFact,
	table,
	type Seal,
	type Session,
} from "./membership-reconciliation-layout.js";

import { barrier, evidence, profile, verifyDeployment } from "./membership-reconciliation-plan.js";
import { withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import type { ReconciliationMandate } from "./tenancy-contract.js";

type Approval = Awaited<ReturnType<typeof approval>>;
export type LifecycleTicket = Readonly<{
	phase: "lifecycle";
	request: Request;
	hooks: RolebookLifecycleHooks;
	authorize(): void;
	pin(fingerprint: string): void;
	remainingMs(): number;
}>;
type Readmission = Readonly<{
	ctx: RolebookLifecycleContext;
	hooks: RolebookLifecycleHooks;
	mandate: ReconciliationMandate;
	approved: Approval;
	jobProof: string;
}>;
export type LifecyclePlan = Readonly<{
	status: "blocked";
	result: RolebookLifecycleResult;
	ctx: RolebookLifecycleContext;
	readmission?: Readmission;
}>;
const scope = "tenant_id=? AND subject_id=?";
const readmissions = new AsyncLocalStorage<Readmission>();
export function withReadmission<T>(plan: Readmission, run: () => Promise<T>) {
	return readmissions.run(plan, run);
}
async function history(s: Session, r: Request) {
	const target = lifecycleTable(s.pg);
	const args = [r.tenantId, r.subjectId];
	const fields = s.textColumns(
		["operation_id", "action", "actor", "proof", "fingerprint"],
		["hold_id", "reason"],
	);
	const [last] = await fields.query(
		`SELECT ${fields.sql},CAST(epoch AS text) AS n,CAST(actor_generation AS text) AS g FROM ${target} WHERE ${scope} ORDER BY epoch DESC LIMIT 1`,
		args,
	);
	// Reservations can advance the epoch before external invalidation. An older
	// attempt must stay fenced even if the replacement never reaches start.
	const [latest] = await s.q(
		`SELECT CAST(epoch AS text) AS n,approval_key FROM ${operationTable(s.pg)} WHERE ${scope} ORDER BY epoch DESC LIMIT 1`,
		args,
	);
	const eventEpoch = last ? decimal(last.n) : 0n;
	const reservedEpoch = latest ? decimal(latest.n, true) : 0n;
	const epoch = reservedEpoch > eventEpoch ? reservedEpoch : eventEpoch;
	const replay = eventEpoch === epoch && last?.operation_id === r.operationId;
	const holds = new Map<string, Hold>();
	// Rebuild the pre-operation snapshot on replay. Keep the original suspension
	// and only the latest clearance per hold, regardless of the number of renewals.
	const through = replay ? epoch - 1n : epoch;
	const cycle = await fields.query(
		`SELECT ${fields.sql},CAST(actor_generation AS text) AS g FROM ${target}
 WHERE ${scope} AND epoch IN (
   SELECT MAX(epoch) FROM ${target} WHERE ${scope} AND epoch<=?
   AND epoch>COALESCE((SELECT MAX(epoch) FROM ${target} WHERE ${scope} AND epoch<=?
     AND action IN ('resume','readmit')),0)
   GROUP BY action,hold_id
 ) ORDER BY epoch LIMIT 513`,
		[...args, ...args, String(through), ...args, String(through)],
	);
	requireFact(cycle.length <= 512, "exhausted");
	for (const row of cycle) {
		opaque(row.hold_id);
		opaque(row.reason);
		opaque(row.actor);
		opaque(row.proof);
		const prior = holds.get(row.hold_id);
		if (row.action === "suspend") {
			requireFact(!prior);
			holds.set(
				row.hold_id,
				Object.freeze({
					holdId: row.hold_id,
					reason: row.reason,
					clearedBy: null,
					generation: null,
					proof: null,
				}),
			);
		} else {
			requireFact(
				row.action === "clearHold" && prior && prior.reason === row.reason && !prior.clearedBy,
			);
			holds.set(
				row.hold_id,
				Object.freeze({
					...prior,
					clearedBy: row.actor,
					generation: decimal(row.g),
					proof: row.proof,
				}),
			);
		}
	}
	if (!replay)
		requireFact(
			!(await s.q(`SELECT 1 FROM ${target} WHERE operation_id=?`, [r.operationId])).length,
			"conflict",
		);
	return {
		epoch: through,
		current: reservedEpoch === epoch ? latest : undefined,
		holds: Object.freeze([...holds.values()]),
		prior: replay ? last : undefined,
	};
}
async function append(s: Session, ctx: RolebookLifecycleContext, a: Approval) {
	requireFact(ctx.epoch < max, "exhausted");
	one(
		await s.q(
			`INSERT INTO ${lifecycleTable(s.pg)} VALUES (?,?,?,?,?,NULLIF(?,''),NULLIF(?,''),?,?,?,?,${s.now}) ON CONFLICT DO NOTHING RETURNING 1`,
			[
				ctx.tenantId,
				ctx.subjectId,
				String(ctx.epoch + 1n),
				ctx.operationId,
				ctx.action,
				"holdId" in ctx ? ctx.holdId : "",
				"reason" in ctx ? ctx.reason : "",
				a.actor,
				String(a.actorGeneration),
				a.proof,
				a.fingerprint,
			],
		),
		"conflict",
	);
}
async function unowned(s: Session, r: Request) {
	for (const f of s.c.catalog.families)
		requireFact(
			!(
				await s.q(
					`SELECT 1 FROM ${table(f.sharing.owner)} WHERE tenant_id=? AND subject_type='user' AND subject_id=? LIMIT 1`,
					[r.tenantId, r.subjectId],
				)
			).length,
			"owned",
		);
}
async function verifyClears(
	s: Session,
	ctx: RolebookLifecycleContext,
	hooks: RolebookLifecycleHooks,
) {
	for (const hold of ctx.holds) {
		requireFact(hold.clearedBy && hold.generation && hold.proof, "conflict");
		const check = await approval(
			hooks,
			Object.freeze({ ...ctx, action: "clearHold", holdId: hold.holdId, reason: hold.reason }),
		);
		requireFact(
			check.actor === hold.clearedBy &&
				check.actorGeneration === hold.generation &&
				check.proof === hold.proof,
			"authorization_required",
		);
		await participants(s, { ...ctx, ...check }, false);
	}
}
async function execute(s: Session, seal: Seal, t: LifecycleTicket): Promise<LifecyclePlan> {
	const { request: r, hooks } = t;
	const { tenantId, subjectId, action } = r;
	if (s.pg)
		requireFact(
			one(
				await s.q(
					"SELECT pg_catalog.has_table_privilege(?, 'INSERT') AND pg_catalog.has_table_privilege(?, 'UPDATE') AS allowed",
					[s.rec.job, s.rec.job],
				),
			).allowed === true,
			"authorization_required",
		);
	await profile(s);
	await barrier(s, tenantId, true);
	await verifyDeployment(s, seal);
	const fields = s.textColumns(["state"], ["membership_incarnation", "user_incarnation"]);
	const args = [s.c.deploymentId, tenantId, subjectId];
	const where = `deployment_id=? AND ${scope} AND subject_type='user'`;
	const b = one(
		await fields.query(
			`SELECT ${fields.sql},CAST(generation AS text) AS g FROM ${s.c.ledger.bindings.sql} WHERE ${where} LIMIT 2`,
			args,
		),
	);
	const live = await evidence(s, tenantId, subjectId);
	const { epoch: base, holds, prior, current } = await history(s, r);
	const op = operationTable(s.pg);
	const reservation = await s.q(`SELECT fingerprint,job_id FROM ${op} WHERE operation_id=?`, [
		r.operationId,
	]);
	// A lost finish response may be replayed only against its exact successor.
	const completed = prior?.action === "readmit" && action === "readmit";
	const previous = completed
		? one(
				await s.q(
					`SELECT old_m,old_u,CAST(old_generation AS text) AS g FROM ${s.rec.job} WHERE ${scope} AND operation_id=(SELECT job_id FROM ${op} WHERE operation_id=? AND fingerprint=?) AND state='rebound' AND revision=2`,
					[tenantId, subjectId, r.operationId, String(prior.fingerprint)],
				),
				"conflict",
			)
		: b;
	const renewing = action === "readmit" && !reservation.length && !!current;
	const epoch = renewing ? base + 1n : base;
	requireFact(epoch < max || action !== "readmit", "exhausted");
	const ctx = Object.freeze({
		...r,
		deploymentId: s.c.deploymentId,
		restoreEpoch: seal.epoch,
		epoch,
		holds,
		expectedGeneration: decimal(previous.g),
		oldM: (completed ? previous.old_m : b.membership_incarnation) as string | null,
		oldU: (completed ? previous.old_u : b.user_incarnation) as string | null,
		nextM: live?.m ?? null,
		nextU: live?.u ?? null,
	});
	const a = await approval(hooks, ctx);
	t.pin(a.fingerprint);
	const { target: v, revision } = await participants(s, { ...ctx, ...a }, true, a.suspensionOnly);
	requireFact(
		v.g === ctx.expectedGeneration + (completed ? 1n : 0n) &&
			v.m === (completed ? ctx.nextM : ctx.oldM) &&
			v.u === (completed ? ctx.nextU : ctx.oldU) &&
			v.state === b.state &&
			v.live?.m === live?.m &&
			v.live?.u === live?.u,
		"conflict",
	);
	// Reserve the caller key before attempting any external effect, including invalidation.
	const jobs = await s.q(
		`SELECT operation_id,proof,origin,next_m,next_u FROM ${s.rec.job} WHERE ${scope} AND state='pending' LIMIT 2`,
		[tenantId, subjectId],
	);
	const pending = jobs.length ? one(jobs) : undefined;
	const sameProposal = pending && pending.next_m === live?.m && pending.next_u === live?.u;
	const approvalKey = digest("readmission-approval", [
		a.actor,
		String(a.actorGeneration),
		a.proof,
		ctx.nextM,
		ctx.nextU,
	]);
	if (pending && renewing) requireFact(current.approval_key !== approvalKey, "conflict");
	const jobId =
		action === "readmit"
			? completed
				? reservation[0]?.job_id
				: sameProposal
					? pending.operation_id
					: r.operationId
			: r.operationId;
	opaque(jobId);
	if (!reservation.length && jobId !== r.operationId)
		requireFact(
			!(await s.q(`SELECT 1 FROM ${op} WHERE job_id=? AND epoch=?`, [jobId, String(epoch)])).length,
			"conflict",
		);
	if (reservation.length)
		requireFact(
			one(reservation).fingerprint === a.fingerprint && reservation[0]?.job_id === jobId,
			"conflict",
		);
	else {
		requireFact(!prior, "conflict");
		one(
			await s.q(`INSERT INTO ${op} VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING 1`, [
				r.operationId,
				a.fingerprint,
				jobId,
				String(epoch),
				tenantId,
				subjectId,
				approvalKey,
			]),
			"conflict",
		);
	}
	if (action === "resume" || action === "readmit") await verifyClears(s, ctx, hooks);
	if (prior) {
		if (completed) requireFact(a.sessionsInvalidated, "authorization_required");
		requireFact(
			prior.fingerprint === a.fingerprint &&
				prior.action === action &&
				(action === "resume" || completed
					? v.state === "active"
					: v.state === "suspended" || (pending && v.state === "reconciling")),
			"conflict",
		);
		return { status: "blocked", ctx, result: { status: "already_applied" } };
	}

	if (action === "readmit") {
		requireFact(
			live &&
				(s.c.source.mode === "single"
					? live.u !== null && live.u !== v.u
					: live.m !== null && live.m !== v.m),
			"conflict",
		);
		requireFact(
			pending
				? v.state === "reconciling" && String(pending.proof).startsWith("readmit.")
				: ["active", "suspended", "retired"].includes(String(v.state)),
			"conflict",
		);
		// Retain cleanup for a new approver. A changed successor needs its own
		// job, but the prior job must still be a reserved lifecycle operation.
		const jobProof = sameProposal ? pending.proof : a.fingerprint;
		opaque(jobProof);
		if (pending)
			one(
				await s.q(
					`SELECT 1 FROM ${op} WHERE operation_id=? AND job_id=? AND fingerprint=? AND epoch<=?`,
					[
						String(pending.operation_id),
						String(pending.operation_id),
						String(pending.proof),
						String(epoch),
					],
				),
				"conflict",
			);
		await unowned(s, r);
		requireFact(
			(await approval(hooks, ctx)).fingerprint === a.fingerprint,
			"authorization_required",
		);
		const mandate: ReconciliationMandate = Object.freeze({
			tenantId,
			subjectId,
			operationId: jobId,
			expectedGeneration: v.g,
			intent: v.state === "retired" || pending?.origin === "retired" ? "rejoin" : "replace",
			oldM: v.m,
			oldU: v.u,
			nextM: live.m,
			nextU: live.u,
			actor: a.actor,
			actorGeneration: a.actorGeneration,
			proof: a.fingerprint,
			permanent: true,
			sessionsInvalidated: true,
		});
		return {
			status: "blocked",
			ctx,
			result: { status: "blocked" },
			readmission: { ctx, hooks, mandate, approved: a, jobProof },
		};
	}
	const cleaning = pending && v.state === "reconciling";
	requireFact(cleaning || !pending, "conflict");
	requireFact(v.head.state === "active" || v.head.state === "frozen", "conflict");
	if (action === "suspend") {
		requireFact(
			(cleaning || v.state === "active" || v.state === "suspended") &&
				holds.length < 256 &&
				"holdId" in r &&
				!holds.some((h) => h.holdId === r.holdId),
			"conflict",
		);
	} else {
		requireFact((cleaning || v.state === "suspended") && holds.length, "conflict");
		if (action === "clearHold") {
			requireFact("holdId" in r, "conflict");
			const hold = holds.find((h) => h.holdId === r.holdId);
			requireFact(hold && hold.reason === r.reason, "conflict");
			// A replacement is an independent approval of this exact hold and epoch.
			// An unchanged attestation is only replayable under its original operation.
			requireFact(
				hold.clearedBy !== a.actor ||
					hold.generation !== a.actorGeneration ||
					hold.proof !== a.proof,
				"conflict",
			);
		} else
			requireFact(
				!cleaning &&
					v.head.state === "active" &&
					v.head.current_u === v.u &&
					live &&
					live.m === v.m &&
					live.u === v.u,
				"conflict",
			);
	}
	if (action === "suspend" && "holdId" in r)
		requireFact(
			!(
				await s.q(`SELECT 1 FROM ${lifecycleTable(s.pg)} WHERE ${scope} AND hold_id=? LIMIT 1`, [
					tenantId,
					subjectId,
					r.holdId,
				])
			).length,
			"conflict",
		);
	const state = cleaning ? "reconciling" : action === "resume" ? "active" : "suspended";
	one(
		await s.q(
			`UPDATE ${s.c.ledger.bindings.sql} SET state=? WHERE ${where} AND generation=? AND state=? RETURNING 1`,
			[state, ...args, String(v.g), String(v.state)],
		),
		"conflict",
	);
	one(
		await s.q(
			`UPDATE ${s.rec.tenant_counter} SET revision=revision+1 WHERE tenant_id=? AND revision=? RETURNING 1`,
			[tenantId, String(revision)],
		),
		"conflict",
	);
	await append(s, ctx, a);
	if (action === "resume") await verifyClears(s, ctx, hooks);
	requireFact((await approval(hooks, ctx)).fingerprint === a.fingerprint, "authorization_required");
	return {
		status: "blocked",
		ctx,
		result: {
			status: action === "resume" ? "resumed" : action === "suspend" ? "suspended" : "cleared",
		},
	};
}
export function planLifecycle(s: Session, seal: Seal, t: LifecycleTicket) {
	return withPinnedSearchPath(s, () => execute(s, seal, t), true);
}

/** Scope the trusted recheck to the exact in-flight reconciliation. No command field can enable it. */
export async function checkReadmission(s: Session, m: Mandate, publish = false) {
	const plan = readmissions.getStore();
	if (!plan) return false;
	const { ctx, hooks, approved } = plan;
	requireFact(
		ctx.deploymentId === s.c.deploymentId &&
			m.operationId === plan.mandate.operationId &&
			m.subjectId === ctx.subjectId &&
			m.tenantId === ctx.tenantId &&
			m.proof === approved.fingerprint,
		"conflict",
	);
	const h = await history(s, ctx);
	requireFact(!h.prior && h.epoch === ctx.epoch, "conflict");
	await unowned(s, ctx);
	await verifyClears(s, ctx, hooks);
	const a = await approval(hooks, ctx);
	requireFact(
		a.sessionsInvalidated && a.fingerprint === approved.fingerprint,
		"authorization_required",
	);
	if (publish) await append(s, ctx, a);
	return plan.jobProof;
}
