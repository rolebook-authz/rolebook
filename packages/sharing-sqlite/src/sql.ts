/**
 * The deliberately small SQL boundary used by this package. Drivers adapt their query API here;
 * the core adapter works with any matching executor. Statements use anonymous `?` parameters, one
 * statement per call, so bun:sqlite, better-sqlite3, node:sqlite, and libSQL all accept them.
 */
import {
	type MutationDeadline,
	remainingMutationBudget,
	waitWithinMutationBudget,
} from "@rolebook/sharing/internal/transaction-runtime";
import * as runtimeExports from "@rolebook/sharing/internal/transaction-runtime";
import { attestedWorkerTransaction } from "./bun-query-executor.js";
import { SqliteStatementInputError } from "./statement-input.js";

export type SqlValue = string | number | bigint | boolean | null | Uint8Array;
export type SqlRow = Readonly<Record<string, unknown>>;

export interface SqlResult<TRow extends SqlRow = SqlRow> {
	readonly rows: readonly TRow[];
	/**
	 * The number of rows returned when the statement returns rows (a SELECT or `RETURNING`
	 * clause), otherwise the driver's count of changed rows. Drivers disagree on whether that
	 * count includes foreign-key cascades and trigger writes, so the adapter never decides on it:
	 * every statement whose effect it checks has a `RETURNING` clause.
	 */
	readonly rowCount: number;
}

export interface SqliteTransactionOptions {
	/**
	 * `immediate` must issue `BEGIN IMMEDIATE`, taking the database write lock before the first
	 * statement. Every sharing mutation requires it. `deferred` (`BEGIN` or `BEGIN DEFERRED`)
	 * is used only for read snapshots.
	 */
	readonly behavior: "immediate" | "deferred";
}

export interface ParameterizedSqliteExecutor {
	query<TRow extends SqlRow = SqlRow>(
		sql: string,
		values?: readonly SqlValue[],
	): Promise<SqlResult<TRow>>;
	/**
	 * Run `operation` on one connection between `BEGIN IMMEDIATE`/`BEGIN DEFERRED` and `COMMIT`,
	 * rolling back when it throws. Implementations must not let another caller's statements run on
	 * that connection while the transaction is open, and must reject nested transactions.
	 */
	transaction<T>(
		options: SqliteTransactionOptions,
		operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
	): Promise<T>;
}

declare const immediateTransaction: unique symbol;

/**
 * A transaction acquired through `withImmediateTransaction`. The brand makes the lifecycle
 * interface require the write transaction which owns the application's resource mutation; a
 * standalone executor cannot accidentally be passed in.
 */
export type ImmediateSqliteTransaction = ParameterizedSqliteExecutor & {
	readonly [immediateTransaction]: true;
};

interface TransactionState {
	rollbackOnly?: { readonly error: unknown };
}

// Shared only by the retries of one bound withLifecycleTransaction call. Once a
// lifecycle invocation starts, retrying its caller would discard that invocation's pins.
interface LifecycleScope {
	readonly context: object;
	entered: boolean;
}

interface ScopedAttempt extends TransactionState {
	readonly executor: ParameterizedSqliteExecutor;
	readonly raw: ParameterizedSqliteExecutor;
	readonly behavior: SqliteTransactionOptions["behavior"];
	readonly owner: ReturnType<typeof attestedWorkerTransaction>;
	// Keep public SQL declarations usable with a peer predating the private protocol.
	bridge?: { poisoned(transaction: object): { readonly error: unknown } | undefined };
	readonly lifecycle?: LifecycleScope;
	verifiedLifecycle?: boolean;
	appliedLifecycle?: boolean;
	rollbackNonApplied?: boolean;
	pending: number;
}

// Only internal results recovered after rollback may yield to a queued statement failure.
// Track exact identities so ordinary application and verification errors stay untouched.
const recoverableOutcomes = new WeakSet<object>();

export function markRecoverableRollbackOutcome(outcome: object): void {
	recoverableOutcomes.add(outcome);
}

export function isRecoverableRollbackOutcome(error: unknown): boolean {
	return typeof error === "object" && error !== null && recoverableOutcomes.has(error);
}

/** The executor must roll back before the caller can receive this result. */
export class LifecycleRollbackOutcome {
	constructor(
		readonly lifecycle: LifecycleScope,
		readonly value: unknown,
	) {
		markRecoverableRollbackOutcome(this);
	}
}

export function markLifecycleApplied(
	executor: ParameterizedSqliteExecutor,
	tx: ImmediateSqliteTransaction,
): void {
	const attempt = attestedScopedTransaction(executor, tx, "immediate");
	if (attempt?.lifecycle) attempt.appliedLifecycle = true;
}

/** A recoverable rollback must never discard an earlier applied result. */
export function markLifecycleRollbackNonApplied(
	executor: ParameterizedSqliteExecutor,
	tx: ImmediateSqliteTransaction,
): boolean {
	const attempt = attestedScopedTransaction(executor, tx, "immediate");
	if (!attempt?.lifecycle) return false;
	attempt.verifiedLifecycle = false;
	attempt.rollbackNonApplied = true;
	return attempt.appliedLifecycle === true;
}

const scopes = new WeakMap<object, ScopedAttempt>();

/** Only the retry driver links a wrapper to its exact, still live worker attempt. */
export function attestedScopedTransaction(
	executor: ParameterizedSqliteExecutor,
	scoped: object,
	behavior: SqliteTransactionOptions["behavior"],
) {
	const attempt = scopes.get(scoped);
	if (
		!attempt?.owner ||
		attempt.executor !== executor ||
		attempt.behavior !== behavior ||
		attempt.rollbackOnly ||
		attempt.owner !== attestedWorkerTransaction(executor, attempt.raw, behavior)
	)
		return undefined;
	return attempt;
}

export function poisonScopedTransaction(scoped: object, error: unknown): void {
	const attempt = scopes.get(scoped);
	const state = attempt ?? transactionStates.get(scoped as ParameterizedSqliteExecutor);
	if (state) state.rollbackOnly ??= { error };
	attempt?.owner?.poison(error);
}

const transactionStates = new WeakMap<ParameterizedSqliteExecutor, TransactionState>();

/**
 * Unchecked compile-time assertion for drivers or ORMs that expose their own transaction type. It
 * does not inspect the transaction or register rollback-only state. Call it only after the
 * application has explicitly opened the transaction with `BEGIN IMMEDIATE`.
 *
 * Lifecycle `...InTransaction()` methods still require the transaction supplied by
 * `adapter.withLifecycleTransaction()`, which registers its rollback-only state.
 */
export function asImmediateSqliteTransaction(
	transaction: ParameterizedSqliteExecutor,
): ImmediateSqliteTransaction {
	return transaction as ImmediateSqliteTransaction;
}

/**
 * Whether `transaction` was opened by `withImmediateRetry`, so rollback-only state can be recorded
 * on it. A transaction the application opened itself and passed through
 * `asImmediateSqliteTransaction()` has none.
 */
export function isImmediateTransactionRegistered(transaction: ImmediateSqliteTransaction): boolean {
	return transactionStates.has(transaction);
}

/** Requires the safe wrapper when a module needs sticky rollback-only behavior. */
export function assertImmediateTransactionRegistered(
	transaction: ImmediateSqliteTransaction,
): void {
	if (!isImmediateTransactionRegistered(transaction)) {
		throw new TypeError("Lifecycle mutations require withLifecycleTransaction");
	}
}

/** Mark the current transaction so a swallowed lifecycle error still rolls back. */
export function markImmediateTransactionRollbackOnly(
	transaction: ImmediateSqliteTransaction,
	error: unknown,
): void {
	const state = transactionStates.get(transaction);
	if (!state) throw new TypeError("Expected a transaction created by withImmediateRetry");
	state.rollbackOnly ??= { error };
}

export interface ImmediateRetryOptions {
	/** Includes the first attempt. Defaults to ten attempts; at most 100. */
	readonly attempts?: number;
	/** Performs a positive backoff pause. Defaults to a timer; inject one for deterministic tests. */
	readonly wait?: (milliseconds: number) => Promise<void>;
	/**
	 * Milliseconds to pause before retry `retry` (1 for the first retry), from 0 to 1000. Defaults
	 * to capped exponential backoff with full jitter; return 0 to retry immediately.
	 */
	readonly backoffMs?: (retry: number) => number;
}

const DEFAULT_ATTEMPTS = 10;
const MAX_ATTEMPTS = 100;
const RETRY_BACKOFF_BASE_MS = 5;
const RETRY_BACKOFF_CAP_MS = 100;
const MAX_RETRY_BACKOFF_MS = 1_000;

/**
 * A whole number of milliseconds drawn uniformly from zero to 5 ms doubled per retry, capped at
 * 100 ms. Writers that found the database locked together would otherwise retry together and
 * collide again; randomizing the whole interval spreads them out.
 */
function jitteredRetryBackoffMs(retry: number): number {
	const ceiling = Math.min(RETRY_BACKOFF_CAP_MS, RETRY_BACKOFF_BASE_MS * 2 ** (retry - 1));
	return Math.floor(Math.random() * (ceiling + 1));
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED_SHAREDCACHE = 262;
const RETRYABLE_CODE = /^SQLITE_(BUSY(_[A-Z]+)?|LOCKED_SHAREDCACHE)$/;

function retryableResultCode(value: unknown): boolean {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		((value & 0xff) === SQLITE_BUSY || value === SQLITE_LOCKED_SHAREDCACHE)
	);
}

/** Whether one error object (not its causes) carries a busy result code. */
function busyErrorShape(error: object): boolean {
	const { code, errcode, rawCode, extendedCode } = error as {
		readonly code?: unknown;
		readonly errcode?: unknown;
		readonly rawCode?: unknown;
		readonly extendedCode?: unknown;
	};
	if (typeof code === "string" && RETRYABLE_CODE.test(code)) return true;
	if (typeof extendedCode === "string" && RETRYABLE_CODE.test(extendedCode)) return true;
	return (
		retryableResultCode(errcode) ||
		retryableResultCode(rawCode) ||
		retryableResultCode(extendedCode)
	);
}

/** How many `cause` links past the thrown error are inspected for a driver error. */
const MAX_CAUSE_DEPTH = 8;

/**
 * Error codes whose operation may have left work saved, or whose executor refuses to run anything
 * further: retrying could only repeat saved work or fail again.
 */
const NEVER_RETRIED_CODES: ReadonlySet<unknown> = new Set([
	"COMMIT_OUTCOME_UNKNOWN",
	"SQLITE_TRANSACTION_ENDED",
	"SQLITE_CLEANUP_FAILED",
	"SQLITE_EXECUTOR_RETIRED",
	"SQLITE_FOREIGN_TRANSACTION",
	"SQLITE_TRANSACTION_STATE_UNKNOWN",
]);

/**
 * Whether a driver error means another connection holds the write lock (`SQLITE_BUSY` and its
 * extended codes) or a shared-cache table lock (`SQLITE_LOCKED_SHAREDCACHE`). Safe to retry only
 * when the operation is idempotent. A plain `SQLITE_LOCKED` is not retried: outside shared cache it
 * reports a conflict within one connection (for example dropping a table a pending statement
 * reads), which waiting cannot resolve. Recognizes bun:sqlite, better-sqlite3, and libSQL (`code:
 * "SQLITE_BUSY"`), node:sqlite (`code: "ERR_SQLITE_ERROR"` with numeric `errcode`), and numeric
 * `rawCode`/`extendedCode` result codes. An executor built on an ORM may wrap the driver error as
 * `cause`, so the `cause` chain is walked too, to its end: the answer is "retryable" only when the
 * walk reaches the end within `MAX_CAUSE_DEPTH` causes with a busy error and no terminal one on
 * the way. A busy error wrapped around a terminal one, or the other way round, is not retried, and
 * neither is a chain the bound cuts short or a cyclic chain: a terminal error past the walk
 * cannot be ruled out. An error that throws when it is read (a getter, a proxy, a revoked proxy) is
 * not retried for the same reason. This never throws, so the caller can always pass the driver's
 * own rejection on.
 */
export function isRetryableBusyError(error: unknown): boolean {
	try {
		return busyErrorChain(error);
	} catch {
		return false;
	}
}

/** The walk behind `isRetryableBusyError`. It throws whatever reading the chain throws. */
function busyErrorChain(error: unknown): boolean {
	const seen = new Set<object>();
	let current: unknown = error;
	let busy = false;
	for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
		// The end of the chain, reached within the bound with no terminal error: the answer stands.
		if (!current || (typeof current !== "object" && typeof current !== "function")) return busy;
		// A cycle has no end, so a terminal error further on cannot be ruled out: never retried.
		if (seen.has(current)) return false;
		seen.add(current);
		const { MembershipBridgeError } = runtimeExports as Partial<typeof runtimeExports>;
		if (MembershipBridgeError && current instanceof MembershipBridgeError) return false;
		// An unknown commit outcome, a transaction ended outside the executor, a failed cleanup, a
		// retired executor and an unreadable transaction state. SQLite's own error after it rolled
		// the transaction back by itself is classified as usual: the executor stays usable and a
		// retry begins a new transaction.
		if ("code" in current && NEVER_RETRIED_CODES.has(current.code)) return false;
		if (busyErrorShape(current)) busy = true;
		current = (current as { readonly cause?: unknown }).cause;
	}
	if (!current || (typeof current !== "object" && typeof current !== "function")) return busy;
	// The bound cut the chain short: a terminal error further down cannot be ruled out, so it is
	// never retried, busy or not.
	return false;
}

/** How many errors of a `cause` chain `errorChainMessage` reads. */
const MAX_MESSAGE_DEPTH = 8;

/**
 * Whether an error, or one of its nearest causes, has a message that `matches`. An error that throws
 * when it is read has none, so the caller can always pass the driver's own rejection on.
 */
export function errorChainMessage(error: unknown, matches: (message: string) => boolean): boolean {
	try {
		let current = error;
		for (
			let depth = 0;
			depth < MAX_MESSAGE_DEPTH && current && typeof current === "object";
			depth += 1
		) {
			const { message } = current as { readonly message?: unknown };
			if (typeof message === "string" && matches(message)) return true;
			current = (current as { readonly cause?: unknown }).cause;
		}
	} catch {
		// Falls through: what cannot be read does not match.
	}
	return false;
}

function retrySettings(options: ImmediateRetryOptions) {
	const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
	const backoffMs = options.backoffMs ?? jitteredRetryBackoffMs;
	const wait = options.wait ?? defaultWait;
	if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) {
		throw new RangeError(
			`SQLite busy retry attempts must be an integer between 1 and ${MAX_ATTEMPTS}`,
		);
	}
	if (typeof backoffMs !== "function") {
		throw new TypeError("SQLite busy retry backoffMs must be a function");
	}
	if (typeof wait !== "function") throw new TypeError("SQLite busy retry wait must be a function");
	return { attempts, backoffMs, wait };
}

// Each alternative consumes a fixed shape (one whitespace character, one ';', one line comment, one
// block comment with no lazy body), so the repetition matches in linear time. A nested quantifier
// such as (?:\s+)* backtracks exponentially on leading whitespace.
const LEADING_TRIVIA = String.raw`^(?:\s|;|--[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*`;

/**
 * Whether the first keyword SQLite would prepare is one of `keywords`. Leading whitespace,
 * comments, and empty statements (`;`) are skipped, since SQLite skips them too before preparing
 * the next statement.
 */
export function leadingKeywordPattern(keywords: readonly string[]): RegExp {
	return new RegExp(`${LEADING_TRIVIA}(?:${keywords.join("|")})\\b`, "i");
}

export const TRANSACTION_CONTROL_KEYWORDS = [
	"BEGIN",
	"COMMIT",
	"END",
	"ROLLBACK",
	"SAVEPOINT",
	"RELEASE",
] as const;

/**
 * A statement that would begin, end, or nest a transaction. A transaction handed to a callback must
 * not run one: a callback that caught a lifecycle conflict could otherwise `COMMIT` the partial
 * state that rollback-only marking exists to discard.
 */
export const TRANSACTION_CONTROL = leadingKeywordPattern(TRANSACTION_CONTROL_KEYWORDS);

export function assertNotTransactionControl(sql: string): void {
	if (typeof sql !== "string") throw new SqliteStatementInputError("The SQL text must be a string");
	if (TRANSACTION_CONTROL.test(sql)) {
		throw new Error(
			"Transaction-control statements cannot run inside a managed SQLite transaction",
		);
	}
}

/**
 * The first statement of every transaction a shipped executor opens. It reads a `main` table, so
 * its first step opens the read snapshot (a deferred transaction otherwise takes it at the first
 * application statement) and checks the connection's cached schema against that snapshot,
 * reloading it when another connection changed it. Every later statement in the transaction is
 * then prepared against the schema it runs on. Drivers that name a statement's columns before its
 * first step (libSQL's client; node:sqlite's column count) would otherwise label the first
 * statement after another connection's `ALTER TABLE` with the columns of the old schema.
 */
export const SCHEMA_SNAPSHOT_SQL = "SELECT 1 FROM main.sqlite_schema LIMIT 1";

/**
 * A fresh forwarding identity for one attempt's transaction that refuses transaction-control
 * statements. Drivers may reuse one executor object for concurrent transactions, so per-attempt
 * identities also keep rollback-only state from leaking between them.
 */
function guardedTransaction(
	transaction: ParameterizedSqliteExecutor,
	assertOpen?: () => void,
): ParameterizedSqliteExecutor {
	let refusal: { error: unknown } | undefined;
	const scoped = Object.freeze({
		// Async, so a refused statement rejects like any other query instead of throwing in place.
		query: async (sql: string, values?: readonly SqlValue[]) => {
			assertOpen?.();
			if (refusal) throw refusal.error;
			try {
				assertNotTransactionControl(sql);
			} catch (error) {
				// This refusal never reaches the driver, so record it on the attempt here.
				refusal = { error };
				poisonScopedTransaction(scoped, error);
				throw error;
			}
			return transaction.query(sql, values);
		},
		async transaction<T>(
			options: SqliteTransactionOptions,
			run: (tx: ParameterizedSqliteExecutor) => Promise<T>,
		) {
			assertOpen?.();
			return transaction.transaction(options, run);
		},
	}) as ParameterizedSqliteExecutor;
	return scoped;
}

/**
 * Runs `run` again while it fails with a retryable busy error, under the validated retry policy
 * (attempts, backoff, wait) every SQLite retry uses. Internal: the transaction helpers and the
 * protected writer's worker-executor attempts.
 */
export async function retryBusy<T>(
	run: () => Promise<T>,
	options: ImmediateRetryOptions,
	deadline?: MutationDeadline,
	lifecycle?: LifecycleScope,
): Promise<T> {
	const { attempts, backoffMs, wait } = retrySettings(options);
	for (let attemptIndex = 0; attemptIndex < attempts; attemptIndex += 1) {
		// A bounded caller never starts an attempt once its budget is spent.
		remainingMutationBudget(deadline);
		try {
			return await run();
		} catch (error) {
			if (
				isRecoverableRollbackOutcome(error) ||
				lifecycle?.entered ||
				!isRetryableBusyError(error) ||
				attemptIndex === attempts - 1
			)
				throw error;
			const delay = backoffMs(attemptIndex + 1);
			if (!Number.isFinite(delay) || delay < 0 || delay > MAX_RETRY_BACKOFF_MS) {
				throw new RangeError(
					`SQLite busy retry backoffMs must return between 0 and ${MAX_RETRY_BACKOFF_MS} milliseconds`,
					{ cause: error },
				);
			}
			if (deadline) await waitWithinMutationBudget(deadline, delay, wait);
			else if (delay > 0) await wait(delay);
		}
	}
	throw new Error("Unreachable SQLite busy retry state");
}

/** Only this attempt's caller may recover the verified receipt after rollback. */
export class ReceiptRollbackOutcome<T> {
	constructor(readonly value: T) {
		markRecoverableRollbackOutcome(this);
	}
}

export async function withReceiptRetry<T>(
	executor: ParameterizedSqliteExecutor,
	behavior: SqliteTransactionOptions["behavior"],
	operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
	options: ImmediateRetryOptions = {},
	bound: boolean,
): Promise<T> {
	let outcome: ReceiptRollbackOutcome<T> | undefined;
	try {
		return await retryBusy(
			() =>
				executor.transaction({ behavior }, async (raw) => {
					// Check sticky errors and unfinished verification before requesting rollback.
					const result = await withRollbackOnlyState(raw, operation, executor, behavior);
					if (!bound) return result;
					outcome = new ReceiptRollbackOutcome(result);
					throw outcome;
				}),
			options,
		);
	} catch (error) {
		if (outcome && error === outcome) return outcome.value;
		throw error;
	}
}

/** Read snapshots: a retried `BEGIN DEFERRED` transaction. They never register as immediate transactions. */
export function withDeferredRetry<T>(
	executor: ParameterizedSqliteExecutor,
	operation: (transaction: ParameterizedSqliteExecutor) => Promise<T>,
	options: ImmediateRetryOptions = {},
): Promise<T> {
	return retryBusy(
		() =>
			executor.transaction({ behavior: "deferred" }, (raw) =>
				withRollbackOnlyState(raw, operation, executor, "deferred"),
			),
		options,
	);
}

/** Runs `operation` on an already guarded transaction with rollback-only state registered on it. */
async function withRollbackOnlyState<T>(
	transaction: ParameterizedSqliteExecutor,
	operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
	executor?: ParameterizedSqliteExecutor,
	behavior: SqliteTransactionOptions["behavior"] = "immediate",
	lifecycle?: LifecycleScope,
): Promise<T> {
	const scoped = guardedTransaction(
		transaction,
		behavior === "immediate"
			? () => {
					if (!transactionStates.has(scoped)) throw new Error("Transaction is closed");
				}
			: undefined,
	);
	const attempt: ScopedAttempt | undefined = executor && {
		executor,
		raw: transaction,
		behavior,
		pending: 0,
		...(lifecycle ? { lifecycle } : {}),
		owner: attestedWorkerTransaction(executor, transaction, behavior),
	};
	const state: TransactionState = attempt ?? {};
	if (attempt) scopes.set(scoped, attempt);
	if (behavior === "immediate") transactionStates.set(scoped, state);
	const assertComplete = () => {
		const failure =
			state.rollbackOnly ?? attempt?.bridge?.poisoned(scoped) ?? attempt?.owner?.poisoned();
		if (failure) throw failure.error;
		if (attempt?.pending) throw new Error("Unfinished membership verification");
	};
	try {
		let result: T;
		try {
			result = await operation(asImmediateSqliteTransaction(scoped));
		} catch (error) {
			if (isRecoverableRollbackOutcome(error)) assertComplete();
			throw error;
		}
		assertComplete();
		if (attempt?.lifecycle && !attempt.verifiedLifecycle) {
			if (attempt.rollbackNonApplied) throw new LifecycleRollbackOutcome(attempt.lifecycle, result);
			const { MembershipBridgeError } = runtimeExports as Partial<typeof runtimeExports>;
			if (!MembershipBridgeError) throw new TypeError("Membership bridge unavailable");
			throw new MembershipBridgeError("EVIDENCE_MISSING", "unverified lifecycle transaction");
		}
		return result;
	} finally {
		if (attempt?.bridge)
			(runtimeExports as Partial<typeof runtimeExports>).membershipBridgeV1?.clearPageScope(scoped);
		scopes.delete(scoped);
		transactionStates.delete(scoped);
	}
}

/**
 * Runs a unit of work in `BEGIN IMMEDIATE`, retrying `SQLITE_BUSY`. All adapter mutations include
 * idempotency records, so a retry cannot duplicate a committed mutation.
 */
export function withImmediateRetry<T>(
	executor: ParameterizedSqliteExecutor,
	operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
	options: ImmediateRetryOptions = {},
): Promise<T> {
	return withImmediateRetryWithin(executor, operation, options, undefined);
}

/**
 * Internal: `withImmediateRetry` whose attempts and pauses spend `deadline`, a mutation budget; it
 * never starts an attempt or a pause the budget cannot cover.
 */
export function withImmediateRetryWithin<T>(
	executor: ParameterizedSqliteExecutor,
	operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
	options: ImmediateRetryOptions,
	deadline: MutationDeadline | undefined,
	lifecycle?: LifecycleScope,
): Promise<T> {
	return retryBusy(
		() =>
			executor.transaction({ behavior: "immediate" }, (tx) =>
				withRollbackOnlyState(tx, operation, executor, "immediate", lifecycle),
			),
		options,
		deadline,
		lifecycle,
	);
}

/**
 * One attempt of `withImmediateRetry` on a `BEGIN IMMEDIATE` transaction the caller already
 * opened: the same guarded identity and rollback-only state, without opening or retrying anything.
 * Internal: the protected-write path uses it inside the worker executor's protected transaction.
 */
export function runImmediateAttempt<T>(
	transaction: ParameterizedSqliteExecutor,
	operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
): Promise<T> {
	return withRollbackOnlyState(transaction, operation);
}

/**
 * Runs caller-owned application and sharing work in one retried `BEGIN IMMEDIATE` transaction.
 * Lifecycle methods accept only the transaction handed to this callback; work performed after the
 * callback commits is deliberately outside their atomicity guarantee.
 */
export function withImmediateTransaction<T>(
	executor: ParameterizedSqliteExecutor,
	operation: (transaction: ImmediateSqliteTransaction) => Promise<T>,
	options: ImmediateRetryOptions = {},
): Promise<T> {
	return withImmediateRetry(executor, operation, options);
}

function defaultWait(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
