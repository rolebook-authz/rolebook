import { types } from "node:util";
import {
	getStaticTransactionRuntime,
	mutationTransactionAdapter,
	mutationTransactionPort,
	readAdapterCapabilities,
	type MutationSqlTransaction,
} from "@rolebook/sharing/internal/transaction-runtime";
import { contended, outOfTime } from "./contention.js";
import type { CapturedBinding } from "./membership-binding-config.js";
import { checkReadmission } from "./membership-lifecycle-plan.js";
import { inspectJob } from "./membership-reconciliation-history.js";
import {
	authenticate,
	captureRequest,
	type Issuer,
	type Phase,
} from "./membership-reconciliation-intent.js";
import {
	completion,
	lockResource,
	verifyAction,
	type Work,
} from "./membership-reconciliation-inventory.js";
import { createActionJournal } from "./membership-reconciliation-journal.js";
import { one, Refusal, requireFact, type Seal } from "./membership-reconciliation-layout.js";
import {
	checked,
	planPhase,
	type PhaseTicket,
	type Writer,
} from "./membership-reconciliation-phase.js";
import { verifyDeployment } from "./membership-reconciliation-plan.js";
import { withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import type {
	MembershipReconciler,
	ReconcileRequest,
	ReconcileResult,
	ReconcilerHooks,
	ReconcilerHost,
} from "./membership-reconciliation.js";
import { createMembershipReconciliationOwner } from "./membership-runtime.js";

interface Adapter {
	withLifecycleTransaction<T>(work: (tx: Writer) => Promise<T>): Promise<T>;
}
interface Sharing {
	forTenant(context: { tenantId: string; actor: { type: "user"; id: string } }): object;
}

/** A plain host of exactly `approve` and `connection`, both own data properties. */
function captureHost(
	host: unknown,
): Readonly<{ approve: ReconcilerHost["approve"]; connection: ReconcilerHost["connection"] }> {
	const refuse = () => new TypeError("Expected a reconciliation host");
	if (typeof host !== "object" || host === null || types.isProxy(host)) throw refuse();
	const proto = Object.getPrototypeOf(host);
	const keys = Reflect.ownKeys(host);
	if (
		(proto !== Object.prototype && proto !== null) ||
		keys.length !== 2 ||
		!keys.includes("approve") ||
		!keys.includes("connection")
	)
		throw refuse();
	const approve = Object.getOwnPropertyDescriptor(host, "approve");
	const connection = Object.getOwnPropertyDescriptor(host, "connection");
	if (
		!approve ||
		!connection ||
		!("value" in approve) ||
		!("value" in connection) ||
		typeof approve.value !== "function" ||
		types.isProxy(approve.value)
	)
		throw refuse();
	return Object.freeze({ approve: approve.value, connection: connection.value });
}

export function bindReconciliation(
	c: CapturedBinding,
	seal: Seal,
	issuer: Issuer,
	sharing: object,
	executor: object,
	budgetMs = 15000,
	host?: ReconcilerHost,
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
	// With a host, start, finish and step planning run in Wave 2's own transactions on its
	// connection, and every hooks object is approved before it reaches execute.
	const captured = host === undefined ? undefined : captureHost(host);
	const owned = captured
		? createMembershipReconciliationOwner(c, seal, captured.connection, executor)
		: undefined;
	const approve = captured?.approve;
	const journal = createActionJournal(c, seal);

	async function run(phase: Phase, input: ReconcileRequest): Promise<ReconcileResult> {
		// Set while a Sharing transaction is at work: whether its failure is one to answer `busy`.
		let abandoned: ((error: unknown) => boolean) | undefined;
		try {
			const r = captureRequest(input);
			const authorize = () => authenticate(issuer, c.deploymentId, seal.epoch, r, phase);
			const m = authorize();
			const deadline = performance.now() + Math.min(budgetMs, 15000);
			const remainingMs = () => Math.floor(deadline - performance.now());
			// Sharing reports any COMMIT with an uncertain outcome as `COMMIT_OUTCOME_UNKNOWN`, so any
			// other abort or timeout it throws committed nothing. A server timeout (`57014`, `55P03`,
			// `25P04`) with budget left is a limit someone else set, such as the role's: calling again
			// meets it again, so it propagates unchanged. The reconciliation owner answers for its own
			// transactions, where a raw error can be a COMMIT.
			const sharingAbandoned = (error: unknown) =>
				contended(c.dialect, error) || outOfTime(error, remainingMs());
			if (!owned) abandoned = sharingAbandoned;
			const ticket: PhaseTicket = Object.freeze({
				phase,
				request: r,
				mandate: m,
				authorize: () => {
					authorize();
				},
				remainingMs,
			});
			// Each owner retries only known aborts. The captured request and authority survive
			// every attempt. No callback, lease or transaction is returned to the caller.
			const result = owned
				? await owned.phase(ticket)
				: await lifecycle<ReconcileResult | Work>((tx) => planPhase(c, seal, ticket, tx));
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
			const file = owned?.file();
			let entered: MutationSqlTransaction | undefined;
			let completed = false;
			const hooks: ReconcilerHooks = Object.freeze({
				deadline: Object.freeze({ remainingMs }),
				async enter(value: object) {
					const tx = value as MutationSqlTransaction;
					completed = false;
					entered = undefined;
					requireFact(
						tx.executor === executor &&
							tx.dialect === c.dialect &&
							(tx.dialect === "sqlite" || tx.bounded),
						"unsupported",
					);
					const { s } = checked(c, tx, ticket);
					// The owner proved its planning connection opened this file. The mutation
					// transaction must open the same one.
					if (file !== undefined) {
						const rows = await s.q("PRAGMA database_list", []);
						requireFact(
							one(
								rows.filter((row) => row.name === "main"),
								"unsupported",
							).file === file,
							"unsupported",
						);
					}
					await withPinnedSearchPath(
						s,
						async () => {
							const child = await lockResource(s, m, work);
							await verifyDeployment(s, seal);
							const readmission = await checkReadmission(s, m);
							const job = await inspectJob(s, m, "step", readmission);
							requireFact(!job.done && job.pending, "conflict");
							await verifyAction(s, m, work, child);
							await checkReadmission(s, m);
							entered = tx;
						},
						true,
					);
				},
				async beforeCommit(value: object, revision: string) {
					const tx = value as MutationSqlTransaction;
					requireFact(entered === tx && !completed);
					const { s, run: statement } = checked(c, tx, ticket);
					await withPinnedSearchPath(
						s,
						async () => {
							const { entry, settlement } = await completion(s, m, work, revision);
							await journal.complete(statement, entry);
							if (settlement) await journal.settleInvitation(statement, settlement);
							await checkReadmission(s, m);
						},
						true,
					);
					entered = undefined;
					completed = true;
				},
			});
			approve?.(hooks);
			abandoned = sharingAbandoned;
			const answer = await port.execute(
				work.kind === "revokeMember"
					? { ...command, kind: "revokeMember", subject: { type: "user", id: work.target } }
					: { ...command, kind: "revokeInvitation", invitationId: work.target },
				hooks as never,
			);
			authorize();
			requireFact(answer.ok && answer.code === "APPLIED" && completed, "authorization_required");
			return Object.freeze({ status: "progress" });
		} catch (error) {
			if (error instanceof Refusal)
				return Object.freeze({ status: "refused", reason: error.reason });
			if (abandoned?.(error)) return Object.freeze({ status: "refused", reason: "busy" });
			throw error;
		}
	}
	return Object.freeze({
		start: (request: ReconcileRequest) => run("start", request),
		step: (request: ReconcileRequest) => run("step", request),
		finish: (request: ReconcileRequest) => run("finish", request),
	});
}
