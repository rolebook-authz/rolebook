import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import {
	QueryCloseError,
	QueryConfigurationError,
} from "@rolebook/sharing/internal/transaction-runtime";
import {
	bunQueryWorkerHost,
	ignoreSettlement,
	type QueryWorkerHandle,
	type QueryWorkerHost,
} from "./bun-query-host.js";
import {
	decodeWorkerReady,
	decodeWorkerResponse,
	encodeWorkerRequest,
	isQueryDatabaseFilename,
	type QueryTransactionMode,
	type QueryWorkerRequestInput,
	type QueryWorkerResponse,
	SqliteWorkerStatementError,
} from "./bun-query-protocol.js";
import { SqliteCleanupFailedError, SqliteCommitOutcomeUnknownError } from "./bun.js";
import { QueryUnavailableError } from "./query-errors.js";
import {
	assertNotTransactionControl,
	isRecoverableRollbackOutcome,
	TRANSACTION_CONTROL,
	type ParameterizedSqliteExecutor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "./sql.js";
import { boundStatement } from "./statement-input.js";

/*
 * A ParameterizedSqliteExecutor whose connections live in library-owned worker threads, one
 * connection per persistent worker. A synchronous SQLite call cannot be interrupted by a Promise
 * timeout in the thread that runs it; here it runs in a worker, so the parent stays responsive,
 * and a query lease whose deadline elapses terminates the worker that owns its connection.
 *
 * Ownership of a worker:
 *   - `starting`: claimed by one caller, provisioning not yet confirmed;
 *   - `busy`: owned by exactly one ordinary query, transaction, or query lease;
 *   - `idle`: in the pool;
 *   - `terminating`: retired; it still occupies its slot until its exit is confirmed, so a
 *     replacement can only start after that, and only when a caller needs one.
 * The slot count never exceeds `maxConnections`.
 */

declare const sqliteQueryExecutor: unique symbol;

/**
 * The worker-backed SQLite executor: the complete `ParameterizedSqliteExecutor` contract plus
 * `close()`. Pass the same object to the Sharing adapter, the policy store and the query factory.
 * The brand is compile-time only; provenance is checked against the executors this package made.
 */
export interface SqliteQueryExecutor extends ParameterizedSqliteExecutor {
	/**
	 * Reject new work and leases, then terminate every worker this executor owns. Resolves once
	 * every worker's exit is confirmed; rejects with `QueryCloseError` when that is not confirmed
	 * within 1000 ms. Later calls wait on the same cleanup, each up to 1000 ms. A caller whose
	 * statement was in flight receives an error: `SqliteCommitOutcomeUnknownError` for a `COMMIT`
	 * or a statement outside a transaction, whose outcome a killed worker cannot report.
	 */
	close(): Promise<void>;
	readonly [sqliteQueryExecutor]: true;
}

const DEFAULT_MAX_CONNECTIONS = 4;
const MAX_CONNECTIONS = 32;
const CLOSE_BOUND_MS = 1_000;
const WRITER_WAIT_MS = 30_000;
const MAX_LEASE_MS = 2_000;

type SlotState = "starting" | "idle" | "busy" | "terminating";

interface Pending {
	readonly id: number;
	readonly kind: QueryWorkerRequestInput["op"];
	resolve(response: QueryWorkerResponse): void;
	reject(error: unknown): void;
}

interface Slot {
	readonly incarnation: object;
	state: SlotState;
	handle: QueryWorkerHandle | undefined;
	nextId: number;
	pending: Pending | undefined;
	/** Identifies unavailability caused by losing this worker. */
	workerLoss?: QueryUnavailableError;
	readonly ready: Promise<void>;
	settleReady(error?: unknown): void;
	/** Releases an active ordinary writer turn if its worker exits while the callback is idle. */
	onConfirmedExit: (() => void) | undefined;
}

interface Waiter {
	resolve(slot: Slot): void;
	reject(error: unknown): void;
}

interface WriterWaiter {
	readonly deadline: number;
	readonly timer: ReturnType<typeof setTimeout>;
	resolve(): void;
	reject(error: unknown): void;
}

interface ExecutorState {
	readonly realWorkerHost: boolean;
	readonly filename: string;
	readonly maxConnections: number;
	readonly host: QueryWorkerHost;
	readonly writerWaitMs: number;
	readonly now: () => number;
	readonly slots: Set<Slot>;
	readonly waiters: Waiter[];
	writerActive: boolean;
	readonly writerWaiters: Set<WriterWaiter>;
	closing: Promise<void> | undefined;
	drained: () => void;
	/** The expiry of each protected transaction whose lifetime is still armed (COMMIT not sent). */
	readonly armed: Set<() => void>;
}

const executorStates = new WeakMap<object, ExecutorState>();
const openTransaction = new AsyncLocalStorage<ReadonlySet<ExecutorState>>();
type OrdinaryBehavior = "immediate" | "deferred";
type TransactionOrigin = "ordinary" | "lease" | "protected" | "protected-read";

interface WorkerAttempt {
	readonly executor: object;
	readonly state: ExecutorState;
	readonly slot: Slot;
	readonly incarnation: object;
	readonly token: string;
	readonly behavior: OrdinaryBehavior;
	readonly origin: "ordinary";
	poison(error: unknown): void;
	poisoned(): { readonly error: unknown } | undefined;
	healthy(): boolean;
}

const workerAttempts = new WeakMap<object, WorkerAttempt>();

export function isRealBunSqliteQueryExecutor(value: unknown): value is SqliteQueryExecutor {
	if (!isBunSqliteQueryExecutor(value)) return false;
	const state = executorStates.get(value);
	return state?.realWorkerHost === true && !state.closing;
}

export function workerExecutorFilename(executor: unknown): string | undefined {
	return isRealBunSqliteQueryExecutor(executor)
		? executorStates.get(executor)?.filename
		: undefined;
}

export function attestedWorkerTransaction(
	executor: object,
	rawTransaction: object,
	requiredBehavior: OrdinaryBehavior,
): Pick<WorkerAttempt, "healthy" | "poison" | "poisoned"> | undefined {
	const attempt = workerAttempts.get(rawTransaction);
	return attempt?.executor === executor &&
		attempt.behavior === requiredBehavior &&
		attempt.healthy()
		? attempt
		: undefined;
}

function defaultNow(): number {
	return performance.now();
}

function runInsideTransaction<T>(state: ExecutorState, fn: () => T): T {
	const parent = openTransaction.getStore();
	const next = parent ? new Set([...parent, state]) : new Set([state]);
	return openTransaction.run(next, fn);
}

function newToken(): string {
	return randomBytes(16).toString("hex");
}

/** Whether `value` is an executor created by `createBunSqliteQueryExecutor` in this module copy. */
export function isBunSqliteQueryExecutor(value: unknown): value is SqliteQueryExecutor {
	return typeof value === "object" && value !== null && executorStates.has(value);
}

/**
 * Retire a worker: stop it and fail what it was doing. A statement in flight on a killed worker
 * has an unknown outcome when it could commit (a `COMMIT`, or a statement outside a transaction);
 * any other statement belongs to a transaction that never committed.
 */
function discard(slot: Slot, readyError: unknown = new QueryUnavailableError()): void {
	if (slot.state === "terminating") return;
	slot.state = "terminating";
	slot.workerLoss = new QueryUnavailableError();
	slot.handle?.terminate();
	slot.handle?.unref();
	const pending = slot.pending;
	slot.pending = undefined;
	if (pending) {
		pending.reject(
			pending.kind === "commit" || pending.kind === "query"
				? new SqliteCommitOutcomeUnknownError(slot.workerLoss)
				: slot.workerLoss,
		);
	}
	slot.settleReady(readyError);
}

function onExit(state: ExecutorState, slot: Slot): void {
	if (!state.slots.has(slot)) return;
	discard(slot);
	state.slots.delete(slot);
	const exitRelease = slot.onConfirmedExit;
	slot.onConfirmedExit = undefined;
	exitRelease?.();
	if (state.closing) {
		if (state.slots.size === 0) state.drained();
		return;
	}
	pump(state);
}

function onMessage(slot: Slot, data: unknown): void {
	if (slot.state === "terminating") return;
	if (slot.state === "starting") {
		const ready = decodeWorkerReady(data);
		if (ready?.type === "ready") {
			slot.state = "busy";
			slot.settleReady();
			return;
		}
		discard(
			slot,
			ready === undefined
				? new QueryUnavailableError()
				: ready.error
					? new SqliteWorkerStatementError(ready.error)
					: new QueryConfigurationError(),
		);
		return;
	}
	const pending = slot.pending;
	const response = decodeWorkerResponse(data);
	if (!pending || response?.id !== pending.id) {
		discard(slot);
		return;
	}
	if (
		pending.kind === "tx-query" &&
		!response.ok &&
		response.error.type !== "sql" &&
		response.error.type !== "too_large"
	) {
		// A sibling refusal or a timeout may already have canceled the callback. Discard
		// before waking it so it cannot ask this worker to confirm rollback.
		discard(slot);
		return;
	}
	slot.pending = undefined;
	pending.resolve(response);
}

/** Start a worker in a new slot, owned by the caller from the start. */
function spawn(state: ExecutorState): Slot {
	let settled = false;
	let settleReady: (error?: unknown) => void = ignoreSettlement;
	const ready = new Promise<void>((resolve, reject) => {
		settleReady = (error) => {
			if (settled) return;
			settled = true;
			if (error === undefined) resolve();
			else reject(error);
		};
	});
	ready.then(ignoreSettlement, ignoreSettlement);
	const slot: Slot = {
		incarnation: Object.freeze(Object.create(null)),
		state: "starting",
		handle: undefined,
		nextId: 0,
		pending: undefined,
		ready,
		settleReady: (error) => settleReady(error),
		onConfirmedExit: undefined,
	};
	state.slots.add(slot);
	let handle: QueryWorkerHandle;
	try {
		handle = state.host(state.filename, {
			message: (data) => onMessage(slot, data),
			error: () => discard(slot),
			exit: () => onExit(state, slot),
		});
	} catch {
		// No worker started, so there is no exit to wait for. Waking the next waiter is deferred
		// so a host that keeps failing cannot recurse through the queue.
		discard(slot);
		state.slots.delete(slot);
		queueMicrotask(() => {
			if (state.closing) {
				if (state.slots.size === 0) state.drained();
			} else pump(state);
		});
		return slot;
	}
	slot.handle = handle;
	handle.ref();
	return slot;
}

/** Give freed capacity to waiting ordinary work, in arrival order. */
function pump(state: ExecutorState): void {
	while (state.waiters.length > 0 && state.slots.size < state.maxConnections) {
		state.waiters.shift()?.resolve(spawn(state));
	}
}

/** An idle worker, or a new one while the slot count allows; otherwise none. Never waits. */
function claim(state: ExecutorState): Slot | undefined {
	for (const slot of state.slots) {
		if (slot.state === "idle") {
			slot.state = "busy";
			slot.handle?.ref();
			return slot;
		}
	}
	return state.slots.size < state.maxConnections ? spawn(state) : undefined;
}

/** Ordinary work waits for a worker in arrival order, as the single-connection executor queues. */
async function acquire(state: ExecutorState): Promise<Slot> {
	if (state.closing) throw new QueryUnavailableError();
	const slot =
		claim(state) ??
		(await new Promise<Slot>((resolve, reject) => {
			state.waiters.push({ resolve, reject });
		}));
	await slot.ready;
	return slot;
}

/** Queued writers occupy no worker. Bound the wait in case re-entry lost the async context. */
async function waitForWriter(state: ExecutorState): Promise<void> {
	const deadline = state.now() + state.writerWaitMs;
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			if (!state.writerWaiters.delete(waiter)) return;
			reject(new QueryUnavailableError());
		}, state.writerWaitMs);
		timer.unref?.();
		const waiter: WriterWaiter = { deadline, timer, resolve, reject };
		state.writerWaiters.add(waiter);
	});
}

function releaseWriter(state: ExecutorState): void {
	const currentTime = state.now();
	for (const waiter of state.writerWaiters) {
		state.writerWaiters.delete(waiter);
		clearTimeout(waiter.timer);
		if (currentTime >= waiter.deadline) {
			waiter.reject(new QueryUnavailableError());
			continue;
		}
		waiter.resolve();
		return;
	}
	state.writerActive = false;
}

/**
 * Return a healthy worker to the next waiter or the pool. After close() began every slot is
 * already terminating (close retires them all and nothing can claim a new one), so a late release
 * does nothing.
 */
function release(state: ExecutorState, slot: Slot): void {
	if (slot.state !== "busy") return;
	slot.onConfirmedExit = undefined;
	const waiter = state.waiters.shift();
	if (waiter) {
		waiter.resolve(slot);
		return;
	}
	slot.state = "idle";
	slot.handle?.unref();
}

/**
 * Send one request to the worker that `slot` names and wait for its response. A request over the
 * IPC cap, or a value of an unsupported type, fails before anything is sent.
 */
function request(slot: Slot, input: QueryWorkerRequestInput): Promise<QueryWorkerResponse> {
	const handle = slot.handle;
	if (slot.state !== "busy" || slot.pending || !handle) {
		return Promise.reject(new QueryUnavailableError());
	}
	let message: string;
	try {
		message = encodeWorkerRequest(input);
	} catch (error) {
		return Promise.reject(error);
	}
	return new Promise<QueryWorkerResponse>((resolve, reject) => {
		slot.pending = { id: input.id, kind: input.op, resolve, reject };
		try {
			handle.post(message);
		} catch {
			slot.pending = undefined;
			discard(slot);
			reject(slot.workerLoss);
		}
	});
}

function nextId(slot: Slot): number {
	slot.nextId += 1;
	return slot.nextId;
}

/** Only a positive reply confirms rollback. A discarded worker cannot certify an outcome. */
async function abandon(
	state: ExecutorState,
	slot: Slot,
	token: string,
): Promise<Error | undefined> {
	if (slot.state !== "busy") return new QueryUnavailableError();
	let response: QueryWorkerResponse;
	try {
		response = await request(slot, { id: nextId(slot), op: "rollback", token });
	} catch {
		discard(slot);
		return new QueryUnavailableError();
	}
	if (response.ok) {
		release(state, slot);
		return undefined;
	}
	discard(slot);
	return response.error.type === "sql"
		? new SqliteWorkerStatementError(response.error)
		: new QueryUnavailableError();
}

async function begin(
	state: ExecutorState,
	slot: Slot,
	token: string,
	mode: QueryTransactionMode,
): Promise<void> {
	const response = await request(slot, { id: nextId(slot), op: "begin", token, mode });
	if (response.ok) return;
	const { error, inTransaction } = response;
	if (error.type === "sql" && !inTransaction) {
		release(state, slot);
		throw new SqliteWorkerStatementError(error);
	}
	discard(slot);
	// A snapshot failure can follow a successful BEGIN. A failed rollback is terminal
	// even if SQLite subsequently reports that the transaction is no longer open.
	if (error.type === "cleanup")
		throw new SqliteCleanupFailedError(
			new SqliteWorkerStatementError(error.original),
			new SqliteWorkerStatementError(error.rollback),
		);
	if (error.type === "sql")
		throw new SqliteCleanupFailedError(new SqliteWorkerStatementError(error));
	throw new QueryUnavailableError();
}

function assertOutsideTransaction(state: ExecutorState): void {
	if (openTransaction.getStore()?.has(state)) {
		throw new Error(
			"This SQLite query executor has a transaction open; use the transaction executor passed to the callback",
		);
	}
}

/** The executor handed to a callback for the transaction `token` holds on `slot`. */
interface TransactionHandle {
	healthy(): boolean;
	poison(error: unknown): void;
	readonly transaction: ParameterizedSqliteExecutor;
	/** The first failure of any statement or nested-transaction attempt. */
	readonly failure: { readonly error: unknown } | undefined;
	/**
	 * Refuse every later call, then wait until each statement already called has settled: sent
	 * and answered, or refused without being sent.
	 */
	finish(): Promise<void>;
}

/**
 * The transaction executor follows the single-connection contract: its statements run one after
 * another in call order; after any statement fails, every later one rejects with that error and
 * the transaction rolls back even if the callback caught it; nested transactions and statements
 * after the end are refused. A statement whose turn comes once `expired()` holds is refused
 * without being sent.
 */
function openTransactionHandle(
	state: ExecutorState,
	slot: Slot,
	token: string,
	origin: TransactionOrigin,
	expired: () => boolean,
): TransactionHandle {
	const { incarnation } = slot;
	let active = true;
	let accepting = true;
	let failure: { readonly error: unknown } | undefined;
	let chain: Promise<unknown> = Promise.resolve();
	const liveSlot = () =>
		active &&
		slot.state === "busy" &&
		slot.incarnation === incarnation &&
		state.slots.has(slot) &&
		!state.closing;
	const healthy = () => liveSlot() && !failure && !expired();
	const check = (answered = false) => {
		if (failure) throw failure.error;
		if (!liveSlot()) throw slot.workerLoss ?? new QueryUnavailableError();
		if (expired()) {
			const error = new QueryUnavailableError();
			// The protected writer drains an already running statement before reporting
			// its timeout. Preserve that reply, but refuse further SQL and any commit.
			if (answered && origin === "protected") failure = { error };
			else throw error;
		}
	};
	const statement =
		(sql: string, bound: { readonly values: readonly SqlValue[] } | { readonly error: unknown }) =>
		async (): Promise<SqlResult> => {
			try {
				check();
				if ("error" in bound) throw bound.error;
				const values = bound.values;
				assertNotTransactionControl(sql);
				const response = await request(slot, {
					id: nextId(slot),
					op: "tx-query",
					token,
					sql,
					values,
				});
				check(true);
				if (response.ok) return { rows: response.rows, rowCount: response.rowCount };
				if (response.error.type === "sql") throw new SqliteWorkerStatementError(response.error);
				throw new QueryUnavailableError();
			} catch (error) {
				failure ??= { error };
				throw failure.error;
			}
		};
	const transaction: ParameterizedSqliteExecutor = Object.freeze({
		query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			// Read once, at call time, into the executor's own array (5g).
			let bound: { readonly values: readonly SqlValue[] } | { readonly error: unknown };
			try {
				bound = { values: boundStatement(sql, values) };
			} catch (error) {
				bound = { error };
			}
			if (!accepting)
				return Promise.reject(new Error("The SQLite transaction has already finished"));
			const result = chain.then(statement(sql, bound));
			chain = result.then(ignoreSettlement, ignoreSettlement);
			return result as Promise<SqlResult<TRow>>;
		},
		async transaction(): Promise<never> {
			const error = new Error("Nested SQLite transactions are not supported");
			failure ??= { error };
			throw error;
		},
	});
	return {
		transaction,
		healthy,
		poison(error) {
			failure ??= { error };
		},
		get failure() {
			return failure;
		},
		async finish() {
			accepting = false;
			// Statements the callback started but did not await still belong to this transaction.
			await chain;
			active = false;
		},
	};
}

/**
 * Commit the transaction `token` holds on `slot` and return `result`. The COMMIT is posted before
 * the first await, so a caller that checks its own state synchronously before calling decides
 * whether a COMMIT is sent at all. A rejection is either a COMMIT never sent (the transaction
 * cannot have committed), a COMMIT the worker refused or SQLite failed with the transaction still
 * open (rolled back here), or a COMMIT whose outcome is unknown (`SqliteCommitOutcomeUnknownError`:
 * its worker was lost, SQLite ended the transaction while COMMIT failed, or the worker saw
 * an unexpected open transaction after COMMIT returned).
 */
async function commitTransaction<T>(
	state: ExecutorState,
	slot: Slot,
	token: string,
	result: T,
): Promise<T> {
	const response = await request(slot, { id: nextId(slot), op: "commit", token });
	if (response.ok) {
		release(state, slot);
		return result;
	}
	if (response.error.type !== "sql") {
		discard(slot);
		// COMMIT may already have saved the write. Never roll back a possible replacement.
		if (response.error.type === "state" && response.inTransaction)
			throw new SqliteCommitOutcomeUnknownError(new QueryUnavailableError());
		throw new QueryUnavailableError();
	}
	const error = new SqliteWorkerStatementError(response.error);
	if (!response.inTransaction) {
		// SQLite ended the transaction while COMMIT failed, as createBunSqliteExecutor reports.
		release(state, slot);
		throw new SqliteCommitOutcomeUnknownError(error);
	}
	const rollbackError = await abandon(state, slot, token);
	if (rollbackError) throw new SqliteCleanupFailedError(error, rollbackError);
	throw error;
}

/** A callback's error can carry a rollback-only answer. Act on it only after confirmation. */
async function cancelTransaction(
	state: ExecutorState,
	slot: Slot,
	token: string,
	error: unknown,
	handle?: TransactionHandle,
): Promise<never> {
	// Only the statement that found its worker gone can preserve its own unavailability.
	// An earlier local refusal, a callback error or a timeout still needs confirmed cleanup.
	if (slot.workerLoss && slot.workerLoss === error && handle?.failure?.error === error) throw error;
	const rollbackError = await abandon(state, slot, token);
	if (rollbackError) throw new SqliteCleanupFailedError(error, rollbackError);
	if (handle?.failure && isRecoverableRollbackOutcome(error)) throw handle.failure.error;
	throw error;
}

/**
 * Run `operation` on the transaction `token` holds on `slot`, then commit it (a transaction) or
 * end it (a lease, which is read-only and never commits).
 */
async function runOnTransaction<T>(
	executor: object,
	state: ExecutorState,
	slot: Slot,
	token: string,
	behavior: QueryTransactionMode,
	origin: TransactionOrigin,
	expired: () => boolean,
	operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
): Promise<T> {
	const handle = openTransactionHandle(state, slot, token, origin, expired);
	if (state.realWorkerHost && origin === "ordinary" && behavior !== "lease" && handle.healthy()) {
		workerAttempts.set(handle.transaction, {
			executor,
			state,
			slot,
			incarnation: slot.incarnation,
			token,
			behavior,
			origin,
			poison: handle.poison,
			poisoned: () => handle.failure,
			healthy: handle.healthy,
		});
	}
	let result: T;
	try {
		try {
			result = await runInsideTransaction(state, () => operation(handle.transaction));
		} finally {
			workerAttempts.delete(handle.transaction);
		}
	} catch (error) {
		await handle.finish();
		return cancelTransaction(state, slot, token, error, handle);
	}
	await handle.finish();
	if (handle.failure) return cancelTransaction(state, slot, token, handle.failure.error, handle);
	if (behavior === "lease") {
		const response = await request(slot, { id: nextId(slot), op: "rollback", token });
		if (!response.ok) {
			discard(slot);
			throw new QueryUnavailableError();
		}
		release(state, slot);
		return result;
	}
	return commitTransaction(state, slot, token, result);
}

/** How the operation of a protected transaction settled. */
type ProtectedSettlement<T> =
	| { readonly failed: false; readonly value: T }
	| { readonly failed: true; readonly error: unknown };

/**
 * `runOnTransaction` for a protected write, with its lifetime enforced up to the COMMIT. The
 * lifetime starts when `operation` starts. While the COMMIT has not been sent, its expiry aborts
 * `signal`, refuses every statement not yet sent (one already running in the worker cannot be
 * interrupted and is waited for), and rejects with `timeout()` after confirmed rollback or
 * `SqliteCleanupFailedError` when cleanup is unconfirmed. `operation` is not waited for
 * after an expiry. Once the COMMIT is sent the lifetime no longer applies: the outcome is the
 * COMMIT's, as `commitTransaction` reports it.
 */
async function runProtectedOnTransaction<T>(
	state: ExecutorState,
	slot: Slot,
	token: string,
	lifetime: ProtectedTransactionLifetime,
	operation: (transaction: ParameterizedSqliteExecutor, signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	let expired = false;
	let onExpiry: () => void = ignoreSettlement;
	const expiry = new Promise<undefined>((resolve) => {
		onExpiry = () => resolve(undefined);
	});
	// The lifetime is armed until `disarm()`: its timer, or `expireProtectedTransactions`, ends it.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const disarm = () => {
		clearTimeout(timer);
		state.armed.delete(expire);
	};
	const expire = () => {
		disarm();
		expired = true;
		controller.abort();
		onExpiry();
	};
	timer = setTimeout(expire, lifetime.milliseconds);
	state.armed.add(expire);
	const handle = openTransactionHandle(state, slot, token, "protected", () => expired);
	const timedOut = async (): Promise<never> => {
		await handle.finish();
		return cancelTransaction(state, slot, token, lifetime.timeout());
	};
	try {
		// The async wrapper turns a synchronous throw into a rejection, so it is handled as one.
		const settled: Promise<ProtectedSettlement<T>> = (async () =>
			runInsideTransaction(state, () => operation(handle.transaction, controller.signal)))().then(
			(value) => ({ failed: false, value }),
			(error: unknown) => ({ failed: true, error }),
		);
		const first = await Promise.race([settled, expiry]);
		// Checked synchronously after the race: an expiry that came first wins.
		if (first === undefined || expired) return await timedOut();
		if (first.failed) {
			disarm();
			await handle.finish();
			return await cancelTransaction(state, slot, token, first.error, handle);
		}
		// Statements the operation started but did not await are still part of the run's lifetime.
		await handle.finish();
		if (expired) return await timedOut();
		// Nothing yields from this check to the COMMIT being posted, so the timer cannot fire in
		// between; it is disarmed here and no longer expires the run.
		disarm();
		if (handle.failure) {
			return await cancelTransaction(state, slot, token, handle.failure.error, handle);
		}
		return await commitTransaction(state, slot, token, first.value);
	} finally {
		disarm();
		controller.abort();
	}
}

async function runQuery<TRow extends SqlRow>(
	state: ExecutorState,
	sql: string,
	values: readonly SqlValue[],
): Promise<SqlResult<TRow>> {
	const slot = await acquire(state);
	let response: QueryWorkerResponse;
	try {
		response = await request(slot, { id: nextId(slot), op: "query", sql, values });
	} catch (error) {
		// Not sent (an oversized message or an unsupported value) leaves the worker reusable.
		release(state, slot);
		throw error;
	}
	if (response.ok) {
		release(state, slot);
		return { rows: response.rows as TRow[], rowCount: response.rowCount };
	}
	const { error, inTransaction } = response;
	if (!inTransaction && (error.type === "sql" || error.type === "too_large")) {
		release(state, slot);
		throw error.type === "sql"
			? new SqliteWorkerStatementError(error)
			: new QueryUnavailableError();
	}
	discard(slot);
	throw new QueryUnavailableError();
}

function boundedCleanup(drained: Promise<void>): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new QueryCloseError()), CLOSE_BOUND_MS);
		drained.then(() => {
			clearTimeout(timer);
			resolve();
		}, ignoreSettlement);
	});
}

function dataProperty(options: object, key: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(options, key);
	if (descriptor && !("value" in descriptor)) throw new QueryConfigurationError();
	return descriptor?.value;
}

function captureOptions(options: unknown): { filename: string; maxConnections: number } {
	if (options === null || typeof options !== "object") throw new QueryConfigurationError();
	const prototype: unknown = Object.getPrototypeOf(options);
	if (prototype !== Object.prototype && prototype !== null) throw new QueryConfigurationError();
	if (!Reflect.ownKeys(options).every((key) => key === "filename" || key === "maxConnections"))
		throw new QueryConfigurationError();
	const filename = dataProperty(options, "filename");
	const supplied = dataProperty(options, "maxConnections");
	const maxConnections = supplied === undefined ? DEFAULT_MAX_CONNECTIONS : supplied;
	if (
		!isQueryDatabaseFilename(filename) ||
		!Number.isSafeInteger(maxConnections) ||
		(maxConnections as number) < 1 ||
		(maxConnections as number) > MAX_CONNECTIONS
	)
		throw new QueryConfigurationError();
	return { filename, maxConnections: maxConnections as number };
}

export interface QueryExecutorTiming {
	readonly writerWaitMs?: number;
	readonly now?: () => number;
}

/** The constructor behind `createBunSqliteQueryExecutor`, with the worker host as a parameter. */
export function createBunSqliteQueryExecutorWithHost(
	options: unknown,
	host: QueryWorkerHost,
	timing?: QueryExecutorTiming,
): SqliteQueryExecutor {
	const { filename, maxConnections } = captureOptions(options);
	const state: ExecutorState = {
		realWorkerHost: host === bunQueryWorkerHost,
		filename,
		maxConnections,
		host,
		writerWaitMs: timing?.writerWaitMs ?? WRITER_WAIT_MS,
		now: timing?.now ?? defaultNow,
		slots: new Set(),
		waiters: [],
		writerActive: false,
		writerWaiters: new Set(),
		closing: undefined,
		drained: ignoreSettlement,
		armed: new Set(),
	};
	const executor = Object.freeze({
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			// Read once, before any check, into the executor's own array (5g).
			const bound = boundStatement(sql, values);
			assertOutsideTransaction(state);
			// Transaction control belongs to transaction(); a stray BEGIN would pin a pooled worker.
			if (TRANSACTION_CONTROL.test(sql)) {
				throw new Error("Transaction-control statements must use the executor's transaction()");
			}
			return runQuery<TRow>(state, sql, bound);
		},
		async transaction<T>(
			options: { readonly behavior: "immediate" | "deferred" },
			operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
		): Promise<T> {
			assertOutsideTransaction(state);
			const behavior = options.behavior;
			if (behavior !== "immediate" && behavior !== "deferred")
				throw new TypeError('SQLite transaction behavior must be "immediate" or "deferred"');
			let releaseTurn: (() => void) | undefined;
			if (behavior === "immediate") {
				if (state.closing) throw new QueryUnavailableError();
				if (state.writerActive) await waitForWriter(state);
				else state.writerActive = true;
				let released = false;
				releaseTurn = () => {
					if (released) return;
					released = true;
					releaseWriter(state);
				};
			}
			let slot: Slot | undefined;
			try {
				slot = await acquire(state);
				if (releaseTurn) slot.onConfirmedExit = releaseTurn;
				// Check the pinned slot before BEGIN can block in SQLite's busy handler.
				// Injected hosts may model a blocking driver and can never attest a transaction.
				if (behavior === "immediate" && state.realWorkerHost)
					await assertTransactionSettings(state, slot);
				const token = newToken();
				await begin(state, slot, token, behavior);
				return await runOnTransaction(
					executor,
					state,
					slot,
					token,
					behavior,
					"ordinary",
					() => false,
					operation,
				);
			} finally {
				if (slot && releaseTurn && slot.onConfirmedExit === releaseTurn) {
					slot.onConfirmedExit = undefined;
				}
				releaseTurn?.();
			}
		},
		close(): Promise<void> {
			if (!state.closing) {
				state.closing = new Promise<void>((resolve) => {
					state.drained = resolve;
				});
				for (const waiter of state.writerWaiters) {
					clearTimeout(waiter.timer);
					waiter.reject(new QueryUnavailableError());
				}
				state.writerWaiters.clear();
				for (const waiter of state.waiters.splice(0)) waiter.reject(new QueryUnavailableError());
				for (const slot of state.slots) discard(slot);
				if (state.slots.size === 0) state.drained();
			}
			return boundedCleanup(state.closing);
		},
	}) as unknown as SqliteQueryExecutor;
	executorStates.set(executor, state);
	return executor;
}

export function createBunSqliteQueryExecutor(options: {
	readonly filename: string;
	readonly maxConnections?: number;
}): SqliteQueryExecutor {
	return createBunSqliteQueryExecutorWithHost(options, bunQueryWorkerHost);
}

export class QueryLeaseExpiredError extends QueryUnavailableError {
	constructor() {
		super();
		this.name = "QueryLeaseExpiredError";
	}
}

export interface SqliteQueryLeaseOptions {
	/** Milliseconds left of the page deadline when the lease is requested: an integer 1..2000. */
	readonly remainingMs: number;
	/** Optional page abort signal; aborting retires the worker and expires the lease at once. */
	readonly signal?: AbortSignal;
}

export interface SqliteQueryLease<T> {
	/** Caller-facing outcome of the leased read transaction. */
	readonly result: Promise<T>;
	/**
	 * Resolves only after the lease finishes AND its worker slot is either returned cleanly to the
	 * pool or confirmed exited by the runtime.
	 */
	readonly settled: Promise<void>;
}

/**
 * Start a query lease and expose both its caller-facing `result` and confirmed worker-cleanup
 * `settled` promise. See `runSqliteQueryLease` for the lease contract.
 */
export function startSqliteQueryLease<T>(
	executor: unknown,
	options: SqliteQueryLeaseOptions,
	operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
): SqliteQueryLease<T> {
	const state =
		typeof executor === "object" && executor !== null ? executorStates.get(executor) : undefined;
	if (!state)
		return { result: Promise.reject(new QueryUnavailableError()), settled: Promise.resolve() };
	const remainingMs = options.remainingMs;
	if (!Number.isSafeInteger(remainingMs) || remainingMs < 1 || remainingMs > MAX_LEASE_MS) {
		return {
			result: Promise.reject(new TypeError("Query lease remainingMs must be an integer 1..2000")),
			settled: Promise.resolve(),
		};
	}
	try {
		assertOutsideTransaction(state);
	} catch (error) {
		return { result: Promise.reject(error), settled: Promise.resolve() };
	}
	if (options.signal?.aborted) {
		return { result: Promise.reject(new QueryLeaseExpiredError()), settled: Promise.resolve() };
	}
	if (state.closing) {
		return { result: Promise.reject(new QueryUnavailableError()), settled: Promise.resolve() };
	}
	const slot = claim(state);
	if (!slot) {
		return { result: Promise.reject(new QueryUnavailableError()), settled: Promise.resolve() };
	}
	let resolveCleanup!: () => void;
	const cleaned = new Promise<void>((resolve) => {
		resolveCleanup = resolve;
	});
	const markExit = () => {
		resolveCleanup();
	};
	slot.onConfirmedExit = markExit;
	const result = new Promise<T>((resolve, reject) => {
		let expired = false;
		let settled = false;
		const onAbort = () => {
			expire();
		};
		const expire = () => {
			if (settled) return;
			expired = true;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			// Only discard if this lease still owns the slot; a slot already returned to the pool
			// or handed to another caller has cleared or replaced `onConfirmedExit`.
			if (slot.onConfirmedExit === markExit) {
				discard(slot);
				if (!state.slots.has(slot)) resolveCleanup();
			} else {
				resolveCleanup();
			}
			reject(new QueryLeaseExpiredError());
		};
		const timer = setTimeout(expire, remainingMs);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const settle = (outcome: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			outcome();
		};
		(async () => {
			await slot.ready;
			if (expired) throw new QueryLeaseExpiredError();
			const token = newToken();
			await begin(state, slot, token, "lease");
			return runOnTransaction(
				executor as object,
				state,
				slot,
				token,
				"lease",
				"lease",
				() => expired,
				operation,
			);
		})()
			.then(
				(value) => settle(() => resolve(value)),
				(error: unknown) => settle(() => reject(error)),
			)
			.finally(() => {
				// If the slot was returned cleanly to the pool (`release` cleared `onConfirmedExit`)
				// or is no longer terminating in `state.slots`, cleanup is already complete.
				// Otherwise, `onExit` will call `markExit` when worker termination is confirmed.
				if (
					slot.onConfirmedExit !== markExit ||
					!state.slots.has(slot) ||
					slot.state !== "terminating"
				) {
					if (slot.onConfirmedExit === markExit) slot.onConfirmedExit = undefined;
					resolveCleanup();
				}
			});
	});
	const settled = Promise.allSettled([result, cleaned]).then(() => undefined);
	return { result, settled };
}

/**
 * The internal query-lease capability, for the authorized query factory only.
 *
 * Runs `operation` inside one read-only `BEGIN DEFERRED` transaction on one worker of `executor`.
 * The worker runs SCHEMA_SNAPSHOT_SQL immediately after BEGIN, so the file snapshot is open before
 * `operation` reads anything, and keeps `PRAGMA query_only` on until the lease ends, so no write can
 * succeed in it. The lease never waits for a worker: when every connection is leased or busy it
 * rejects with `QueryUnavailableError`. It settles with the operation's value only if the
 * operation and the end of the transaction both finished before `remainingMs` elapsed.
 *
 * When the deadline elapses first, the lease rejects with `QueryLeaseExpiredError` (a subclass of
 * `QueryUnavailableError`) at once, every later statement of the operation rejects, and the owning
 * worker is terminated and its connection discarded. That slot stays occupied until the worker's
 * exit is confirmed; a replacement starts only after that, when a caller needs one.
 *
 * `executor` must be an executor this module created; anything else rejects with
 * `QueryUnavailableError`, so a look-alike object cannot obtain a lease.
 */
export function runSqliteQueryLease<T>(
	executor: unknown,
	options: SqliteQueryLeaseOptions,
	operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
): Promise<T> {
	return startSqliteQueryLease(executor, options, operation).result;
}

/**
 * The lifetime of one protected write: `milliseconds` until COMMIT, and the error for its expiry;
 * and the error for a connection whose settings protected writes do not accept.
 */
export interface ProtectedTransactionLifetime {
	readonly milliseconds: number;
	timeout(): unknown;
	refused(): unknown;
}

const TRANSACTION_SETTINGS_SQL =
	"SELECT (SELECT synchronous FROM pragma_synchronous) AS synchronous, (SELECT timeout FROM pragma_busy_timeout) AS busy";

/**
 * Before `BEGIN IMMEDIATE`, read the settings of the connection `slot` owns, the one that will run
 * the transaction: `synchronous` must be FULL (2) and `busy_timeout` 0. Ordinary writes retire a
 * drifted worker. Protected callers supply their own refusal and retain their existing policy
 * of releasing it. No transaction is open here, so a lost worker means nothing of
 * the run happened (`QueryUnavailableError`, never an unknown outcome).
 */
async function assertTransactionSettings(
	state: ExecutorState,
	slot: Slot,
	refused?: () => unknown,
): Promise<void> {
	let response: QueryWorkerResponse;
	try {
		response = await request(slot, {
			id: nextId(slot),
			op: "query",
			sql: TRANSACTION_SETTINGS_SQL,
			values: [],
		});
	} catch {
		release(state, slot);
		throw new QueryUnavailableError();
	}
	if (!response.ok) {
		if (response.error.type === "sql" && !response.inTransaction) {
			release(state, slot);
			throw new SqliteWorkerStatementError(response.error);
		}
		discard(slot);
		throw new QueryUnavailableError();
	}
	const [settings] = response.rows;
	if (response.rows.length !== 1 || settings?.synchronous !== 2 || settings.busy !== 0) {
		if (!refused) {
			discard(slot);
			throw new QueryUnavailableError();
		}
		release(state, slot);
		throw refused();
	}
}

/**
 * The internal protected-write capability, for the protected-write adapter only.
 *
 * Runs `operation` inside one `BEGIN IMMEDIATE` transaction on one worker of `executor`, waiting
 * for a worker in arrival order like any ordinary transaction, and commits it. Before `BEGIN
 * IMMEDIATE` it checks that worker's connection settings (`synchronous` FULL, `busy_timeout` 0) and
 * rejects with `lifetime.refused()` without opening a transaction when they differ.
 * Protected writes bypass the ordinary writer queue, so lock contention can fail fast.
 * During the protected lifetime, `signal` aborts when `lifetime.milliseconds` elapses before
 * the COMMIT has been sent, and the run then rejects with `lifetime.timeout()` once the transaction
 * has been rolled back. Unconfirmed rollback reports cleanup failure and retires the worker.
 * No statement of the run is sent after the expiry.
 * A COMMIT already sent is never cut short by the lifetime: its outcome is reported as it is,
 * including `SqliteCommitOutcomeUnknownError` when the worker is lost or the executor closes while
 * it is in flight.
 *
 * `executor` must be an executor this module created; anything else rejects with
 * `QueryUnavailableError`.
 */
export async function runSqliteProtectedTransaction<T>(
	executor: unknown,
	lifetime: ProtectedTransactionLifetime,
	operation: (transaction: ParameterizedSqliteExecutor, signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const state =
		typeof executor === "object" && executor !== null ? executorStates.get(executor) : undefined;
	if (!state) throw new QueryUnavailableError();
	if (
		!Number.isSafeInteger(lifetime.milliseconds) ||
		lifetime.milliseconds < 1 ||
		typeof lifetime.timeout !== "function" ||
		typeof lifetime.refused !== "function"
	)
		throw new TypeError("Invalid protected transaction lifetime");
	assertOutsideTransaction(state);
	const slot = await acquire(state);
	await assertTransactionSettings(state, slot, lifetime.refused);
	const token = newToken();
	await begin(state, slot, token, "immediate");
	return runProtectedOnTransaction(state, slot, token, lifetime, operation);
}

/**
 * The internal protected-READ capability (C2 preliminary route/admission/receipt read), for the
 * protected-write adapter only; no package entry point exports it.
 *
 * Runs `operation` inside one `BEGIN DEFERRED` transaction on one worker of `executor`, waiting for
 * a worker in arrival order like any ordinary transaction, and commits it. Exactly as
 * `runSqliteProtectedTransaction`, before any `BEGIN` it checks that worker's connection settings
 * (`synchronous` FULL, `busy_timeout` 0) on the slot that will run the read and rejects with
 * `refused()` without opening a transaction when they differ; a lost worker at that point means
 * nothing of the run happened (`QueryUnavailableError`). It carries NO write lifetime: the owning
 * protected write still opens its own `BEGIN IMMEDIATE` transaction and lifetime afterwards.
 *
 * `executor` must be an executor this module created; anything else rejects with
 * `QueryUnavailableError`.
 */
export async function runSqliteProtectedReadTransaction<T>(
	executor: unknown,
	refused: () => unknown,
	operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
): Promise<T> {
	const state =
		typeof executor === "object" && executor !== null ? executorStates.get(executor) : undefined;
	if (!state) throw new QueryUnavailableError();
	if (typeof refused !== "function") throw new TypeError("Invalid protected read refusal");
	assertOutsideTransaction(state);
	const slot = await acquire(state);
	await assertTransactionSettings(state, slot, refused);
	const token = newToken();
	await begin(state, slot, token, "deferred");
	return runOnTransaction(
		executor as object,
		state,
		slot,
		token,
		"deferred",
		"protected-read",
		() => false,
		operation,
	);
}

/**
 * Internal test seam, reached by this package's tests only (no entry point exports it): end now,
 * exactly as their timers would, the lifetime of every protected transaction of `executor` that is
 * still armed, that is whose COMMIT has not been sent. Returns how many it ended. A transaction
 * whose COMMIT was sent is no longer armed and is not affected. Anything other than an executor
 * this module created has none.
 */
export function expireProtectedTransactions(executor: unknown): number {
	const state =
		typeof executor === "object" && executor !== null ? executorStates.get(executor) : undefined;
	if (!state) return 0;
	const armed = [...state.armed];
	for (const expire of armed) expire();
	return armed.length;
}
