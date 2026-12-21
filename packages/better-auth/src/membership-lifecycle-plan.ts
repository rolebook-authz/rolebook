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
import { participants, settleHead } from "./membership-reconciliation-history.js";
import type { Mandate } from "./membership-reconciliation-intent.js";
import { discover } from "./membership-reconciliation-inventory.js";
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
	cancelRejoin: boolean;
}>;
export type CancelRejoinTicket = Readonly<{
	phase: "cancelRejoin";
	readmission: Readmission;
	authorize(): void;
	remainingMs(): number;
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
   AND action IN ('suspend','clearHold') GROUP BY action,hold_id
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
async function lockLifecycle(s: Session, seal: Seal, tenantId: string) {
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
}
async function execute(s: Session, seal: Seal, t: LifecycleTicket): Promise<LifecyclePlan> {
	const { request: r, hooks } = t;
	const { tenantId, subjectId, action } = r;
	await lockLifecycle(s, seal, tenantId);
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
	const reservation = await s.q(
		`SELECT fingerprint,job_id,approval_key FROM ${op} WHERE operation_id=?`,
		[r.operationId],
	);
	// A lost finish response may be replayed only against its exact successor.
	const retiring = action === "retire";
	const cleanup = retiring || action === "readmit";
	const completed = cleanup && prior?.action === action;
	const rebound = completed && !retiring;
	const previous = completed
		? one(
				await s.q(
					`SELECT old_m,old_u,CAST(old_generation AS text) AS g FROM ${s.rec.job} WHERE ${scope} AND operation_id=(SELECT job_id FROM ${op} WHERE operation_id=? AND fingerprint=?) AND revision=2 AND ${retiring ? "((intent='remove' AND state='retired') OR (origin='retired' AND intent='rejoin' AND state='superseded'))" : "state='rebound'"}`,
					[tenantId, subjectId, r.operationId, String(prior.fingerprint)],
				),
				"conflict",
			)
		: b;
	const renewing = cleanup && !reservation.length && !!current;
	const epoch = renewing ? base + 1n : base;
	requireFact(epoch < max || !cleanup, "exhausted");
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
	const {
		target: v,
		revision,
		departureKey,
	} = await participants(
		s,
		{ ...ctx, ...a },
		true,
		a.suspensionOnly,
		retiring
			? completed
				? { retiredReplay: reservation[0]?.approval_key }
				: "departure"
			: "normal",
	);
	requireFact(
		v.g === ctx.expectedGeneration + (rebound ? 1n : 0n) &&
			v.m === (rebound ? ctx.nextM : ctx.oldM) &&
			v.u === (rebound ? ctx.nextU : ctx.oldU) &&
			v.state === b.state &&
			v.live?.m === live?.m &&
			v.live?.u === live?.u,
		"conflict",
	);
	// Reserve the caller key before attempting any external effect, including invalidation.
	const jobs = await s.q(
		`SELECT operation_id,proof,origin,intent,next_m,next_u FROM ${s.rec.job} WHERE ${scope} AND state='pending' LIMIT 2`,
		[tenantId, subjectId],
	);
	const pending = jobs.length ? one(jobs) : undefined;
	const cancelling = retiring && pending?.origin === "retired";
	if (cancelling) requireFact(pending.intent === "rejoin", "conflict");
	const managed = pending && String(pending.proof).startsWith("readmit.");
	const sameProposal = managed && pending.next_m === ctx.nextM && pending.next_u === ctx.nextU;
	const approvalKey =
		departureKey ??
		digest("readmission-approval", [
			a.actor,
			String(a.actorGeneration),
			ctx.action,
			ctx.nextM,
			ctx.nextU,
		]);
	if (pending && renewing) requireFact(current.approval_key !== approvalKey, "conflict");
	const jobId = cleanup
		? completed
			? reservation[0]?.job_id
			: cancelling || sameProposal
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
			one(reservation).fingerprint === a.fingerprint &&
				reservation[0]?.job_id === jobId &&
				reservation[0]?.approval_key === approvalKey,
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
				(completed && retiring
					? v.state === "retired"
					: action === "resume" || rebound
						? v.state === "active"
						: v.state === "suspended" ||
							(action === "clearHold" && v.state === "retired") ||
							(pending && v.state === "reconciling")),
			"conflict",
		);
		return { status: "blocked", ctx, result: { status: "already_applied" } };
	}

	if (cleanup) {
		if (retiring)
			requireFact(
				!live &&
					v.state !== "retired" &&
					(!pending || pending.origin !== "retired" || pending.intent === "rejoin"),
				"conflict",
			);
		else
			requireFact(
				live &&
					(s.c.source.mode === "single"
						? live.u !== null && live.u !== v.u
						: live.m !== null && live.m !== v.m),
				"conflict",
			);
		requireFact(
			pending
				? v.state === "reconciling" && (managed || holds.length > 0)
				: ["active", "suspended", "retired"].includes(String(v.state)),
			"conflict",
		);
		// Retain cleanup for a new approver. A changed successor needs its own
		// job, but the prior job must still be a reserved lifecycle operation.
		const jobProof = cancelling || sameProposal ? pending.proof : a.fingerprint;
		opaque(jobProof);
		if (managed)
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
			intent: retiring
				? "remove"
				: v.state === "retired" || pending?.origin === "retired"
					? "rejoin"
					: "replace",
			oldM: v.m,
			oldU: v.u,
			nextM: ctx.nextM,
			nextU: ctx.nextU,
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
			readmission: { ctx, hooks, mandate, approved: a, jobProof, cancelRejoin: cancelling },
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
		requireFact(
			(cleaning || v.state === "suspended" || (action === "clearHold" && v.state === "retired")) &&
				holds.length,
			"conflict",
		);
		if (action === "clearHold") {
			requireFact("holdId" in r, "conflict");
			const hold = holds.find((h) => h.holdId === r.holdId);
			requireFact(hold && hold.reason === r.reason, "conflict");
			if (hold.clearedBy) {
				requireFact(hold.generation, "conflict");
				const previous = await participants(
					s,
					{ ...ctx, actor: hold.clearedBy, actorGeneration: hold.generation },
					false,
					false,
					"checkClearer",
				);
				requireFact(!previous.actorValid || a.priorClearanceRevoked, "conflict");
			}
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
	const state =
		v.state === "retired"
			? "retired"
			: cleaning
				? "reconciling"
				: action === "resume"
					? "active"
					: "suspended";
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

/** Restore the already retired generation without publishing a second retirement. */
export function cancelPendingRejoin(s: Session, seal: Seal, t: CancelRejoinTicket) {
	return withPinnedSearchPath(
		s,
		async () => {
			const { ctx, hooks, approved, mandate, jobProof } = t.readmission;
			const { tenantId, subjectId, operationId, oldM, oldU, expectedGeneration } = ctx;
			await lockLifecycle(s, seal, tenantId);
			const h = await history(s, ctx);
			requireFact(!h.prior && h.epoch === ctx.epoch, "conflict");
			await unowned(s, ctx);
			const a = await approval(hooks, ctx);
			requireFact(
				a.sessionsInvalidated && a.fingerprint === approved.fingerprint,
				"authorization_required",
			);
			const {
				target: v,
				revision,
				departureKey,
			} = await participants(s, { ...ctx, ...a }, true, false, "departure");
			requireFact(
				departureKey &&
					v.state === "reconciling" &&
					v.g === expectedGeneration &&
					v.m === oldM &&
					v.u === oldU,
				"conflict",
			);
			const ids = [tenantId, subjectId];
			one(
				await s.q(
					`SELECT 1 FROM ${operationTable(s.pg)} WHERE ${scope} AND operation_id=? AND job_id=? AND fingerprint=? AND approval_key=?`,
					[...ids, operationId, mandate.operationId, a.fingerprint, departureKey],
				),
				"conflict",
			);
			const generation = [...ids, String(expectedGeneration)];
			const tuple = [oldM ?? "", oldU ?? ""];
			const job = `${scope} AND old_generation=? AND origin='retired' AND intent='rejoin' AND operation_id=? AND proof=? AND COALESCE(old_m,'')=? AND COALESCE(old_u,'')=?`;
			const args = [...generation, mandate.operationId, jobProof, ...tuple];
			const pending = `${job} AND state='pending' AND revision=1`;
			one(await s.q(`SELECT 1 FROM ${s.rec.job} r WHERE ${pending} ${s.update}`, args), "conflict");
			one(
				await s.q(
					`SELECT 1 FROM ${s.rec.job} WHERE ${scope} AND old_generation=? AND intent='remove' AND state='retired' AND revision=2`,
					generation,
				),
				"conflict",
			);
			const verifyRetirement = async () =>
				one(
					await s.q(
						`SELECT 1 FROM ${s.rec.history} WHERE ${scope} AND generation=? AND phase='retire' AND COALESCE(tenure,'')=? AND COALESCE(account,'')=?`,
						[...generation, ...tuple],
					),
					"conflict",
				);
			await verifyRetirement();
			const work = await discover(s, { ...mandate, phase: "finish" });
			requireFact(!work, "conflict");
			one(
				await s.q(
					`UPDATE ${s.rec.job} SET state='superseded',revision=2 WHERE ${pending} RETURNING 1`,
					args,
				),
				"conflict",
			);
			const binding = `deployment_id=? AND ${scope} AND subject_type='user' AND mode=? AND generation=? AND COALESCE(membership_incarnation,'')=? AND COALESCE(user_incarnation,'')=?`;
			const bindingArgs = [
				s.c.deploymentId,
				...ids,
				s.c.source.mode,
				String(expectedGeneration),
				...tuple,
			];
			one(
				await s.q(
					`UPDATE ${s.c.ledger.bindings.sql} SET state='retired' WHERE ${binding} AND state='reconciling' RETURNING 1`,
					bindingArgs,
				),
				"conflict",
			);
			const next = String(revision + 1n);
			requireFact(
				one(
					await s.q(
						`UPDATE ${s.rec.tenant_counter} SET revision=revision+1 WHERE tenant_id=? AND revision=? RETURNING CAST(revision AS text) AS n`,
						[tenantId, String(revision)],
					),
					"conflict",
				).n === next,
				"conflict",
			);
			await settleHead(s, subjectId, v.head);
			await append(s, ctx, a);
			one(
				await s.q(
					`SELECT 1 FROM ${s.c.ledger.bindings.sql} WHERE ${binding} AND state='retired'`,
					bindingArgs,
				),
				"conflict",
			);
			one(
				await s.q(
					`SELECT 1 FROM ${s.rec.job} WHERE ${job} AND state='superseded' AND revision=2`,
					args,
				),
				"conflict",
			);
			one(
				await s.q(`SELECT 1 FROM ${s.rec.tenant_counter} WHERE tenant_id=? AND revision=?`, [
					tenantId,
					next,
				]),
				"conflict",
			);
			await verifyRetirement();
			const final = await approval(hooks, ctx);
			requireFact(
				final.sessionsInvalidated && final.fingerprint === approved.fingerprint,
				"authorization_required",
			);
			return { status: "retired" } as const;
		},
		true,
	);
}

/** Scope the trusted recheck to the exact in-flight reconciliation. No command field can enable it. */
export async function checkReadmission(s: Session, m: Mandate, publish = false) {
	const plan = readmissions.getStore();
	if (!plan) {
		// Standalone reconciliation predates lifecycle installation. Once installed,
		// only authorized lifecycle recovery can end a suspension or retirement.
		if (m.intent !== "remove" && m.phase !== "step") {
			const target = lifecycleTable(s.pg);
			const installed = await s.q(
				s.pg
					? "SELECT 1 WHERE pg_catalog.to_regclass(?) IS NOT NULL"
					: "SELECT 1 FROM main.sqlite_schema WHERE name=?",
				[s.pg ? target : "rblm_rec_lifecycle"],
			);
			if (installed.length) {
				const [last] = await s.q(
					`SELECT action FROM ${target} WHERE ${scope} ORDER BY epoch DESC LIMIT 1`,
					[m.tenantId, m.subjectId],
				);
				requireFact(!last || last.action === "resume" || last.action === "readmit", "conflict");
			}
		}
		return false;
	}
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
	if (ctx.action !== "retire") await verifyClears(s, ctx, hooks);
	const a = await approval(hooks, ctx);
	requireFact(
		a.sessionsInvalidated && a.fingerprint === approved.fingerprint,
		"authorization_required",
	);
	if (publish) await append(s, ctx, a);
	return plan.jobProof;
}
