/**
 * The fenced change path: a change's receipt, its sequence watermark and its guard are written in
 * Sharing's own transaction, through the trusted mutation-transaction port, so they commit or roll
 * back with the change. Proof of absence for `command.lookup` is offered only on a verified
 * PostgreSQL 17 or 18 primary. Internal.
 */
import {
	LOOKUP_MARGIN_MS,
	MAX_INSTANCE_SKEW_MS,
	MUTATION_TX_DEADLINE_MS,
} from "@rolebook/connector-protocol";
import {
	type MutationSqlTransaction,
	type MutationTransactionAdapter,
	type MutationTransactionHooks,
	type MutationTransactionPort,
	mutationTransactionPort,
} from "@rolebook/sharing/internal/transaction-runtime";
import { bounded } from "./bound.js";
import type { ResolvedOptions } from "./options.js";
import type { ConnectorReceipt, ConnectorSqlInternals } from "./state-store.js";

/** How long after a change's signed expiry `command.lookup` may prove its absence. */
export const LOOKUP_PROOF_DELAY_MS =
	MUTATION_TX_DEADLINE_MS + LOOKUP_MARGIN_MS + 2 * MAX_INSTANCE_SKEW_MS;

/**
 * Why a fenced change was rolled back by its own hook. Each one was thrown inside Sharing's
 * transaction before its commit, so nothing of the change committed.
 * - `stale`: a change with a higher sequence committed first.
 * - `closed`: a lookup proved the command absent and closed its guard.
 * - `expired`: the writer's clock passed the change's expiry plus the transaction deadline.
 * - `admission`: the receipt is not this admission's, or not open for a commit.
 * - `database`: the transaction is not on the store's database, or is not bounded as recorded.
 */
export type FenceRejection = "stale" | "closed" | "expired" | "admission" | "database";

export class FenceRejectedError extends Error {
	constructor(readonly reason: FenceRejection) {
		super(`Fenced change rolled back: ${reason}`);
		this.name = "FenceRejectedError";
	}
}

/** The fenced path for one change: Sharing's port and the adapter it writes through. */
export interface FencePlan {
	readonly store: ConnectorSqlInternals;
	readonly port: MutationTransactionPort;
	readonly adapter: MutationTransactionAdapter;
	/** The call runs bounded on a verified PostgreSQL 17/18 primary and claims its guard. */
	readonly proof: boolean;
}

/** The admission a fenced change completes. */
export interface FencedAdmission {
	readonly commandId: string;
	readonly payloadHash: string;
	readonly tenantId: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly seq: number;
	readonly expiresAt: number;
}

/** What the hooks of one call saw; read after the call settles. */
export interface FenceOutcome {
	/** The revision `beforeCommit` recorded in the last transaction attempt, if it got that far. */
	revision: string | undefined;
	/** The rejection a hook threw, if any. */
	rejected: FenceRejectedError | undefined;
}

/**
 * The fenced path for a change of `resourceType` in `tenant`, or undefined when the store is not a
 * SQL store, the tenant facade has no registered port, or the adapter does not write to the
 * store's own database (the same executor object).
 */
export async function planFence(
	options: ResolvedOptions,
	tenant: unknown,
	resourceType: string,
): Promise<FencePlan | undefined> {
	const store = options.stateSql;
	const port = mutationTransactionPort(tenant);
	const adapter = port?.adapter(resourceType);
	if (!store || !port || !adapter) return undefined;
	if (adapter.executor !== store.executor || adapter.dialect !== store.dialect) return undefined;
	let proof = false;
	if (store.dialect === "postgres") {
		try {
			proof = (await bounded(() => adapter.proof(), options.commandTimeoutMs)) !== undefined;
		} catch {
			// A primary that cannot be verified offers no proof; the change still commits fenced.
		}
	}
	return { store, port, adapter, proof };
}

/**
 * Move a `pending` admission to `started`, its one call's owner recorded until `waitUntil`. A plan
 * with proof records the start as bounded (the call claims the command's guard and runs under the
 * server's transaction timeout), which is what lets a lookup prove the command absent later.
 */
export function startCall(
	options: ResolvedOptions,
	plan: FencePlan | undefined,
	change: { readonly commandId: string; readonly payloadHash: string; readonly waitUntil: number },
): Promise<boolean> {
	if (plan?.proof)
		return bounded(() => plan.store.startWithProof(change), options.commandTimeoutMs);
	return options.state.transition({ ...change, from: ["pending"], to: "started" });
}

const ACTIVE = "'started', 'unknown'";

/** The hooks of one fenced call. */
export function fenceHooks(
	plan: FencePlan,
	admission: FencedAdmission,
	deadline: MutationTransactionHooks["deadline"],
	outcome: FenceOutcome,
): MutationTransactionHooks {
	const { store, proof } = plan;
	const { receipt, guard, watermark } = store.tables;
	const p = store.p;
	const environmentId = store.environmentId;
	const cutoff = admission.expiresAt + MUTATION_TX_DEADLINE_MS;
	const reject = (reason: FenceRejection): never => {
		const error = new FenceRejectedError(reason);
		outcome.rejected = error;
		throw error;
	};
	const sameDatabase = (tx: MutationSqlTransaction) => {
		if (tx.executor !== store.executor || tx.dialect !== store.dialect) reject("database");
		// A start recorded as bounded runs only bounded.
		if (proof && !tx.bounded) reject("database");
	};
	const withinCutoff = async (tx: MutationSqlTransaction) => {
		const now = await tx.now();
		if (!(now <= cutoff)) reject("expired");
	};
	const scope = [
		environmentId,
		admission.commandId,
		admission.tenantId,
		admission.resourceType,
		admission.resourceId,
	];
	return Object.freeze({
		deadline,
		async enter(tx: MutationSqlTransaction) {
			outcome.revision = undefined;
			sameDatabase(tx);
			await withinCutoff(tx);
			if (proof) {
				// The guard is claimed before any effect and held to the commit: a lookup that closes it
				// waits for this transaction, and one that closed it first stops it here.
				const { rows } = await tx.query(
					`INSERT INTO ${guard} (environment_id, command_id, tenant_id, resource_type, resource_id, state)
VALUES ($1, $2, $3, $4, $5, 'claimed')
ON CONFLICT (environment_id, command_id, tenant_id, resource_type, resource_id)
DO UPDATE SET state = 'claimed' WHERE ${guard}.state = 'claimed'
RETURNING 1 AS claimed`,
					scope,
				);
				if (rows.length !== 1) reject("closed");
			}
			const { rows } = await tx.query(
				`SELECT 1 AS open FROM ${receipt} WHERE environment_id = ${p(1)} AND command_id = ${p(2)} AND tenant_id = ${p(3)} AND resource_type = ${p(4)} AND resource_id = ${p(5)} AND payload_hash = ${p(6)} AND seq = ${p(7)} AND state IN (${ACTIVE})`,
				[...scope, admission.payloadHash, admission.seq],
			);
			if (rows.length !== 1) reject("admission");
		},
		async beforeCommit(tx: MutationSqlTransaction, sharingRevision: string) {
			sameDatabase(tx);
			// 1. The watermark moves to this sequence only from below it, and only while no higher
			//    receipt committed by any path: a lower writer stops once a higher change commits.
			await tx.query(
				`INSERT INTO ${watermark} (environment_id, committed_seq)
SELECT ${p(1)}, COALESCE(MAX(seq), 0) FROM ${receipt} WHERE environment_id = ${p(2)} AND state = 'committed'
ON CONFLICT (environment_id) DO NOTHING`,
				[environmentId, environmentId],
			);
			const advanced = await tx.query(
				`UPDATE ${watermark} SET committed_seq = ${p(1)} WHERE environment_id = ${p(2)} AND committed_seq < ${p(3)}
AND NOT EXISTS (SELECT 1 FROM ${receipt} WHERE environment_id = ${p(4)} AND state = 'committed' AND seq > ${p(5)})
RETURNING committed_seq`,
				[admission.seq, environmentId, admission.seq, environmentId, admission.seq],
			);
			if (advanced.rows.length !== 1) reject("stale");
			// 2. The admission itself becomes the committed receipt, with this exact revision.
			const committed = await tx.query(
				`UPDATE ${receipt} SET state = 'committed', outcome = ${p(1)} WHERE environment_id = ${p(2)} AND command_id = ${p(3)} AND tenant_id = ${p(4)} AND resource_type = ${p(5)} AND resource_id = ${p(6)} AND payload_hash = ${p(7)} AND seq = ${p(8)} AND state IN (${ACTIVE}) RETURNING command_id`,
				[sharingRevision, ...scope, admission.payloadHash, admission.seq],
			);
			if (committed.rows.length !== 1) reject("admission");
			// 3. The writer's own clock, last, so nothing commits past the deadline it promised.
			await withinCutoff(tx);
			outcome.revision = sharingRevision;
		},
	});
}

/** Whether `error`, or a cause of it, is the rejection one of these hooks threw. */
export function fenceRejection(
	error: unknown,
	outcome: FenceOutcome,
): FenceRejectedError | undefined {
	const rejected = outcome.rejected;
	if (!rejected) return undefined;
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
		if (current === rejected) return rejected;
		current = current.cause;
	}
	return undefined;
}

/** The lookup's view of a receipt it may prove absent. */
export type AbsenceAnswer =
	| { readonly found: true; readonly sharingRevision: string }
	| { readonly found: false; readonly definitive: boolean };

class NotDefinitive extends Error {
	constructor() {
		super("Not definitive");
	}
}
class Found extends Error {
	constructor(readonly sharingRevision: string) {
		super("Found");
	}
}

/**
 * Prove that a command never committed and never will, or answer that it cannot be proved. Every
 * condition must hold: a PostgreSQL SQL store, a console-synchronized clock, a verified PostgreSQL
 * 17/18 primary behind Sharing's adapter on the store's own database, that primary's clock within
 * `MAX_INSTANCE_SKEW_MS` of this one, and this clock past the signed expiry by
 * `LOOKUP_PROOF_DELAY_MS`. The guard is then closed in one short READ COMMITTED transaction that
 * waits for any writer still holding it; the receipt is read in a later statement (a committed
 * receipt wins), and absence is reported only after that transaction commits.
 */
export async function proveAbsence(
	options: ResolvedOptions,
	params: {
		readonly commandId: string;
		readonly tenantId: string;
		readonly resource: { readonly type: string; readonly id: string };
		readonly executeExpiresAt: string;
	},
	synchronized: boolean,
): Promise<AbsenceAnswer> {
	const none = { found: false, definitive: false } as const;
	const store = options.stateSql;
	if (!store || store.dialect !== "postgres" || !synchronized) return none;
	const expiresAt = Date.parse(params.executeExpiresAt);
	const now = options.clock().getTime();
	if (!Number.isFinite(expiresAt) || !Number.isFinite(now)) return none;
	if (!(now > expiresAt + LOOKUP_PROOF_DELAY_MS)) return none;
	const call = <T>(work: () => Promise<T>) => bounded(work, options.commandTimeoutMs);
	const { receipt, guard } = store.tables;
	const scope = [
		store.environmentId,
		params.commandId,
		params.tenantId,
		params.resource.type,
		params.resource.id,
	];
	// Anything that fails or is given up on, before or inside the guard transaction, proves nothing.
	try {
		const tenant = options.sharing.forTenant({
			tenantId: params.tenantId,
			actor: options.consolePrincipal,
		});
		const adapter = mutationTransactionPort(tenant)?.adapter(params.resource.type);
		if (!adapter || adapter.executor !== store.executor || adapter.dialect !== "postgres")
			return none;
		const proof = await call(() => adapter.proof());
		if (!proof) return none;
		const databaseNow = await call(() => proof.now());
		if (!(Math.abs(databaseNow - options.clock().getTime()) <= MAX_INSTANCE_SKEW_MS)) return none;
		await call(() =>
			proof.guard(options.commandTimeoutMs, async (tx) => {
				await tx.query(
					`INSERT INTO ${guard} (environment_id, command_id, tenant_id, resource_type, resource_id, state)
VALUES ($1, $2, $3, $4, $5, 'closed')
ON CONFLICT (environment_id, command_id, tenant_id, resource_type, resource_id)
DO UPDATE SET state = 'closed'`,
					scope,
				);
				const { rows } = await tx.query(
					`SELECT tenant_id, resource_type, resource_id, expires_at, state, outcome, proof FROM ${receipt} WHERE environment_id = $1 AND command_id = $2`,
					[store.environmentId, params.commandId],
				);
				const row = rows[0];
				if (!row) return;
				const sameScope =
					row.tenant_id === params.tenantId &&
					row.resource_type === params.resource.type &&
					row.resource_id === params.resource.id;
				if (!sameScope || Number(row.expires_at) !== expiresAt) throw new NotDefinitive();
				const state = row.state as ConnectorReceipt["state"];
				if (state === "committed") {
					if (typeof row.outcome === "string") throw new Found(row.outcome);
					throw new NotDefinitive();
				}
				// A call that was started may have run unbounded and without the guard unless its start
				// recorded otherwise.
				if ((state === "started" || state === "unknown") && row.proof !== "bounded")
					throw new NotDefinitive();
			}),
		);
	} catch (error) {
		if (error instanceof Found) return { found: true, sharingRevision: error.sharingRevision };
		return none;
	}
	return { found: false, definitive: true };
}
