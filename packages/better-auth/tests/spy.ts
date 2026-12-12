/** One recorded statement: where it ran (`outer`, or the numbered transaction) and in what order. */
export interface TraceEntry {
	readonly seq: number;
	/** `"outer"` for the wrapped executor itself, `"tx1"`, `"tx2"`… for each transaction it opened. */
	readonly scope: string;
	readonly sql: string;
	readonly values: readonly unknown[] | undefined;
}

/** A one-shot barrier run after a matching query has returned, before its caller sees the result. */
export interface AfterQueryBarrier {
	readonly match: (entry: TraceEntry) => boolean;
	readonly run: (entry: TraceEntry, result: unknown) => Promise<void>;
}

/**
 * Counts and records every statement an executor is asked to run, without changing it: statements
 * on the executor itself and statements on every transaction executor it hands to a transaction
 * callback (recursively, for nested transactions).
 */
export interface ExecutorSpy<T> {
	readonly executor: T;
	/** Every statement, outer and transaction-scoped, in order. */
	readonly statements: string[];
	/** The same statements with their scope and order. */
	readonly trace: TraceEntry[];
	readonly transactions: { count: number };
	/**
	 * Awaited once, after the first query matching `match` has completed successfully and before its
	 * result is returned, to interleave a concurrent commit at a known point of the caller's work.
	 */
	afterNextQuery: AfterQueryBarrier | undefined;
	/** Statements that change schema. */
	ddl(): string[];
	reset(): void;
}

const DDL = /^\s*(CREATE|ALTER|DROP|RENAME)\b/i;

interface SqlExecutorLike {
	query(sql: string, values?: readonly never[]): Promise<unknown>;
	transaction(options: never, operation: never): Promise<unknown>;
}

export function spyExecutor<T extends SqlExecutorLike>(inner: T): ExecutorSpy<T> {
	const statements: string[] = [];
	const trace: TraceEntry[] = [];
	const transactions = { count: 0 };
	const spy = { afterNextQuery: undefined as AfterQueryBarrier | undefined };
	let seq = 0;
	let opened = 0;
	const record = (scope: string, sql: string, values?: readonly unknown[]): TraceEntry => {
		const entry = {
			seq: ++seq,
			scope,
			sql,
			values: values === undefined ? undefined : [...values],
		};
		statements.push(sql);
		trace.push(entry);
		return entry;
	};
	// Arguments, results and errors pass through unchanged (the very same result object, the very
	// same rejection); only the callback's transaction executor is replaced by a recording forwarder
	// over the very same driver transaction.
	const wrap = (target: SqlExecutorLike, scope: string): SqlExecutorLike => ({
		query(sql: string, values?: readonly never[]) {
			const entry = record(scope, sql, values);
			const barrier = spy.afterNextQuery;
			if (barrier === undefined || !barrier.match(entry)) return target.query(sql, values);
			spy.afterNextQuery = undefined;
			return target.query(sql, values).then(async (result) => {
				await barrier.run(entry, result);
				return result;
			});
		},
		async transaction(options: never, operation: never) {
			if (scope === "outer") transactions.count += 1;
			const callback = operation as unknown as (transaction: SqlExecutorLike) => Promise<unknown>;
			return target.transaction(options, ((transaction: SqlExecutorLike) => {
				opened += 1;
				return callback(wrap(transaction, `tx${opened}`));
			}) as never);
		},
	});
	const executor = wrap(inner, "outer") as unknown as T;
	return {
		executor,
		statements,
		trace,
		transactions,
		get afterNextQuery() {
			return spy.afterNextQuery;
		},
		set afterNextQuery(barrier) {
			spy.afterNextQuery = barrier;
		},
		ddl: () => statements.filter((sql) => DDL.test(sql)),
		reset() {
			statements.length = 0;
			trace.length = 0;
			transactions.count = 0;
		},
	};
}

interface PoolClientLike {
	query(sql: unknown, values?: unknown): Promise<unknown>;
	release(error?: Error | boolean): void;
	on?(event: "error", listener: (error: Error) => void): unknown;
	removeListener?(event: "error", listener: (error: Error) => void): unknown;
}

const CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/**
 * The same recording as `spyExecutor`, one level lower: a pool whose checked-out connections record
 * every statement. For the Drizzle storage arm, where the kit builds its own executor over the pool.
 * A statement between a connection's `BEGIN` and its `COMMIT`/`ROLLBACK` has the scope of that
 * transaction (`tx1`, `tx2`, ...); transaction control statements themselves are not recorded, and
 * `transactions.count` counts `BEGIN`s.
 */
export function spyPool<T extends { connect(): Promise<unknown> }>(
	inner: T,
): Omit<ExecutorSpy<never>, "executor"> & { readonly pool: T } {
	const statements: string[] = [];
	const trace: TraceEntry[] = [];
	const transactions = { count: 0 };
	const spy = { afterNextQuery: undefined as AfterQueryBarrier | undefined };
	let seq = 0;
	let opened = 0;
	const wrapClient = (client: PoolClientLike) => {
		let scope = "outer";
		const forward: PoolClientLike = {
			query(sql: unknown, values?: unknown) {
				if (typeof sql !== "string") return client.query(sql, values);
				if (CONTROL.test(sql)) {
					if (/^\s*BEGIN\b/i.test(sql)) {
						transactions.count += 1;
						opened += 1;
						scope = `tx${opened}`;
					} else if (/^\s*(COMMIT|ROLLBACK)\s*$/i.test(sql)) scope = "outer";
					return client.query(sql, values);
				}
				const entry: TraceEntry = {
					seq: ++seq,
					scope,
					sql,
					values: Array.isArray(values) ? [...values] : undefined,
				};
				statements.push(sql);
				trace.push(entry);
				const barrier = spy.afterNextQuery;
				if (barrier === undefined || !barrier.match(entry)) return client.query(sql, values);
				spy.afterNextQuery = undefined;
				return client.query(sql, values).then(async (result) => {
					await barrier.run(entry, result);
					return result;
				});
			},
			release: (error) => client.release(error),
			...(client.on === undefined
				? {}
				: {
						on: (event: "error", listener: (error: Error) => void) => client.on?.(event, listener),
						removeListener: (event: "error", listener: (error: Error) => void) =>
							client.removeListener?.(event, listener),
					}),
		};
		return forward;
	};
	// A plain object, not a Proxy: `createPgExecutor` refuses proxies.
	const pool = {
		connect: async () => wrapClient((await inner.connect()) as PoolClientLike),
	} as unknown as T;
	return {
		pool,
		statements,
		trace,
		transactions,
		get afterNextQuery() {
			return spy.afterNextQuery;
		},
		set afterNextQuery(barrier) {
			spy.afterNextQuery = barrier;
		},
		ddl: () => statements.filter((sql) => DDL.test(sql)),
		reset() {
			statements.length = 0;
			trace.length = 0;
			transactions.count = 0;
		},
	};
}
