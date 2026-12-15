import { types } from "node:util";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import {
	type MutationDeadline,
	remainingMutationBudget,
	waitWithinMutationBudget,
} from "@rolebook/sharing/internal/transaction-runtime";
import * as runtime from "@rolebook/sharing/internal/transaction-runtime";
/**
 * The deliberately small SQL boundary used by this package.  Drivers/ORMs adapt
 * their query API here; the sharing package never imports a PostgreSQL driver.
 */
import { StoppedMutationError } from "./errors.js";
import {
	attestedPgBoundTransaction,
	openPgBoundTransaction,
	poisonPgBoundTransaction,
} from "./pg-executor.js";

const BridgeError = Reflect.get(runtime, "MembershipBridgeError") as
	| typeof runtime.MembershipBridgeError
	| undefined;

/** A parameter may also be a text array for bounded PostgreSQL `ANY` lookups. */
export type SqlValue = string | number | boolean | Date | null | readonly string[];
export type SqlRow = Readonly<Record<string, unknown>>;

export interface SqlResult<TRow extends SqlRow = SqlRow> {
	readonly rows: readonly TRow[];
	readonly rowCount: number;
}

export interface PostgresTransactionOptions {
	/** Sharing mutations require serializable isolation for the revocation fence. */
	readonly isolationLevel: "serializable";
}

export interface ParameterizedSqlExecutor {
	query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values?: readonly SqlValue[],
	): Promise<SqlResult<TRow>>;
	transaction<T>(
		options: PostgresTransactionOptions,
		operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	): Promise<T>;
}

declare const serializableTransaction: unique symbol;

/**
 * A transaction acquired through `withSerializableTransaction`. The brand makes
 * the lifecycle interface require the transaction which owns the application's
 * resource mutation; a standalone executor cannot accidentally be passed in.
 */
export type SerializablePostgresTransaction = ParameterizedSqlExecutor & {
	readonly [serializableTransaction]: true;
};

/**
 * `instanceof` without letting the inspected value replace itself: a Proxy, or an object whose
 * prototype chain reaches one, may throw from `getPrototypeOf`. Such a value is no instance.
 */
export function safeInstanceOf<T>(
	value: unknown,
	constructor: abstract new (...args: never[]) => T,
): value is T {
	try {
		return value instanceof constructor;
	} catch {
		return false;
	}
}

const rollbackOutcomes = new WeakSet<object>();

// Recovered only by the caller that requested this particular rollback.
export class RollbackOutcome<T> {
	constructor(readonly value: T) {
		rollbackOutcomes.add(this);
	}
}

/** Recognised by identity, so inspecting a caller's thrown value never runs its traps. */
export function isRollbackOutcome(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if (rollbackOutcomes.has(error)) return true;
	if (types.isProxy(error)) return false;
	return safeInstanceOf(error, StoppedMutationError);
}

interface TransactionState {
	rollbackOnly?: { readonly error: unknown };
}

const transactionStates = new WeakMap<ParameterizedSqlExecutor, TransactionState>();

/**
 * Unchecked compile-time assertion for ORM adapters that expose their own
 * transaction type. It does not inspect isolation or register transaction
 * state. Call it only after the application has explicitly opened a
 * PostgreSQL SERIALIZABLE transaction.
 *
 * This is not a way to opt an arbitrary ORM transaction into lifecycle work:
 * lifecycle `...InTransaction()` methods require the transaction supplied by
 * `adapter.withLifecycleTransaction()`, which registers its rollback-only
 * state.
 */
export function asSerializablePostgresTransaction(
	transaction: ParameterizedSqlExecutor,
): SerializablePostgresTransaction {
	return transaction as SerializablePostgresTransaction;
}

/**
 * Whether `transaction` was opened by `withSerializableRetry`, so rollback-only state can be
 * recorded on it. A transaction the application opened itself and passed through
 * `asSerializablePostgresTransaction()` has none.
 */
export function isSerializableTransactionRegistered(
	transaction: SerializablePostgresTransaction,
): boolean {
	return transactionStates.has(transaction);
}

/** Requires the safe wrapper when a module needs sticky rollback-only behavior. */
export function assertSerializableTransactionRegistered(
	transaction: SerializablePostgresTransaction,
): void {
	if (!isSerializableTransactionRegistered(transaction)) {
		throw new TypeError("Lifecycle mutations require withLifecycleTransaction");
	}
}

/** Mark the current SERIALIZABLE transaction so a swallowed lifecycle error still rolls back. */
export function markSerializableTransactionRollbackOnly(
	transaction: SerializablePostgresTransaction,
	error: unknown,
): void {
	const state = transactionStates.get(transaction);
	if (!state) throw new TypeError("Expected a transaction created by withSerializableRetry");
	state.rollbackOnly ??= { error };
}

export interface SerializableRetryOptions {
	/** Includes the first attempt. Defaults to three attempts. */
	readonly attempts?: number;
	/** Performs a positive backoff pause. Defaults to a timer; inject one for deterministic tests. */
	readonly wait?: (milliseconds: number) => Promise<void>;
	/**
	 * Milliseconds to pause before retry `retry` (1 for the first retry), from 0 to 1000. Defaults
	 * to capped exponential backoff with full jitter; return 0 to retry immediately.
	 */
	readonly backoffMs?: (retry: number) => number;
}

const RETRY_BACKOFF_BASE_MS = 5;
const RETRY_BACKOFF_CAP_MS = 50;
const MAX_RETRY_BACKOFF_MS = 1_000;

/**
 * A whole number of milliseconds drawn uniformly from zero to 5 ms doubled per retry, capped at
 * 50 ms. Transactions that failed serialization against each other would otherwise restart
 * together and are likely to collide again; randomizing the whole interval spreads them out.
 */
function jitteredRetryBackoffMs(retry: number): number {
	const ceiling = Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BACKOFF_BASE_MS * 2 ** (retry - 1));
	return Math.floor(Math.random() * (ceiling + 1));
}

/** How many `cause` links past the thrown error are inspected for a driver error. */
const MAX_CAUSE_DEPTH = 8;

/**
 * PostgreSQL SQLSTATEs which are safe to retry only when the operation is idempotent. An executor
 * built on an ORM may wrap the driver error (Drizzle's `DrizzleQueryError` carries it as `cause`),
 * so the `cause` chain is walked too: at most `MAX_CAUSE_DEPTH` links, and never twice through
 * one object, so a cyclic chain ends like any other.
 */
export function isRetryableSerializationError(error: unknown): boolean {
	const seen = new Set<object>();
	let current: unknown = error;
	// A throwing prototype, `code` or `cause` is not retryable; the caller keeps its own value.
	try {
		for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
			if (!current || typeof current !== "object" || seen.has(current)) return false;
			if (BridgeError && current instanceof BridgeError) return false;
			seen.add(current);
			const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
			if (code === "COMMIT_OUTCOME_UNKNOWN") return false;
			if (code === "40001" || code === "40P01") return true;
			current = cause;
		}
	} catch {
		return false;
	}
	return false;
}

/**
 * The isolation check sent as the first statement of every adapter-opened transaction on an
 * executor that has not verified isolation itself. `SHOW` is a utility statement: unlike a
 * `SELECT`, it does not take the transaction's SERIALIZABLE snapshot, so a `LOCK TABLE` the
 * operation issues next still precedes the snapshot.
 */
export const TRANSACTION_ISOLATION_SQL = "SHOW transaction_isolation";

/**
 * Executors that verify SERIALIZABLE themselves, on the transaction's own connection, right after
 * `BEGIN` (`createPgExecutor`). Internal: not exported from the package entry point.
 */
const isolationVerifiedExecutors = new WeakSet<ParameterizedSqlExecutor>();

export function registerIsolationVerifiedExecutor(executor: ParameterizedSqlExecutor): void {
	isolationVerifiedExecutors.add(executor);
}

/**
 * Fails closed with `ConsistencyUnavailableError("unsupported_isolation")` unless the live
 * transaction reports `serializable`. An executor wrapper that drops or ignores the
 * `isolationLevel` option would otherwise run sharing mutations at READ COMMITTED, where the
 * revocation fence silently stops fencing.
 */
export async function assertSerializableIsolation(
	transaction: ParameterizedSqlExecutor,
): Promise<void> {
	const result = await transaction.query(TRANSACTION_ISOLATION_SQL);
	if (result.rows.length !== 1 || result.rows[0]?.transaction_isolation !== "serializable") {
		throw new ConsistencyUnavailableError("unsupported_isolation");
	}
}

/**
 * One `executor.transaction({ isolationLevel: "serializable" })` call whose isolation is verified
 * inside the transaction before `operation` runs. No retry, no rollback-only state.
 */
export function openSerializableTransaction<T>(
	executor: ParameterizedSqlExecutor,
	operation: (transaction: SerializablePostgresTransaction, bounded?: boolean) => Promise<T>,
): Promise<T> {
	return executor.transaction({ isolationLevel: "serializable" }, async (transaction) => {
		if (!isolationVerifiedExecutors.has(executor)) await assertSerializableIsolation(transaction);
		return operation(transaction);
	});
}

/**
 * Runs a unit of work under SERIALIZABLE isolation. All adapter mutations include
 * idempotency records, so a retry cannot duplicate a committed mutation. The live
 * transaction's isolation is checked before the unit of work runs, whatever the executor.
 */
export async function withSerializableRetry<T>(
	executor: ParameterizedSqlExecutor,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	options: SerializableRetryOptions = {},
): Promise<T> {
	return serializableRetry(executor, (transaction) => operation(transaction), options);
}

const scopedOwners = new WeakMap<object, SerializablePostgresTransaction>();

export function attestedScopedPgTransaction(
	executor: ParameterizedSqlExecutor,
	scoped: object,
): boolean {
	const raw = scopedOwners.get(scoped);
	return raw !== undefined && attestedPgBoundTransaction(executor, raw);
}

export function poisonScopedPgTransaction(scoped: ParameterizedSqlExecutor, error: unknown): void {
	const state = transactionStates.get(scoped);
	if (state) state.rollbackOnly ??= { error };
	const raw = scopedOwners.get(scoped);
	if (raw) poisonPgBoundTransaction(raw, error);
}

/** How a bounded retry opens each attempt; `bounded` reports a native transaction timeout. */
export interface BoundedRetry {
	readonly deadline?: MutationDeadline;
	/** A caller-supplied lifecycle callback cannot re-open a pinned invocation on retry. */
	readonly lifecycle?: { pinned: boolean };
	/** Optional peer seam. Keep new Sharing types out of the public declaration graph. */
	readonly bridge?: { poisoned(tx: object): { readonly error: unknown } | undefined };
	readonly open: <T>(
		executor: ParameterizedSqlExecutor,
		operation: (transaction: SerializablePostgresTransaction, bounded: boolean) => Promise<T>,
		deadline?: MutationDeadline,
	) => Promise<T>;
}

/**
 * `withSerializableRetry`, optionally bounded: with `bounded`, every attempt is opened by its
 * `open`, no attempt starts and no pause runs once the budget is spent, and a pause that would
 * outlast it is refused before it starts. Internal.
 */
export async function serializableRetry<T>(
	executor: ParameterizedSqlExecutor,
	operation: (transaction: SerializablePostgresTransaction, bounded: boolean) => Promise<T>,
	options: SerializableRetryOptions = {},
	bounded?: BoundedRetry,
): Promise<T> {
	const attempts = options.attempts ?? 3;
	const backoffMs = options.backoffMs ?? jitteredRetryBackoffMs;
	const wait = options.wait ?? defaultWait;
	if (!Number.isInteger(attempts) || attempts < 1 || attempts > 10) {
		throw new RangeError("Serializable retry attempts must be an integer between 1 and 10");
	}
	if (typeof backoffMs !== "function") {
		throw new TypeError("Serializable retry backoffMs must be a function");
	}
	if (typeof wait !== "function") throw new TypeError("Serializable retry wait must be a function");
	const open = bounded?.open ?? openSerializableTransaction;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		remainingMutationBudget(bounded?.deadline);
		try {
			return await open(
				executor,
				async (transaction, boundedAttempt = false) => {
					const state: TransactionState = {};
					// Drivers may reuse one executor object for concurrent transactions. Give
					// each attempt its own forwarding identity so rollback-only state cannot
					// leak between them.
					const assertOpen = () => {
						if (!transactionStates.has(scoped)) throw new Error("Transaction is closed");
						if (scopedOwners.has(scoped)) {
							const poisoned = bounded?.bridge?.poisoned(scoped);
							if (poisoned) poisonScopedPgTransaction(scoped, poisoned.error);
							if (state.rollbackOnly) throw state.rollbackOnly.error;
						}
					};
					const scoped: ParameterizedSqlExecutor = Object.freeze<ParameterizedSqlExecutor>({
						async query<TRow extends SqlRow>(sql: string, values?: readonly SqlValue[]) {
							assertOpen();
							return transaction.query<TRow>(sql, values);
						},
						async transaction(options, run) {
							assertOpen();
							return transaction.transaction(options, run);
						},
					}) as ParameterizedSqlExecutor;
					transactionStates.set(scoped, state);
					try {
						if (
							open === openPgBoundTransaction &&
							attestedPgBoundTransaction(executor, transaction)
						)
							scopedOwners.set(scoped, transaction);
						const assertComplete = () => {
							assertOpen();
							if (scopedOwners.has(scoped)) attestedPgBoundTransaction(executor, transaction);
							if (state.rollbackOnly !== undefined) throw state.rollbackOnly.error;
						};
						try {
							const result = await operation(
								asSerializablePostgresTransaction(scoped),
								boundedAttempt,
							);
							assertComplete();
							return result;
						} catch (error) {
							if (isRollbackOutcome(error)) assertComplete();
							throw error;
						}
					} finally {
						scopedOwners.delete(scoped);
						transactionStates.delete(scoped);
					}
				},
				bounded?.deadline,
			);
		} catch (error) {
			if (
				isRollbackOutcome(error) ||
				bounded?.lifecycle?.pinned ||
				!isRetryableSerializationError(error) ||
				attempt === attempts - 1
			)
				throw error;
			const delay = backoffMs(attempt + 1);
			if (!Number.isFinite(delay) || delay < 0 || delay > MAX_RETRY_BACKOFF_MS) {
				throw new RangeError(
					`Serializable retry backoffMs must return between 0 and ${MAX_RETRY_BACKOFF_MS} milliseconds`,
					{ cause: error },
				);
			}
			if (bounded?.deadline) await waitWithinMutationBudget(bounded.deadline, delay, wait);
			else if (delay > 0) await wait(delay);
		}
	}
	throw new Error("Unreachable serializable retry state");
}

/**
 * Runs caller-owned application and sharing work in one retried SERIALIZABLE
 * transaction. Lifecycle methods accept only the transaction handed to this
 * callback; work performed after the callback commits is deliberately outside
 * their atomicity guarantee.
 */
export function withSerializableTransaction<T>(
	executor: ParameterizedSqlExecutor,
	operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
	options: SerializableRetryOptions = {},
): Promise<T> {
	return withSerializableRetry(executor, operation, options);
}

function defaultWait(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
