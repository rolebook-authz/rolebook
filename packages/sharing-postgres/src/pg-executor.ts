import { types } from "node:util";
import { ConsistencyUnavailableError, RolebookConfigurationError } from "@rolebook/sharing";
import {
	type MutationDeadline,
	MutationDeadlineExceededError,
	remainingMutationBudget,
} from "@rolebook/sharing/internal/transaction-runtime";
import { StoppedMutationError } from "./errors.js";
import type {
	ParameterizedSqlExecutor,
	SerializablePostgresTransaction,
	SqlResult,
	SqlRow,
	SqlValue,
} from "./sql.js";
import {
	asSerializablePostgresTransaction,
	isRollbackOutcome,
	registerIsolationVerifiedExecutor,
	safeInstanceOf,
	TRANSACTION_ISOLATION_SQL,
} from "./sql.js";

/** Structural pg.Pool boundary: consumers retain ownership of pool lifecycle. */
export interface PgPoolConnection {
	query(
		sql: string,
		values?: unknown[],
	): Promise<{
		rows: Record<string, unknown>[];
		rowCount: number | null;
		command?: string;
	}>;
	release(error?: Error | boolean): void;
	/** Event-emitting driver wrappers must forward both methods from the checked-out client. */
	on?(event: "error", listener: (error: Error) => void): unknown;
	removeListener?(event: "error", listener: (error: Error) => void): unknown;
}

export interface PgPoolSource {
	connect(): Promise<PgPoolConnection>;
}

export class DetachedPostgresTransactionError extends Error {
	readonly code = "GUARD_DETACHED" as const;
	constructor() {
		super("The transaction callback has ended");
		this.name = "DetachedPostgresTransactionError";
	}
}

export class PostgresTransactionRolledBackError extends Error {
	readonly code = "TRANSACTION_ROLLED_BACK" as const;
	constructor() {
		super("PostgreSQL rolled the transaction back instead of committing");
		this.name = "PostgresTransactionRolledBackError";
	}
}

function captureValues(values: readonly SqlValue[]): unknown[] {
	return values.map((value) =>
		value instanceof Date ? new Date(value.getTime()) : Array.isArray(value) ? [...value] : value,
	);
}

const commitOutcomeUnknownErrors = new WeakSet<object>();

/** A failed COMMIT acknowledgement cannot be safely interpreted as a rollback. */
export class PostgresCommitOutcomeUnknownError extends Error {
	readonly code = "COMMIT_OUTCOME_UNKNOWN" as const;
	constructor(cause: unknown) {
		super("Commit outcome is unknown; reconcile a durable receipt before retrying", { cause });
		this.name = "PostgresCommitOutcomeUnknownError";
		commitOutcomeUnknownErrors.add(this);
	}
}

/**
 * Server-reported transaction rejection, as opposed to a lost acknowledgement. An error whose
 * `code` cannot be read reports no rejection, so its outcome stays unknown.
 */
export function commitWasRejected(error: unknown): boolean {
	try {
		const code = (error as { code?: unknown } | null)?.code;
		return (
			typeof code === "string" &&
			(code === "40001" ||
				code === "40P01" ||
				code === "55P03" ||
				code === "57014" ||
				/^23[0-9A-Z]{3}$/.test(code))
		);
	} catch {
		return false;
	}
}

/**
 * Observe server/session failures which arrive while no query promise is pending. The returned
 * function stops observing; `false` means the listener may still be attached.
 */
function observeClientErrors(client: PgPoolConnection, listener: (error: Error) => void) {
	if (!client.on && !client.removeListener) return undefined;
	if (typeof client.on !== "function" || typeof client.removeListener !== "function")
		throw new TypeError("Driver error events require both on and removeListener");
	const remove = client.removeListener;
	client.on("error", listener);
	return () => {
		try {
			remove.call(client, "error", listener);
			return true;
		} catch {
			// It must not replace the outcome that is already decided; the client is destroyed instead.
			return false;
		}
	};
}

/**
 * Stop observing a checked-out client, then release it. A client whose listener could not be
 * removed is destroyed, never reused. A release that throws surfaces only when there is no primary
 * error for it to mask. `booleanArg` releases a healthy client with `false`, not `undefined`.
 */
function finishClient(
	client: { release(discard?: boolean): void },
	discard: boolean,
	stopObserving: (() => boolean) | undefined,
	hasPrimaryError: boolean,
	booleanArg: boolean,
): void {
	const detached = stopObserving ? stopObserving() : true;
	const destroy = discard || !detached;
	const arg = booleanArg ? destroy : destroy ? true : undefined;
	if (!hasPrimaryError) {
		client.release(arg);
		return;
	}
	try {
		client.release(arg);
	} catch {
		// The primary error is the one the caller must see.
	}
}

/**
 * Application-owned tenant context for PostgreSQL row-level security on application tables.
 *
 * Every transaction the executor opens (including read-page transactions) issues
 * `SET LOCAL "<namespace>"."<name>" = …` before any caller SQL runs. Rolebook never generates
 * RLS policies; the application owns them and Core remains the authorization evaluator.
 */
export interface PgTenantRlsContext {
	/**
	 * Application-owned custom PostgreSQL placeholder setting `<namespace>.<name>` (for example
	 * `"app.tenant_id"`). Both segments must match `/^[a-z][a-z0-9_]{0,30}$/`; the reserved
	 * namespaces `"pg"`, `"rolebook"` and `"plpgsql"` are refused. Choose a namespace that does not
	 * collide with installed PostgreSQL extensions.
	 */
	readonly setting: string;
	/**
	 * Returns the authoritative tenant ID for the current execution context (for example from
	 * `AsyncLocalStorage`), or `undefined` when no tenant context is active. It is called without a
	 * receiver. `undefined` always issues `SET LOCAL … = ''` (the empty-string deny sentinel), so a
	 * session-level `SET` or `ALTER ROLE … SET` default on a pooled connection never leaks into the
	 * transaction. Any other value must be a 1..128 character, well-formed string without control
	 * characters, or the transaction is rolled back with a `TypeError`.
	 */
	readonly getTenantId: () => string | undefined;
}

export interface CreatePgExecutorOptions {
	/** Issue a transaction-local tenant setting at the start of every executor-opened transaction. */
	readonly tenantRlsContext?: PgTenantRlsContext;
}

const TENANT_SETTING = /^([a-z][a-z0-9_]{0,30})\.([a-z][a-z0-9_]{0,30})$/;
const RESERVED_SETTING_NAMESPACES: ReadonlySet<string> = new Set(["pg", "rolebook", "plpgsql"]);
// oxlint-disable-next-line no-control-regex -- a tenant value must not hold C0 controls or DEL.
const TENANT_CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;
/** In Unicode mode a surrogate class matches only unpaired surrogates. */
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;
const MAX_TENANT_ID_LENGTH = 128;

/** Own enumerable data properties of a plain object, limited to `allowed`; `undefined` otherwise. */
export function captureOwnData(
	value: unknown,
	allowed: readonly string[],
): Record<string, unknown> | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value) || types.isProxy(value))
		return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const captured = Object.create(null) as Record<string, unknown>;
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== "string" || !allowed.includes(key)) return undefined;
		const descriptor = Object.getOwnPropertyDescriptor(value, key) as PropertyDescriptor;
		if (!Object.hasOwn(descriptor, "value") || !descriptor.enumerable) return undefined;
		captured[key] = descriptor.value;
	}
	return captured;
}

/** Validate options once; returns the per-transaction `SET LOCAL` builder, if any. */
function tenantSettingStatement(options: unknown): (() => string) | undefined {
	if (options === undefined) return undefined;
	const captured = captureOwnData(options, ["tenantRlsContext"]);
	if (!captured) throw new TypeError("Invalid createPgExecutor options");
	const context = captured.tenantRlsContext;
	if (context === undefined) return undefined;
	const fields = captureOwnData(context, ["setting", "getTenantId"]);
	if (!fields || !("setting" in fields) || !("getTenantId" in fields))
		throw new TypeError("Invalid tenant RLS context");
	const { setting, getTenantId } = fields;
	const match = typeof setting === "string" ? TENANT_SETTING.exec(setting) : null;
	if (!match || RESERVED_SETTING_NAMESPACES.has(match[1] as string))
		throw new TypeError("Invalid tenant RLS context setting");
	if (typeof getTenantId !== "function")
		throw new TypeError("Tenant RLS context getTenantId must be a function");
	// Both segments are lowercase [a-z0-9_] identifiers, so quoting needs no escaping.
	const target = `SET LOCAL "${match[1]}"."${match[2]}" = `;
	const read = getTenantId as () => unknown;
	return () => {
		const tenantId: unknown = Reflect.apply(read, undefined, []);
		if (tenantId === undefined) return `${target}''`;
		if (
			typeof tenantId !== "string" ||
			tenantId.length < 1 ||
			tenantId.length > MAX_TENANT_ID_LENGTH ||
			TENANT_CONTROL_CHARACTER.test(tenantId) ||
			UNPAIRED_SURROGATE.test(tenantId)
		)
			throw new TypeError("Invalid tenant RLS context value");
		// E'' escapes are independent of standard_conforming_strings.
		return `${target}E'${tenantId.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
	};
}

/** Whether a mutation transaction runs under a server-enforced `transaction_timeout`. */
export interface PgMutationTransactionInfo {
	readonly bounded: boolean;
}
const BOUNDED: PgMutationTransactionInfo = Object.freeze({ bounded: true });
const UNBOUNDED: PgMutationTransactionInfo = Object.freeze({ bounded: false });

/** The PostgreSQL releases whose native `transaction_timeout` this package has verified: 17 and 18. */
export function provenServerVersion(version: unknown): boolean {
	return (
		typeof version === "number" &&
		Number.isInteger(version) &&
		version >= 170000 &&
		version < 190000
	);
}

/**
 * The fewest whole milliseconds a bounded transaction starts with: `lock_timeout` stays below
 * `statement_timeout`, which stays below `transaction_timeout`, and none of them may be `0`.
 */
export const MIN_BOUNDED_BUDGET_MS = 3;

/**
 * The server's version, read inside the transaction before the waits the session already has. A
 * transaction-mode pooler may run anything sent before `BEGIN` on another server connection.
 */
export const SERVER_VERSION_SQL = "SHOW server_version_num";
/**
 * Stops a `transaction_timeout` timer the session's own setting started at `BEGIN`. PostgreSQL 17
 * and 18 start the timer when the setting becomes positive inside a transaction, but never restart
 * a running one, so a shorter `SET LOCAL` alone would leave the longer timer in force.
 */
export const DISARM_TRANSACTION_TIMEOUT_SQL = "SET LOCAL transaction_timeout = 0";
export const LOCAL_INNER_BOUNDS_SQL =
	"SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true)";

const DURATION = /^(\d+)\s*(us|ms|s|min|h|d)?$/;
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
	us: 0.001,
	ms: 1,
	s: 1_000,
	min: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/** Whole milliseconds of a PostgreSQL duration setting as `current_setting` prints it; 0 is off. */
export function settingMilliseconds(value: unknown): number {
	const match = typeof value === "string" ? DURATION.exec(value.trim()) : null;
	if (!match) throw new ConsistencyUnavailableError("unsupported_isolation");
	const milliseconds = Number(match[1]) * (DURATION_UNIT_MS[match[2] ?? "ms"] as number);
	// A positive setting below one millisecond is still a bound: it is kept at 1, never 0.
	return milliseconds > 0 ? Math.max(1, Math.floor(milliseconds)) : 0;
}

interface SessionBounds {
	readonly proven: boolean;
	readonly transactionMs: number;
	readonly statementMs: number;
	readonly lockMs: number;
}

function sessionBounds(row: Record<string, unknown> | undefined): SessionBounds {
	const version = typeof row?.version === "string" ? Number(row.version) : row?.version;
	const proven = provenServerVersion(version) && typeof row?.transaction_timeout === "string";
	return {
		proven,
		transactionMs: proven ? settingMilliseconds(row?.transaction_timeout) : 0,
		statementMs: settingMilliseconds(row?.statement_timeout),
		lockMs: settingMilliseconds(row?.lock_timeout),
	};
}

/** The stricter of an existing setting (0: none) and the budget's bound. */
function clamp(existing: number, bound: number): number {
	return existing > 0 ? Math.min(existing, bound) : bound;
}

interface LocalBounds {
	readonly transactionMs: number;
	readonly statementMs: number;
	readonly lockMs: number;
	/** The session's own timer is running and would outlast the budget: stop it, then set ours. */
	readonly disarm: boolean;
}

/**
 * The budget just before `BEGIN` is sent, rounded up: with the rounded-down budget read later, the
 * time a session's own timer has been running is never understated. Fails closed before `BEGIN`
 * when the budget is already below the minimum for a bounded transaction.
 */
function budgetBeforeBegin(deadline: MutationDeadline | undefined): number {
	if (!deadline) return Number.POSITIVE_INFINITY;
	const remaining = deadline.remainingMs();
	if (!Number.isFinite(remaining) || Math.floor(remaining) < MIN_BOUNDED_BUDGET_MS)
		throw new MutationDeadlineExceededError();
	return Math.ceil(remaining);
}

/**
 * The transaction-local bounds for what is left now of the budget and of the session's own timer,
 * which has run since `BEGIN`. That timer is replaced only while it would outlast the budget, so a
 * shorter configured limit is never extended. PostgreSQL reads `0` as no limit: when the limits
 * leave no room for three positive, strictly ordered bounds, the transaction is refused.
 */
function localBounds(
	session: SessionBounds,
	deadline: MutationDeadline,
	atBegin: number,
): LocalBounds {
	const budget = remainingMutationBudget(deadline, MIN_BOUNDED_BUDGET_MS);
	const own =
		session.transactionMs > 0
			? session.transactionMs - Math.max(0, atBegin - budget)
			: Number.POSITIVE_INFINITY;
	const transactionMs = Math.min(own, budget);
	const statementMs = clamp(session.statementMs, transactionMs - 1);
	const lockMs = clamp(session.lockMs, statementMs - 1);
	if (!(transactionMs >= 1 && statementMs >= 1 && lockMs >= 1)) unsupported();
	return {
		transactionMs,
		statementMs,
		lockMs,
		disarm: session.transactionMs > 0 && own > budget,
	};
}

/**
 * Read the session's own waits and set the transaction-local ones; `true` when the native
 * `transaction_timeout` is armed. Every statement is `SHOW` or `SET LOCAL`: unlike `SELECT`,
 * neither takes the SERIALIZABLE snapshot, so the caller can still lock a table before its first
 * read. A server that is not verified has no `transaction_timeout` to rely on, and `SHOW` of it
 * could fail: it gets the inner bounds only, or `unproven` refuses it.
 */
async function armLocalBounds(
	run: (sql: string) => Promise<{ readonly rows: readonly Record<string, unknown>[] }>,
	deadline: MutationDeadline,
	atBegin: number,
	unproven?: () => never,
): Promise<boolean> {
	const show = async (name: string) => (await run(`SHOW ${name}`)).rows[0]?.[name];
	const version = Number((await run(SERVER_VERSION_SQL)).rows[0]?.server_version_num);
	const verified = provenServerVersion(version);
	if (!verified) unproven?.();
	const session = sessionBounds({
		version,
		...(verified ? { transaction_timeout: await show("transaction_timeout") } : {}),
		statement_timeout: await show("statement_timeout"),
		lock_timeout: await show("lock_timeout"),
	});
	if (!session.proven) unproven?.();
	// Read after BEGIN and the settings: our timer starts now, not when BEGIN ran.
	let local = localBounds(session, deadline, atBegin);
	if (session.proven) {
		if (local.disarm) {
			await run(DISARM_TRANSACTION_TIMEOUT_SQL);
			local = localBounds(session, deadline, atBegin);
		}
		await run(`SET LOCAL transaction_timeout = '${local.transactionMs}ms'`);
	}
	await run(`SET LOCAL statement_timeout = '${local.statementMs}ms'`);
	await run(`SET LOCAL lock_timeout = '${local.lockMs}ms'`);
	return session.proven;
}

/**
 * A connection within the budget. One that arrives after the budget ran out is discarded, never
 * used and never returned clean.
 */
async function acquireWithin<T extends { release(discard: boolean): void }>(
	pool: { connect(): Promise<T> },
	deadline: MutationDeadline,
): Promise<T> {
	const remaining = remainingMutationBudget(deadline, MIN_BOUNDED_BUDGET_MS);
	const pending = Promise.resolve().then(() => pool.connect());
	let timer: ReturnType<typeof setTimeout> | undefined;
	let late = false;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			late = true;
			reject(new MutationDeadlineExceededError());
		}, remaining);
	});
	try {
		return await Promise.race([pending, timeout]);
	} catch (error) {
		if (late)
			pending.then(
				(client) => client.release(true),
				() => {},
			);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

type BoundClient = PgPoolConnection & {
	readonly pipeline?: unknown;
	getTransactionStatus?(): string | null;
};

type ObservedPool = PgPoolSource & {
	readonly options?: { readonly pipeline?: unknown };
	on?(event: string, listener: (...args: object[]) => void): unknown;
	removeListener?(event: string, listener: (...args: object[]) => void): unknown;
};

const claimed = new WeakSet<object>();
// A release followed by a new acquire of the same object is a different checkout.
const announcements = new WeakMap<object, { current: WeakMap<object, number>; serial: number }>();

function unsupported(): never {
	throw new ConsistencyUnavailableError("unsupported_isolation");
}

function observeCheckouts(pool: ObservedPool) {
	if (pool.options?.pipeline) unsupported();
	if (typeof pool.on !== "function" || typeof pool.removeListener !== "function") unsupported();
	const existing = announcements.get(pool);
	if (existing) return existing;
	const observed = { current: new WeakMap<object, number>(), serial: 0 };
	const acquire = (client: object) => {
		if (client && typeof client === "object") observed.current.set(client, ++observed.serial);
	};
	pool.on("acquire", acquire);
	try {
		pool.on("release", (_error, client) => {
			observed.current.delete(client);
		});
	} catch (error) {
		pool.removeListener("acquire", acquire);
		throw error;
	}
	announcements.set(pool, observed);
	return observed;
}

async function claimCheckout(pool: PgPoolSource) {
	const observation = observeCheckouts(pool);
	const initial = observation.serial;
	const current = observation.current;
	const client: BoundClient = await pool.connect();
	const ticket = current.get(client);
	if (
		!client ||
		typeof client !== "object" ||
		types.isProxy(client) ||
		claimed.has(client) ||
		!ticket ||
		ticket <= initial ||
		typeof client.release !== "function"
	)
		unsupported();
	claimed.add(client);
	const owns = () => current.get(client) === ticket;
	// Only the freshly announced checkout is ours to discard, including on a failed probe.
	try {
		if (
			typeof client.query !== "function" ||
			client.pipeline !== false ||
			typeof client.getTransactionStatus !== "function" ||
			client.getTransactionStatus() !== "I"
		)
			unsupported();
	} catch (error) {
		claimed.delete(client);
		if (owns()) client.release(true);
		throw error;
	}
	return {
		client,
		owns,
		release(discard: boolean) {
			claimed.delete(client);
			if (owns()) client.release(discard);
		},
	};
}

type BoundOperation<T> = (
	transaction: SerializablePostgresTransaction,
	bounded: boolean,
) => Promise<T>;
const boundOpeners = new WeakMap<
	ParameterizedSqlExecutor,
	<T>(operation: BoundOperation<T>, deadline?: MutationDeadline) => Promise<T>
>();
const boundOwners = new WeakMap<
	object,
	{
		readonly executor: ParameterizedSqlExecutor;
		readonly healthy: () => void;
		readonly poison: (error: unknown) => void;
	}
>();

export function openPgBoundTransaction<T>(
	executor: ParameterizedSqlExecutor,
	operation: BoundOperation<T>,
	deadline?: MutationDeadline,
): Promise<T> {
	const open = boundOpeners.get(executor);
	if (!open) unsupported();
	return open(operation, deadline);
}

export function attestedPgBoundTransaction(
	executor: ParameterizedSqlExecutor,
	raw: object,
): boolean {
	const owner = boundOwners.get(raw);
	if (!owner || owner.executor !== executor) return false;
	owner.healthy();
	return true;
}

export function poisonPgBoundTransaction(raw: object, error: unknown): void {
	boundOwners.get(raw)?.poison(error);
}

// Only fixed, single statements enter this port. Skip empty statements and nested PostgreSQL
// comments in one pass. Session settings and PREPARE are reserved entirely to the owner.
function assertBoundStatement(sql: string): void {
	let i = 0;
	while (i < sql.length) {
		if (/[\s;]/.test(sql.charAt(i))) i++;
		else if (sql.startsWith("--", i)) {
			i += 2;
			while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") i++;
		} else if (sql.startsWith("/*", i)) {
			i += 2;
			let depth = 1;
			while (depth && i < sql.length) {
				if (sql.startsWith("/*", i)) {
					depth++;
					i += 2;
				} else if (sql.startsWith("*/", i)) {
					depth--;
					i += 2;
				} else i++;
			}
			if (depth) unsupported();
		} else break;
	}
	const statement = sql.slice(i).trimEnd();
	if (
		/^(?:begin|start|commit|end|rollback|abort|savepoint|release|prepare|set|reset|discard)\b/i.test(
			statement,
		) ||
		statement.slice(0, -1).includes(";")
	)
		unsupported();
}

async function synchronize(client: BoundClient, deadline?: MutationDeadline) {
	const limit = Math.min(2000, remainingMutationBudget(deadline));
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			client.query(""),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new MutationDeadlineExceededError()), limit);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * One checked-out pg client per transaction, no retries, no nested transactions.
 * This is an executor, NOT an authorization guard. Arbitrary SQL is trusted
 * application code and must not issue COMMIT/ROLLBACK or change isolation.
 *
 * With `tenantRlsContext`, every executor-opened transaction sets the tenant setting with
 * `SET LOCAL` after its isolation check and before caller SQL. Standalone `query()` never sets it.
 */
export function createPgExecutor(
	pool: PgPoolSource,
	options?: CreatePgExecutorOptions,
): ParameterizedSqlExecutor {
	if (types.isProxy(pool) || typeof pool?.connect !== "function")
		throw new RolebookConfigurationError(
			"INVALID_POOL",
			"createPgExecutor requires the original pool source",
		);
	const tenantSql = tenantSettingStatement(options);
	const result = <TRow extends SqlRow>(value: {
		rows: Record<string, unknown>[];
		rowCount: number | null;
	}): SqlResult<TRow> => ({ rows: value.rows as TRow[], rowCount: value.rowCount ?? 0 });

	const executor: ParameterizedSqlExecutor = Object.freeze({
		async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
			const parameters = captureValues(values);
			const client = await pool.connect();
			let failed: { error: Error } | undefined;
			let primaryFailed = false;
			let stopObserving: (() => boolean) | undefined;
			try {
				stopObserving = observeClientErrors(client, (error) => {
					failed ??= { error };
				});
				const value = await client.query(sql, parameters);
				if (failed) throw failed.error;
				return result<TRow>(value);
			} catch (error) {
				primaryFailed = true;
				throw error;
			} finally {
				finishClient(client, failed !== undefined, stopObserving, primaryFailed, false);
			}
		},
		async transaction<T>(
			options: { readonly isolationLevel: "serializable" },
			operation: (transaction: SerializablePostgresTransaction) => Promise<T>,
		): Promise<T> {
			if (options.isolationLevel !== "serializable") {
				throw new ConsistencyUnavailableError("unsupported_isolation");
			}
			return runTransaction((transaction) => operation(transaction), undefined);
		},
	});
	/**
	 * One transaction on one checked-out client. With `deadline` it is the bounded mutation path:
	 * the connection wait is bounded by the budget, and on a verified PostgreSQL 17 or 18 server a
	 * transaction-local `transaction_timeout` no longer than the budget is armed beside a shorter
	 * `statement_timeout` and a shorter still `lock_timeout`, before any caller SQL. The budget is
	 * checked again around every statement and before COMMIT. Nothing is set
	 * on the session: under a transaction-mode pooler, statements outside the transaction can run
	 * on a server connection that other clients use.
	 */
	async function runTransaction<T>(
		operation: (
			transaction: SerializablePostgresTransaction,
			info: PgMutationTransactionInfo,
		) => Promise<T>,
		deadline: MutationDeadline | undefined,
	): Promise<T> {
		const client = deadline ? await acquireWithin(pool, deadline) : await pool.connect();
		let active = false;
		let started = false;
		let discard = false;
		let committing = false;
		let primaryFailed = false;
		let failed: { error: unknown } | undefined;
		const inFlight = new Set<Promise<unknown>>();
		const assertHealthy = () => {
			if (failed) throw failed.error;
		};
		/** Healthy and within the budget; a spent budget is sticky, so it can never commit. */
		const check = () => {
			assertHealthy();
			try {
				remainingMutationBudget(deadline);
			} catch (error) {
				failed ??= { error };
				throw error;
			}
		};
		/** One of the transaction's own statements after BEGIN, before any caller SQL. */
		const setup = async (sql: string, values?: unknown[]) => {
			check();
			const answer = await client.query(sql, values);
			check();
			return answer;
		};
		let stopObserving: (() => boolean) | undefined;
		const tx = asSerializablePostgresTransaction(
			Object.freeze({
				query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
					const run = (async () => {
						if (!active) throw new DetachedPostgresTransactionError();
						let query: ReturnType<PgPoolConnection["query"]> | undefined;
						try {
							check();
							// Reading a parameter can throw. Like a rejected statement, that is sticky.
							const parameters = captureValues(values);
							// Register before invoking the driver, including drivers that throw
							// synchronously. Shutdown must drain every accepted query.
							query = Promise.resolve().then(() => {
								check();
								return client.query(sql, parameters);
							});
							inFlight.add(query);
							const answer = await query;
							check();
							return result<TRow>(answer);
						} catch (error) {
							failed ??= { error };
							throw error;
						} finally {
							if (query) inFlight.delete(query);
						}
					})();
					// Observe the caller-visible promise too: callback failure may skip
					// its intended await. Awaiting run still receives the original error.
					void run.catch(() => {});
					return run;
				},
				async transaction(): Promise<never> {
					if (!active) throw new DetachedPostgresTransactionError();
					const error = new TypeError("Nested transactions are unsupported");
					failed ??= { error };
					throw error;
				},
			}),
		);
		let info: PgMutationTransactionInfo = UNBOUNDED;
		try {
			stopObserving = observeClientErrors(client, (error) => {
				failed ??= { error };
				active = false;
				discard = true;
			});
			assertHealthy();
			const atBegin = budgetBeforeBegin(deadline);
			await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
			started = true;
			if (deadline && (await armLocalBounds(setup, deadline, atBegin))) info = BOUNDED;
			const isolation = await setup(TRANSACTION_ISOLATION_SQL);
			if (isolation.rows[0]?.transaction_isolation !== "serializable") {
				throw new ConsistencyUnavailableError("unsupported_isolation");
			}
			if (tenantSql) {
				let setLocalSql: string;
				try {
					setLocalSql = tenantSql();
				} catch (error) {
					// Never return a connection whose tenant context could not be established.
					discard = true;
					throw error;
				}
				// SET LOCAL takes no snapshot, so the callback can still lock a table before its first read.
				await setup(setLocalSql);
			}
			check();
			active = true;
			checkedTransactions.add(tx);
			const value = await operation(tx, info);
			active = false;
			if (inFlight.size > 0) throw new TypeError("Transaction queries must be awaited");
			check();
			committing = true;
			const completion = await client.query("COMMIT");
			assertHealthy();
			if (completion.command === "ROLLBACK") {
				committing = false;
				throw new PostgresTransactionRolledBackError();
			}
			return value;
		} catch (error) {
			primaryFailed = true;
			active = false;
			// A callback may have thrown or returned while a query was outstanding.
			// Never race a driver's pending query with ROLLBACK or pool release.
			const drained = await Promise.allSettled(inFlight);
			if (drained.some((value) => value.status === "rejected")) discard = true;
			if (started && (!committing || commitWasRejected(error))) {
				try {
					await client.query("ROLLBACK");
				} catch (rollbackError) {
					discard = true;
					if (safeInstanceOf(error, StoppedMutationError)) throw rollbackError;
				}
			} else {
				discard = true;
			}
			if (committing && !commitWasRejected(error)) {
				discard = true;
				throw new PostgresCommitOutcomeUnknownError(error);
			}
			throw error;
		} finally {
			active = false;
			finishClient(client, discard, stopObserving, primaryFailed, true);
		}
	}
	// Membership verification has a separate owner. No general transaction or page lease is
	// upgraded, even when it happens to have exactly the same isolation and executor.
	async function runBound<T>(
		operation: BoundOperation<T>,
		deadline?: MutationDeadline,
	): Promise<T> {
		if (!isPgExecutorForPool(executor, pool)) unsupported();
		const checkout = deadline
			? await acquireWithin({ connect: () => claimCheckout(pool) }, deadline)
			: await claimCheckout(pool);
		const { client, owns } = checkout;
		let active = false;
		let started = false;
		let committing = false;
		let discard = false;
		let primaryFailed = false;
		let stop: (() => boolean) | undefined;
		let failed: { error: unknown } | undefined;
		let scopedFailure: { error: unknown } | undefined;
		const poison = (error: unknown) => {
			failed ??= { error };
		};
		const status = (expected: "T" | "I") => {
			if (
				!owns() ||
				client.pipeline !== false ||
				typeof client.getTransactionStatus !== "function" ||
				client.getTransactionStatus() !== expected
			) {
				discard = true;
				unsupported();
			}
		};
		const check = (expected: "T" | "I") => {
			if (failed) throw failed.error;
			status(expected);
			remainingMutationBudget(deadline);
		};
		const healthy = () => {
			if (!active) throw new DetachedPostgresTransactionError();
			check("T");
		};
		const statement = async (sql: string, parameters?: unknown[]) => {
			check("T");
			const answer = await client.query(sql, parameters);
			check("T");
			return answer;
		};
		const inFlight = new Set<Promise<unknown>>();
		const tx = asSerializablePostgresTransaction(
			Object.freeze({
				query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
					const busy = inFlight.size !== 0;
					const run = Promise.resolve().then(async () => {
						healthy();
						if (busy) throw new TypeError("Bound queries must be sequential");
						assertBoundStatement(sql);
						const answer = await statement(sql, captureValues(values));
						healthy();
						return result<TRow>(answer);
					});
					inFlight.add(run);
					void run.then(
						() => inFlight.delete(run),
						(error) => {
							poison(error);
							inFlight.delete(run);
						},
					);
					return run;
				},
				async transaction(): Promise<never> {
					healthy();
					const error = new TypeError("Nested transactions are unsupported");
					poison(error);
					throw error;
				},
			}),
		);
		try {
			stop = observeClientErrors(client, (error) => {
				discard = true;
				poison(error);
			});
			check("I");
			await synchronize(client, deadline);
			check("I");
			const atBegin = budgetBeforeBegin(deadline);
			const begin = await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE");
			if (begin.command !== "BEGIN") unsupported();
			status("T");
			started = true;
			if (deadline) await armLocalBounds(statement, deadline, atBegin, unsupported);
			const isolation = await statement(TRANSACTION_ISOLATION_SQL);
			const mode = await statement("SHOW transaction_read_only");
			if (
				isolation.rows.length !== 1 ||
				isolation.rows[0]?.transaction_isolation !== "serializable" ||
				mode.rows.length !== 1 ||
				mode.rows[0]?.transaction_read_only !== "off"
			)
				unsupported();
			if (tenantSql) await statement(tenantSql());
			active = true;
			healthy();
			boundOwners.set(tx, {
				executor,
				healthy,
				poison(error) {
					scopedFailure ??= { error };
					poison(error);
				},
			});
			const value = await operation(tx, deadline !== undefined);
			healthy();
			active = false;
			if (inFlight.size) throw new TypeError("Transaction queries must be awaited");
			committing = true;
			const completion = await client.query("COMMIT");
			if (failed) throw new PostgresCommitOutcomeUnknownError(failed.error);
			status("I");
			if (completion.command === "ROLLBACK") {
				committing = false;
				started = false;
				throw new PostgresTransactionRolledBackError();
			}
			if (completion.command !== "COMMIT") unsupported();
			return value;
		} catch (error) {
			primaryFailed = true;
			active = false;
			await Promise.allSettled(inFlight);
			if (committing && !commitWasRejected(error)) {
				discard = true;
				// Identity, not instanceof: an application's thrown Proxy cannot run a trap here.
				if (typeof error === "object" && error !== null && commitOutcomeUnknownErrors.has(error))
					throw error;
				throw new PostgresCommitOutcomeUnknownError(error);
			}
			if (started && owns()) {
				try {
					const state = client.getTransactionStatus?.();
					if (state !== "T" && state !== "E") unsupported();
					const rolledBack = await client.query("ROLLBACK");
					if (rolledBack.command !== "ROLLBACK") unsupported();
					status("I");
				} catch (rollbackError) {
					discard = true;
					if (isRollbackOutcome(error)) throw rollbackError;
				}
			} else {
				discard = true;
				if (isRollbackOutcome(error)) unsupported();
			}
			// A queued query can invalidate a recoverable result. Preserve genuine callback
			// exceptions, including non-Error values, when draining or rolling back fails.
			if (scopedFailure) throw scopedFailure.error;
			if (failed && isRollbackOutcome(error)) throw failed.error;
			throw error;
		} finally {
			active = false;
			boundOwners.delete(tx);
			finishClient(checkout, discard, stop, primaryFailed, true);
		}
	}
	boundOpeners.set(executor, runBound);
	checkedExecutors.add(executor);
	executorPools.set(executor, pool);
	boundedTransactions.set(executor, runTransaction);
	// BEGIN ISOLATION LEVEL SERIALIZABLE is followed by its own SHOW check on the same client.
	registerIsolationVerifiedExecutor(executor);
	readPageLeases.set(executor, (budget) => openReadPageLease(pool, budget, tenantSql));
	return executor;
}

/** The page's remaining time; a lease reads it at every statement boundary. */
export interface PgReadPageBudget {
	/** Whole milliseconds left; anything below 1 means the page has expired. */
	remainingMs(): number;
}

/**
 * One named-query page transaction on one connection of the checked executor's pool: a
 * SERIALIZABLE READ ONLY transaction (no DML or DDL can run in it), statements strictly sequential,
 * and `statement_timeout` and `lock_timeout` set to the remaining whole milliseconds before every
 * statement after BEGIN. The lease owns the pending acquisition, the transaction and the in-flight
 * statement: `abort()` never races a pending statement or acquisition. A connection that arrives
 * after `abort()` is discarded without BEGIN; after an abort or any failure the lease rolls back
 * once nothing is outstanding and discards the connection. Only a successful COMMIT releases the
 * connection clean. There is no retry of any kind. Internal: not exported from the package root.
 */
export interface PgReadPageLease {
	begin(): Promise<SerializablePostgresTransaction>;
	commit(): Promise<void>;
	abort(): void;
	/** Resolves once the connection is released or discarded and nothing is outstanding. */
	readonly settled: Promise<void>;
}

/** The statement a lease sends before every statement of the page, bounding its waits. */
export const READ_PAGE_BOUNDS_SQL =
	"SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)";

class ReadPageEndedError extends Error {
	constructor() {
		super("The read page has ended");
		this.name = "ReadPageEndedError";
	}
}

function openReadPageLease(
	pool: PgPoolSource,
	budget: PgReadPageBudget,
	tenantSql?: () => string,
): PgReadPageLease {
	let client: PgPoolConnection | undefined;
	let stopObserving: (() => boolean) | undefined;
	let phase: "new" | "acquiring" | "open" | "done" = "new";
	let began = false;
	let aborted = false;
	let broken = false;
	let cleaning = false;
	let failed: { readonly error: unknown } | undefined;
	let outstanding: Promise<unknown> | undefined;
	let resolveSettled!: () => void;
	const settled = new Promise<void>((resolve) => {
		resolveSettled = resolve;
	});
	const finish = (discard: boolean) => {
		if (phase === "done") return;
		phase = "done";
		const connection = client;
		client = undefined;
		const detached = stopObserving ? stopObserving() : true;
		stopObserving = undefined;
		try {
			connection?.release(discard || !detached ? true : undefined);
		} catch {
			// A release that throws still ends this lease's ownership of the connection.
		} finally {
			resolveSettled();
		}
	};
	/** Roll back (when a transaction began) and discard, once nothing is outstanding. */
	const cleanup = () => {
		if (cleaning || outstanding || phase !== "open") return;
		cleaning = true;
		const connection = client as PgPoolConnection;
		void (async () => {
			if (began && !broken) {
				try {
					await connection.query("ROLLBACK");
				} catch {
					// The connection is discarded either way.
				}
			}
			finish(true);
		})();
	};
	const assertRunnable = () => {
		if (phase !== "open" || aborted || cleaning) throw new ReadPageEndedError();
		if (failed) throw failed.error;
	};
	const run = async (
		sql: string,
		values: readonly SqlValue[],
		bounded: boolean,
		opensTransaction = false,
	): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null; command?: string }> => {
		assertRunnable();
		if (outstanding) throw new TypeError("Read page statements must be sequential");
		const connection = client as PgPoolConnection;
		const statement = (async () => {
			// Become `outstanding` first. Reading a parameter or the budget runs outside code, which can
			// throw, abort the lease or raise a driver error: that is sticky, cleanup waits for this
			// statement, and nothing more is sent.
			await Promise.resolve();
			assertRunnable();
			const parameters = captureValues(values);
			assertRunnable();
			if (bounded) {
				const remaining = Math.floor(budget.remainingMs());
				assertRunnable();
				// Zero would disable the timeout; an expired page sends nothing.
				if (!(remaining >= 1)) throw new ReadPageEndedError();
				await connection.query(READ_PAGE_BOUNDS_SQL, [`${remaining}ms`]);
				assertRunnable();
			}
			return connection.query(sql, parameters);
		})();
		outstanding = statement;
		try {
			const result = await statement;
			// Record the open transaction before `finally` can clean up: a lease aborted while BEGIN
			// was outstanding must still roll it back before discarding the connection.
			if (opensTransaction) began = true;
			return result;
		} catch (error) {
			failed ??= { error };
			throw error;
		} finally {
			outstanding = undefined;
			if (aborted || failed) cleanup();
		}
	};
	const transaction = asSerializablePostgresTransaction(
		Object.freeze({
			async query<TRow extends SqlRow = SqlRow>(sql: string, values: readonly SqlValue[] = []) {
				const value = await run(sql, values, true);
				return { rows: value.rows as TRow[], rowCount: value.rowCount ?? 0 } as SqlResult<TRow>;
			},
			async transaction(): Promise<never> {
				throw new TypeError("Nested transactions are unsupported");
			},
		}),
	);
	return Object.freeze({
		async begin() {
			if (phase !== "new" || aborted) throw new ReadPageEndedError();
			phase = "acquiring";
			let connection: PgPoolConnection;
			try {
				if (!(Math.floor(budget.remainingMs()) >= 1)) throw new ReadPageEndedError();
				connection = await Promise.resolve().then(() => pool.connect());
			} catch (error) {
				finish(false);
				throw error;
			}
			client = connection;
			// Until the lease is open, only this guard owns the connection: every failure discards it.
			try {
				// A late connection (aborted or arrived after the monotonic deadline): never BEGIN on it,
				// never release it as clean.
				if (aborted || !(Math.floor(budget.remainingMs()) >= 1)) throw new ReadPageEndedError();
				stopObserving = observeClientErrors(connection, (error) => {
					failed ??= { error };
					broken = true;
					// Discard at once unless a statement is outstanding; its completion cleans up.
					cleanup();
				});
				// The budget or the driver may have aborted or failed the lease re-entrantly, while
				// `cleanup` did not own the connection yet.
				if (failed) throw failed.error;
				if (aborted) throw new ReadPageEndedError();
			} catch (error) {
				finish(true);
				throw error;
			}
			phase = "open";
			await run("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY", [], false, true);
			const isolation = await run(TRANSACTION_ISOLATION_SQL, [], true);
			const readOnly = await run("SHOW transaction_read_only", [], true);
			if (
				isolation.rows[0]?.transaction_isolation !== "serializable" ||
				readOnly.rows[0]?.transaction_read_only !== "on"
			) {
				failed ??= { error: new ConsistencyUnavailableError("unsupported_isolation") };
				cleanup();
				throw failed.error;
			}
			if (tenantSql) {
				// Aborted while SHOW was outstanding: cleanup already owns the connection.
				if (aborted) throw new ReadPageEndedError();
				let setLocalSql: string;
				try {
					setLocalSql = tenantSql();
				} catch (error) {
					failed ??= { error };
					cleanup();
					throw error;
				}
				// `getTenantId` may abort the lease re-entrantly; `run` then refuses and cleanup owns it.
				await run(setLocalSql, [], true);
			}
			return transaction;
		},
		async commit() {
			const completion = await run("COMMIT", [], true);
			// Aborted while COMMIT was outstanding: cleanup already owns the connection.
			if (cleaning) throw new ReadPageEndedError();
			if (completion.command === "ROLLBACK") {
				failed ??= { error: new PostgresTransactionRolledBackError() };
				cleanup();
				throw failed.error;
			}
			finish(false);
		},
		abort() {
			if (aborted) return;
			aborted = true;
			if (phase === "new") finish(false);
			else cleanup();
		},
		settled,
	});
}

const readPageLeases = new WeakMap<
	ParameterizedSqlExecutor,
	(budget: PgReadPageBudget) => PgReadPageLease
>();

/** Internal: open a read-page lease on an original `createPgExecutor` executor, or `undefined`. */
export function openPgReadPageLease(
	executor: ParameterizedSqlExecutor,
	budget: PgReadPageBudget,
): PgReadPageLease | undefined {
	return readPageLeases.get(executor)?.(budget);
}

const checkedTransactions = new WeakSet<ParameterizedSqlExecutor>();
const boundedTransactions = new WeakMap<
	ParameterizedSqlExecutor,
	<T>(
		operation: (
			transaction: SerializablePostgresTransaction,
			info: PgMutationTransactionInfo,
		) => Promise<T>,
		deadline: MutationDeadline,
	) => Promise<T>
>();

/**
 * Internal: one bounded SERIALIZABLE mutation transaction on an original `createPgExecutor`
 * executor, or `undefined` for any other executor. `info.bounded` is true only on a verified
 * PostgreSQL 17 or 18 server, where a native `transaction_timeout` no longer than the budget ends
 * the transaction server-side; older servers get statement and lock bounds only.
 */
export function openPgBoundedMutationTransaction<T>(
	executor: ParameterizedSqlExecutor,
	deadline: MutationDeadline,
	operation: (
		transaction: SerializablePostgresTransaction,
		info: PgMutationTransactionInfo,
	) => Promise<T>,
): Promise<T> | undefined {
	return boundedTransactions.get(executor)?.(operation, deadline);
}

/**
 * Internal: one short READ COMMITTED transaction on an original `createPgExecutor` executor (the
 * isolation is changed before the first snapshot, as the outbox claim does), every statement and
 * lock wait bounded by `timeoutMs`. `undefined` for any other executor.
 */
export function openPgReadCommittedTransaction<T>(
	executor: ParameterizedSqlExecutor,
	timeoutMs: number,
	operation: (transaction: ParameterizedSqlExecutor) => Promise<T>,
): Promise<T> | undefined {
	if (!checkedExecutors.has(executor)) return undefined;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
		throw new RangeError("A guard transaction needs a positive whole timeout");
	return executor.transaction({ isolationLevel: "serializable" }, async (transaction) => {
		await transaction.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
		await transaction.query(LOCAL_INNER_BOUNDS_SQL, [`${timeoutMs}ms`, `${timeoutMs}ms`]);
		return operation(transaction);
	});
}
const checkedExecutors = new WeakSet<ParameterizedSqlExecutor>();
/** Internal provenance check for the first protected-write implementation. */
export function isCheckedPgExecutor(executor: ParameterizedSqlExecutor): boolean {
	return checkedExecutors.has(executor);
}

/** The pool each original `createPgExecutor` executor was built over. Module-private. */
const executorPools = new WeakMap<ParameterizedSqlExecutor, object>();

/**
 * Internal: true only when `executor` is the very object `createPgExecutor(pool)` returned for this
 * `pool` (the same object, not an equal one). A wrapper, a copy, an executor of another pool or any
 * non-object is `false`. Never reads a property of either argument.
 */
export function isPgExecutorForPool(executor: unknown, pool: unknown): boolean {
	if (typeof executor !== "object" || executor === null) return false;
	if (typeof pool !== "object" || pool === null) return false;
	return executorPools.get(executor as ParameterizedSqlExecutor) === pool;
}

/** A worker owns its fresh transaction. A caller already holding a pg transaction keeps its isolation. */
export function runOutboxClaimTransaction<T>(
	executor: ParameterizedSqlExecutor,
	claim: (transaction: ParameterizedSqlExecutor) => Promise<T>,
): Promise<T> {
	if (checkedTransactions.has(executor)) return claim(executor);
	return executor.transaction({ isolationLevel: "serializable" }, async (transaction) => {
		// The pg executor starts with BEGIN and SHOW, so this precedes its first snapshot.
		// Row locks fence claims without serializable predicate dependencies on concurrent producers.
		if (checkedTransactions.has(transaction))
			await transaction.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
		return claim(transaction);
	});
}
