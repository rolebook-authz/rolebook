import { types } from "node:util";
import {
	getStaticTransactionRuntime,
	mutationTransactionAdapter,
	mutationTransactionPort,
	readAdapterCapabilities,
	type MutationSqlTransaction,
} from "@rolebook/sharing/internal/transaction-runtime";
import type { CapturedBinding } from "./membership-binding-config.js";
import type { Row } from "./membership-evidence.js";
import { block, inspectJob, publish } from "./membership-reconciliation-history.js";
import {
	authenticate,
	captureRequest,
	type Issuer,
	type Phase,
} from "./membership-reconciliation-intent.js";
import {
	complete,
	discover,
	lockResource,
	verifyAction,
	type Work,
} from "./membership-reconciliation-inventory.js";
import { Refusal, requireFact, session, type Seal } from "./membership-reconciliation-layout.js";
import { barrier, profile, verifyDeployment } from "./membership-reconciliation-plan.js";
import { withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import type {
	MembershipReconciler,
	ReconcileRequest,
	ReconcileResult,
} from "./membership-reconciliation.js";

interface Writer {
	query(text: string, values: readonly string[]): Promise<{ readonly rows: readonly Row[] }>;
}
interface Adapter {
	withLifecycleTransaction<T>(work: (tx: Writer) => Promise<T>): Promise<T>;
}
interface Sharing {
	forTenant(context: { tenantId: string; actor: { type: "user"; id: string } }): object;
}

export function bindReconciliation(
	c: CapturedBinding,
	seal: Seal,
	issuer: Issuer,
	sharing: object,
	executor: object,
	budgetMs = 15000,
): MembershipReconciler {
	const runtime = getStaticTransactionRuntime(sharing);
	if (!runtime || types.isProxy(executor) || types.isProxy(seal) || !Object.isFrozen(seal))
		throw new TypeError("Expected a bound Sharing installation");
	const resources = runtime.access.resources;
	const registrations = new Map<string, object>();
	let owner: Adapter | undefined;
	for (const f of c.catalog.families) {
		const adapter = resources[f.family]?.adapter;
		const reg = mutationTransactionAdapter(adapter);
		if (
			!adapter ||
			!reg ||
			reg.dialect !== c.dialect ||
			reg.executor !== executor ||
			!readAdapterCapabilities(adapter)?.checkedQueryExecutor
		)
			throw new TypeError("Expected one checked Sharing executor");
		owner ??= adapter as unknown as Adapter;
		registrations.set(f.family, reg);
	}
	if (!owner || registrations.size !== Object.keys(resources).length)
		throw new TypeError("Unexpected Sharing catalog");
	const lifecycle = owner.withLifecycleTransaction.bind(owner);

	async function run(phase: Phase, input: ReconcileRequest): Promise<ReconcileResult> {
		try {
			const r = captureRequest(input);
			const authorize = () => authenticate(issuer, c.deploymentId, seal.epoch, r, phase);
			const m = authorize();
			const deadline = performance.now() + Math.min(budgetMs, 15000);
			const remainingMs = () => Math.floor(deadline - performance.now());
			const checked = (tx: Writer, metadata = false) =>
				session(c, async (text, values) => {
					authorize();
					// Sharing bounds its own mutation transaction. Refresh both local bounds
					// before every metadata statement, including on a serialization retry.
					if (metadata && c.dialect === "postgres") {
						for (const setting of ["lock_timeout", "statement_timeout"]) {
							const ms = remainingMs();
							requireFact(ms > 0);
							await tx.query(`SET LOCAL ${setting} = '${ms}ms'`, []);
							authorize();
						}
					}
					requireFact(remainingMs() > 0);
					const result = await tx.query(text, values);
					authorize();
					requireFact(remainingMs() > 0);
					return result.rows;
				});
			// The lifecycle owner retries only known aborts. The captured request and authority
			// survive every attempt. No callback, lease or transaction is returned to the caller.
			const result = await lifecycle<ReconcileResult | Work>(async (tx) => {
				const s = checked(tx, true);
				return withPinnedSearchPath<ReconcileResult | Work>(
					s,
					async () => {
						await profile(s);
						await barrier(s, r.tenantId, phase !== "step");
						await verifyDeployment(s, seal);
						const job = await inspectJob(s, m, phase);
						if (job.done) return { status: "already_applied" };
						if (phase === "start") {
							await block(s, m, job);
							return { status: "blocked" };
						}
						const work = await discover(s, m);
						if (phase === "step") return work ?? { status: "blocked" };
						requireFact(!work, "conflict");
						return { status: await publish(s, m, job) };
					},
					true,
				);
			});
			authorize();
			if ("status" in result) return Object.freeze(result);

			// discover() proves all tenant families in one planning snapshot before choosing one
			// cleanup item. On each mutation attempt, enter() rechecks the deployment anchor,
			// pending job and target action under the resource lock before native replay and R,
			// avoiding a tenant-wide scan under that lock. step() never retires a binding.
			// finish() re-proves all families in the publishing transaction under the tenant barrier.
			const work = result;
			const tenant = (sharing as Sharing).forTenant({
				tenantId: r.tenantId,
				actor: { type: "user", id: m.actor },
			});
			const port = mutationTransactionPort(tenant);
			const type = work.family.family;
			requireFact(port && port.adapter(type) === registrations.get(type), "unsupported");
			const command = {
				resource: { type, id: work.id },
				idempotencyKey: work.key,
				expectedSharingRevision: work.revision,
			};
			let entered: MutationSqlTransaction | undefined;
			let completed = false;
			const answer = await port.execute(
				work.kind === "revokeMember"
					? { ...command, kind: "revokeMember", subject: { type: "user", id: work.target } }
					: { ...command, kind: "revokeInvitation", invitationId: work.target },
				{
					deadline: { remainingMs },
					async enter(tx) {
						completed = false;
						entered = undefined;
						requireFact(
							tx.executor === executor &&
								tx.dialect === c.dialect &&
								(tx.dialect === "sqlite" || tx.bounded),
							"unsupported",
						);
						const s = checked(tx);
						await withPinnedSearchPath(
							s,
							async () => {
								const child = await lockResource(s, m, work);
								await verifyDeployment(s, seal);
								const job = await inspectJob(s, m, "step");
								requireFact(!job.done && job.pending, "conflict");
								await verifyAction(s, m, work, child);
								entered = tx;
							},
							true,
						);
					},
					async beforeCommit(tx, revision) {
						requireFact(entered === tx && !completed);
						const s = checked(tx);
						await withPinnedSearchPath(s, () => complete(s, m, work, revision), true);
						entered = undefined;
						completed = true;
					},
				},
			);
			authorize();
			requireFact(answer.ok && answer.code === "APPLIED" && completed, "authorization_required");
			return Object.freeze({ status: "progress" });
		} catch (error) {
			if (error instanceof Refusal)
				return Object.freeze({ status: "refused", reason: error.reason });
			throw error;
		}
	}
	return Object.freeze({
		start: (request: ReconcileRequest) => run("start", request),
		step: (request: ReconcileRequest) => run("step", request),
		finish: (request: ReconcileRequest) => run("finish", request),
	});
}
