import type { ParameterizedSqlExecutor } from "./sql.js";

/** One generated migration step: a stable name and the SQL it runs. */
export interface PostgresMigrationStep {
	readonly name: string;
	readonly sql: string;
	/**
	 * When set, `applyPostgresMigrations` runs this inside the step's own transaction instead of
	 * sending `sql`. Steps that omit it are unchanged.
	 */
	readonly apply?: (executor: Pick<ParameterizedSqlExecutor, "query">) => Promise<void>;
}

export interface ApplyPostgresMigrationsOptions {
	/**
	 * Milliseconds one step may wait for a table lock before PostgreSQL cancels it (SQLSTATE 55P03)
	 * and the step is rolled back and retried. An integer from 1 to 600000; defaults to 5000.
	 */
	readonly lockTimeoutMs?: number;
	/**
	 * Attempts per step, the first included, when it times out on a lock, deadlocks, or fails
	 * serialization. An integer from 1 to 20; defaults to 5.
	 */
	readonly attempts?: number;
	/**
	 * Milliseconds to pause before retry `retry` (1 for the first retry), from 0 to 60000. Defaults
	 * to 1000 ms doubled per retry, capped at 30000 ms, so a busy table gets time to drain.
	 */
	readonly backoffMs?: (retry: number) => number;
	/** Performs a positive pause. Defaults to a timer; inject one for deterministic tests. */
	readonly wait?: (milliseconds: number) => Promise<void>;
}

/**
 * Thrown by `applyPostgresMigrations()` for the first step that did not commit. Every earlier step
 * committed; this one rolled back whole. Its `cause` is the driver error. Every generated step is
 * idempotent, so fix the cause (or wait for the busy table) and run the whole list again.
 */
export class PostgresMigrationError extends Error {
	readonly code = "POSTGRES_MIGRATION_FAILED" as const;
	/** The `name` of the step that failed. */
	readonly step: string;
	/** Attempts made for that step, the failing one included. */
	readonly attempts: number;
	/** The PostgreSQL SQLSTATE of the driver error, when it carried one. */
	readonly sqlState: string | undefined;

	constructor(step: string, attempts: number, cause: unknown) {
		const state = sqlStateOf(cause);
		const detail = cause instanceof Error ? cause.message : String(cause);
		super(
			`rolebook migration step ${step} failed after ${attempts} attempt${attempts === 1 ? "" : "s"}${state ? ` (SQLSTATE ${state})` : ""}: ${detail}`,
			{ cause },
		);
		this.name = "PostgresMigrationError";
		this.step = step;
		this.attempts = attempts;
		this.sqlState = state;
	}
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const MAX_LOCK_TIMEOUT_MS = 600_000;
const DEFAULT_ATTEMPTS = 5;
const MAX_ATTEMPTS = 20;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_CAUSE_DEPTH = 8;

/** Lock timeout, deadlock, and serialization failure: the step rolled back whole and may rerun. */
const RETRYABLE_STATES = new Set(["55P03", "40P01", "40001"]);

/** The SQLSTATE on `error` or on an error in its `cause` chain (ORMs wrap driver errors). */
export function sqlStateOf(error: unknown): string | undefined {
	const seen = new Set<object>();
	let current: unknown = error;
	for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
		if (!current || typeof current !== "object" || seen.has(current)) return undefined;
		seen.add(current);
		const { code, cause } = current as { readonly code?: unknown; readonly cause?: unknown };
		if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
		current = cause;
	}
	return undefined;
}

function defaultBackoffMs(retry: number): number {
	return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (retry - 1));
}

function defaultWait(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Apply generated migration steps (`createResourceSharingMigrations()`,
 * `createPolicyStoreMigrations()`) in order, each as its own short transaction, so a step that
 * must lock a table holds that lock only until the step commits rather than until the whole list
 * does.
 *
 * Each step is sent as one parameterless `executor.query()` call, prefixed with
 * `SET LOCAL lock_timeout`. PostgreSQL runs a multi-statement simple query as one implicit
 * transaction at the server's default isolation (`READ COMMITTED`), which rolls back whole on any
 * error; so the executor's `query()` must send a call without values as a simple query, as
 * node-postgres and postgres.js `unsafe()` do. A driver that prepares every call refuses the first
 * multi-statement step before anything runs. A step whose lock wait exceeds `lockTimeoutMs`, or
 * that deadlocks, is retried after a backoff instead of queueing every later query on that table
 * behind it. Any other error, or the last failed attempt, throws `PostgresMigrationError`; the
 * steps before it stay committed, which is safe because every step is idempotent and validates
 * the existing schema before it changes anything, and the next run resumes where this one stopped.
 *
 * Run one migration process at a time.
 *
 * A step with `apply` does not send `sql`. The hook runs in one transaction so catalog admission
 * can take a savepoint: the executor's `transaction()` when it has one, otherwise `BEGIN`/`COMMIT`
 * on a single connection. Lock timeout and the retry rules above still apply to that step.
 */
type MigrationExecutor = Pick<ParameterizedSqlExecutor, "query"> &
	Partial<Pick<ParameterizedSqlExecutor, "transaction">>;

async function runMigrationHook(
	executor: MigrationExecutor,
	apply: NonNullable<PostgresMigrationStep["apply"]>,
	lockTimeoutMs: number,
): Promise<void> {
	const run = async (query: Pick<ParameterizedSqlExecutor, "query">) => {
		await query.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
		await apply(query);
	};
	if (typeof executor.transaction === "function") {
		await executor.transaction({ isolationLevel: "serializable" }, async (tx) => {
			await run(tx);
		});
		return;
	}
	await executor.query("BEGIN");
	try {
		await run(executor);
		await executor.query("COMMIT");
	} catch (error) {
		try {
			await executor.query("ROLLBACK");
		} catch {
			// The connection may already be aborted; the original error is the step failure.
		}
		throw error;
	}
}

export async function applyPostgresMigrations(
	executor: MigrationExecutor,
	steps: readonly PostgresMigrationStep[],
	options: ApplyPostgresMigrationsOptions = {},
): Promise<void> {
	const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
	const backoffMs = options.backoffMs ?? defaultBackoffMs;
	const wait = options.wait ?? defaultWait;
	if (
		!Number.isInteger(lockTimeoutMs) ||
		lockTimeoutMs < 1 ||
		lockTimeoutMs > MAX_LOCK_TIMEOUT_MS
	) {
		throw new RangeError(
			`Migration lockTimeoutMs must be an integer between 1 and ${MAX_LOCK_TIMEOUT_MS}`,
		);
	}
	if (!Number.isInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) {
		throw new RangeError(`Migration attempts must be an integer between 1 and ${MAX_ATTEMPTS}`);
	}
	if (typeof backoffMs !== "function")
		throw new TypeError("Migration backoffMs must be a function");
	if (typeof wait !== "function") throw new TypeError("Migration wait must be a function");
	if (!Array.isArray(steps)) throw new TypeError("Migration steps must be an array");
	for (const step of steps) {
		if (!step || typeof step.name !== "string" || typeof step.sql !== "string") {
			throw new TypeError("Each migration step must have a string name and sql");
		}
		if (step.apply !== undefined && typeof step.apply !== "function") {
			throw new TypeError("Migration step apply must be a function");
		}
	}
	const prefix = `SET LOCAL lock_timeout = '${lockTimeoutMs}ms';\n`;
	// Deduplicate delegated-authority steps by `(schema, tablePrefix)` (encoded in the step name
	// `delegated-authority:${schema}:${tablePrefix}:v1`) so concatenating migrations for N resource
	// descriptors sharing one delegation table family does not run N redundant ACCESS EXCLUSIVE
	// admission probes. Conflicting SQL under the same step name fails closed.
	const delegationSqlByName = new Map<string, string>();
	const effectiveSteps: PostgresMigrationStep[] = [];
	for (const step of steps) {
		if (step.apply === undefined && step.name.startsWith("delegated-authority:")) {
			const previous = delegationSqlByName.get(step.name);
			if (previous !== undefined) {
				if (previous !== step.sql) {
					throw new TypeError(`Conflicting delegation migration steps for ${step.name}`);
				}
				continue;
			}
			delegationSqlByName.set(step.name, step.sql);
		}
		effectiveSteps.push(step);
	}
	for (const step of effectiveSteps) {
		for (let attempt = 1; ; attempt += 1) {
			try {
				if (step.apply) await runMigrationHook(executor, step.apply, lockTimeoutMs);
				else await executor.query(`${prefix}${step.sql}`);
				break;
			} catch (error) {
				const state = sqlStateOf(error);
				if (state === undefined || !RETRYABLE_STATES.has(state) || attempt >= attempts) {
					throw new PostgresMigrationError(step.name, attempt, error);
				}
				const delay = backoffMs(attempt);
				if (!Number.isFinite(delay) || delay < 0 || delay > MAX_BACKOFF_MS) {
					throw new RangeError(
						`Migration backoffMs must return between 0 and ${MAX_BACKOFF_MS} milliseconds`,
						{ cause: error },
					);
				}
				if (delay > 0) await wait(delay);
			}
		}
	}
}
