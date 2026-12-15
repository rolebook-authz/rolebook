/**
 * Startup proofs for the ORM PostgreSQL storage arms (Drizzle, Prisma). Better Auth writes through
 * the application's ORM handle; Rolebook reads and locks Better Auth's rows through its own executor
 * over `pool`. Rolebook's fences are sound only when both reach the same live PostgreSQL database
 * and the same user and member tables, so the kit proves that at construction and again right
 * before any migration DDL. Every failure is a `RolebookConfigurationError`; nothing here writes.
 * Messages name the ORM side by the binding's labels (`the Drizzle database`, `the Prisma client`).
 */
import { RolebookConfigurationError } from "./errors.js";
import {
	type OrmBindingInternals,
	type OrmLabels,
	type OrmProbeQuery,
	type OrmRelation,
} from "./orm-binding.js";
import {
	MAX_IDENTIFIER_BYTES,
	pgIdentifier,
	pgSchema,
	pgSerialSequenceName,
	utf8Bytes,
	utf8Width,
} from "./pg-identifier.js";
import { quotedTable, type ResolvedBetterAuthTables } from "./tables.js";

/** The `pg` pool surface the proof needs: one checked-out connection at a time. */
interface PoolClient {
	query(
		sql: string,
		values?: unknown[],
	): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
	release(error?: Error | boolean): void;
}

export interface ProofPool {
	connect(): Promise<PoolClient>;
}

/** Internal test seam: the startup budget. */
let proofTimeoutMs = 15_000;

export function useProofTimeout(ms: number | undefined): void {
	proofTimeoutMs = ms ?? 15_000;
}

/** Internal: the current startup budget, for an ORM transaction that is not part of a proof. */
export function proofTimeout(): number {
	return proofTimeoutMs;
}

function databaseMismatch(message: string, labels: OrmLabels): RolebookConfigurationError {
	return new RolebookConfigurationError(
		"DATABASE_MISMATCH",
		`${labels.database} and storage.pool are not proven to be the same PostgreSQL database: ${message}`,
	);
}

export function schemaMismatch(message: string): never {
	throw new RolebookConfigurationError("IDENTITY_SCHEMA_MISMATCH", message);
}

/**
 * The database identity, read inside the transaction whose backend holds (or looks for) the lock.
 * The postmaster start time is compared as epoch seconds: its text form follows the session's
 * `TimeZone`, which two connections to one server may set differently.
 */
// Keep the query labels used by the existing adapter fault-injection probes.
const IDENTITY_SQL = `/* current_database()::text AS name */
SELECT pg_catalog.current_database()::pg_catalog.text AS name, d.oid::pg_catalog.text AS oid,
  pg_catalog.pg_is_in_recovery() AS recovery,
  pg_catalog.extract('epoch', pg_catalog.pg_postmaster_start_time())::pg_catalog.text AS started,
  pg_catalog.pg_backend_pid() AS pid
FROM pg_catalog.pg_database d WHERE d.datname OPERATOR(pg_catalog.=) pg_catalog.current_database()`;
/** Readable by superusers and `pg_monitor` only on some servers: compared when both sides read it. */
const SYSTEM_SQL = `SELECT system_identifier::pg_catalog.text AS system FROM pg_catalog.pg_control_system()`;
/** Transaction-scoped: released at the end of its transaction, never left on a pooled connection. */
const TRY_XACT_LOCK_SQL = `SELECT pg_catalog.pg_try_advisory_xact_lock($1::pg_catalog.int4, $2::pg_catalog.int4) AS acquired`;
/** The holders of the two-key advisory lock in the current database. */
const HOLDERS_SQL = `/* FROM pg_locks */
SELECT l.pid FROM pg_catalog.pg_locks l
WHERE l.locktype OPERATOR(pg_catalog.=) 'advisory' AND l.granted AND l.objsubid OPERATOR(pg_catalog.=) 2
  AND l.database OPERATOR(pg_catalog.=) (SELECT oid FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database())
  AND l.classid OPERATOR(pg_catalog.=) ($1::pg_catalog.int4)::pg_catalog.oid
  AND l.objid OPERATOR(pg_catalog.=) ($2::pg_catalog.int4)::pg_catalog.oid`;

/** The parts of a connection's identity the proof compares. */
export interface Identity {
	readonly name: string;
	readonly oid: string;
	readonly recovery: boolean;
	readonly started: string;
	readonly pid: number;
}

function identityOf(
	rows: readonly Readonly<Record<string, unknown>>[],
	side: string,
	labels: OrmLabels,
): Identity {
	const row = rows.length === 1 ? rows[0] : undefined;
	if (
		row === undefined ||
		typeof row.name !== "string" ||
		typeof row.oid !== "string" ||
		typeof row.recovery !== "boolean" ||
		typeof row.started !== "string"
	)
		throw databaseMismatch(`${side} returned no database identity`, labels);
	const pid = Number(row.pid);
	if (!Number.isSafeInteger(pid)) throw databaseMismatch(`${side} returned no backend pid`, labels);
	return {
		name: row.name,
		oid: row.oid,
		recovery: row.recovery,
		started: row.started,
		pid,
	};
}

/**
 * Internal: compare storage.pool's identity with another side's. A standby on either side is
 * refused first: advisory locks work on a hot standby, so `pg_is_in_recovery()` is the only guard
 * against proving the shared database on one.
 */
export function compareIdentity(
	pool: Identity,
	other: Identity,
	side: string,
	labels: OrmLabels,
): void {
	if (pool.recovery)
		throw databaseMismatch("storage.pool reaches a server in recovery (a standby)", labels);
	if (other.recovery)
		throw databaseMismatch(`${side} reaches a server in recovery (a standby)`, labels);
	if (pool.name !== other.name)
		throw databaseMismatch(
			`storage.pool is in "${pool.name}" and ${side} in "${other.name}"`,
			labels,
		);
	if (pool.oid !== other.oid)
		throw databaseMismatch(`storage.pool and ${side} see different database OIDs`, labels);
	if (pool.started !== other.started)
		throw databaseMismatch(
			`storage.pool and ${side} reach servers started at different times`,
			labels,
		);
}

function flag(rows: readonly Readonly<Record<string, unknown>>[], column: string): boolean {
	return rows.length === 1 && rows[0]?.[column] === true;
}

function pids(rows: readonly Readonly<Record<string, unknown>>[]): Set<number> {
	return new Set(rows.map((row) => Number(row.pid)));
}

/** A random lock key pair, both non-negative int4 so their `oid` casts are exact. */
function randomKey(): [number, number] {
	const words = crypto.getRandomValues(new Uint32Array(2));
	return [(words[0] ?? 0) >>> 1, (words[1] ?? 0) >>> 1];
}

/**
 * After the deadline: how long the pool transaction's rollback may take before its connection is
 * destroyed instead, and how long the checks wait for an ORM transaction they started to end.
 */
const ROLLBACK_GRACE_MS = 2_000;

/** Internal: the grace after the startup budget (an ORM transaction's own client-side bound). */
export const PROOF_GRACE_MS = ROLLBACK_GRACE_MS;

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.then(
				() => true,
				() => true,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Bound a transaction on the server, from its first statement on: the server cancels any later
 * statement or lock wait that runs longer than `ms` (the time left in the startup budget when the
 * transaction starts), and ends the session when the transaction sits idle for `ms` plus twice the
 * grace, a backstop for a client that stops answering.
 */
export function boundSql(ms: number): string {
	const bound = Math.max(1, Math.ceil(ms));
	const idle = bound + ROLLBACK_GRACE_MS * 2;
	// Distinct column names: an ORM that returns rows as objects (Prisma) keeps each.
	return `SELECT pg_catalog.set_config('statement_timeout', '${bound}', true) AS statement_timeout,
  pg_catalog.set_config('lock_timeout', '${bound}', true) AS lock_timeout,
  pg_catalog.set_config('idle_in_transaction_session_timeout', '${idle}', true) AS idle_timeout`;
}

/** What the startup checks run with: the pool transaction and the guarded ORM handle. */
interface Session {
	/** One statement in the pool transaction. */
	readonly onPool: (
		text: string,
		values?: unknown[],
	) => Promise<readonly Readonly<Record<string, unknown>>[]>;
	/** One autocommit statement through the ORM handle. */
	readonly ormQuery: OrmProbeQuery;
	/** One ORM transaction, bounded on the server from its first statement by the budget left. */
	ormTransaction<T>(run: (query: OrmProbeQuery) => Promise<T>): Promise<T>;
	/** Other ORM work the budget waits for (the binding's model checks), given the time left. */
	ormWork(work: (ms: number) => Promise<void>): Promise<void>;
}

/**
 * Run `body` within one startup budget (`proofTimeout()`), in one transaction on one connection
 * checked out of `pool` and bounded on the server (`boundSql`) from its first statement, and with
 * the ORM handle guarded: once the budget is spent every further ORM statement of the checks fails
 * at once. The pool transaction is committed (it writes nothing) and its connection released on
 * success. On any failure, and at the deadline:
 *
 * - the pool transaction is rolled back, and its connection released only once that ROLLBACK
 *   (queued behind any statement still running) has completed, so never with a statement
 *   outstanding; it is destroyed if the rollback fails or does not complete within
 *   `ROLLBACK_GRACE_MS`;
 * - every ORM transaction the checks started (begun or still starting) gets up to
 *   `ROLLBACK_GRACE_MS` more to end (its statements now fail at once, and the server cancels a
 *   running one). If one has not ended by then, the checks refuse anyway; see `proveOrmStartup`
 *   for what that transaction may still hold.
 *
 * Settles at most `2 * ROLLBACK_GRACE_MS` after the deadline. Needs two connections at once: one
 * from `pool`, one through the ORM handle.
 */
export async function withinBudget(
	pool: ProofPool,
	internals: Pick<OrmBindingInternals, "labels" | "probe">,
	body: (session: Session) => Promise<void>,
): Promise<void> {
	const labels = internals.labels;
	const budgetMs = proofTimeoutMs;
	const deadlineAt = Date.now() + budgetMs;
	const remaining = () => Math.max(1, deadlineAt - Date.now());
	const mismatch = (message: string) => databaseMismatch(message, labels);
	const late = () =>
		mismatch(
			`the startup checks did not finish within ${budgetMs} ms (they need a pool connection and a ${labels.orm} connection at once)`,
		);
	let client: PoolClient | undefined;
	let released = false;
	let abandoned = false;
	let inTransaction = false;
	/** Pool statements sent and not yet answered. */
	let outstanding = 0;
	/** ORM transactions and work started and not yet settled. */
	const ormPending = new Set<Promise<unknown>>();
	const release = (destroy: boolean) => {
		if (client === undefined || released) return;
		released = true;
		client.release(destroy ? true : undefined);
	};
	/**
	 * End the pool transaction: ROLLBACK, queued behind any statement still running (which the server
	 * cancels by its bounds), and the connection is handed back only once that ROLLBACK has
	 * completed, so never with a statement outstanding. A ROLLBACK that fails or does not complete
	 * within the grace destroys the connection instead.
	 */
	const endPoolTransaction = async (): Promise<void> => {
		const held = client;
		if (held === undefined || released) return;
		if (!inTransaction) return release(outstanding > 0);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const ok = await Promise.race([
			held.query("ROLLBACK").then(
				() => true,
				() => false,
			),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(false), ROLLBACK_GRACE_MS);
			}),
		]);
		clearTimeout(timer);
		release(!ok);
	};
	const onPool = async (text: string, values: unknown[] = []) => {
		if (abandoned || released || client === undefined) throw mismatch("the checks were abandoned");
		outstanding++;
		try {
			return (await client.query(text, values)).rows;
		} finally {
			outstanding--;
		}
	};
	const guarded =
		(query: OrmProbeQuery): OrmProbeQuery =>
		(text, values) => {
			if (abandoned) return Promise.reject(mismatch("the checks were abandoned"));
			return query(text, values);
		};
	const track = <T>(promise: Promise<T>): Promise<T> => {
		ormPending.add(promise);
		const done = () => ormPending.delete(promise);
		promise.then(done, done);
		return promise;
	};
	const session: Session = {
		onPool,
		ormQuery: guarded(internals.probe.query),
		ormTransaction: (run) => {
			if (abandoned) return Promise.reject(mismatch("the checks were abandoned"));
			return track(
				internals.probe.transaction(async (raw) => {
					const query = guarded(raw);
					await query(boundSql(remaining()));
					return run(query);
				}, remaining()),
			);
		},
		ormWork: (work) => {
			if (abandoned) return Promise.reject(mismatch("the checks were abandoned"));
			return track(work(remaining()));
		},
	};
	const run = async (): Promise<void> => {
		const connected = await pool.connect();
		client = connected;
		if (abandoned) {
			// The deadline passed while the pool was exhausted: give the late connection back at once.
			release(true);
			return;
		}
		inTransaction = true;
		await onPool("BEGIN");
		await onPool(boundSql(remaining()));
		await body(session);
		await onPool("COMMIT");
		inTransaction = false;
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"deadline">((resolve) => {
		timer = setTimeout(() => resolve("deadline"), budgetMs);
	});
	const running = run();
	running.catch(() => {});
	try {
		const first = await Promise.race([running.then(() => "done" as const), deadline]);
		if (first === "deadline") {
			abandoned = true;
			// End the pool side first: an ORM transaction waiting for that pool slot (a shared
			// single-connection pool) can then start, fail at its first statement and roll back.
			await endPoolTransaction();
			const pending = [...ormPending];
			if (pending.length > 0 && !(await settlesWithin(Promise.all(pending), ROLLBACK_GRACE_MS)))
				throw mismatch(
					`the startup checks did not finish within ${budgetMs} ms, and a ${labels.orm} transaction they started did not end within ${ROLLBACK_GRACE_MS} ms more (the ${labels.orm} connection does not answer); the server ends it by its own timeouts`,
				);
			throw late();
		}
		release(false);
	} catch (error) {
		abandoned = true;
		await endPoolTransaction();
		// A statement the server cancelled at the deadline (`statement_timeout`), directly or wrapped
		// by the ORM.
		if (hasSqlState(error, "57014")) throw late();
		if (error instanceof RolebookConfigurationError) throw error;
		// Drizzle wraps driver errors ("Failed query: ..."): keep the driver's reason in the message.
		const cause = (error as { readonly cause?: unknown } | null)?.cause;
		const reason = (error as Error)?.message ?? String(error);
		const failure = mismatch(
			cause instanceof Error && !reason.includes(cause.message)
				? `${reason.trim()} (${cause.message})`
				: reason,
		);
		(failure as { cause?: unknown }).cause = error;
		throw failure;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Prove that the ORM handle (`db` below: a Drizzle `db` or a Prisma client, autocommit and inside
 * one of its interactive transactions) and `pool` reach the same database on the same server, and
 * that neither is a standby. Both sides take only transaction-scoped advisory locks and read the
 * backend pid inside the same transaction, so nothing outlives a transaction (also behind a
 * transaction-mode pooler, which pins one server connection per transaction):
 *
 * 1. the pool transaction reads its identity: database name, OID, postmaster start time (as
 *    epoch), pid, and `pg_is_in_recovery()`; `db` reads the same in autocommit (and the cluster
 *    system identifier is compared when both may read it);
 * 2. the pool's transaction takes a transaction lock on a fresh random key;
 * 3. inside a `db` transaction, `db` reads its identity, sees in `pg_locks` the pool's key held by
 *    exactly the pool transaction's pid, fails to take it, and takes a second fresh key; the pool's
 *    transaction then sees that key held by exactly the `db` transaction's pid and fails to take it.
 *
 * A lock is visible to another session only inside the same database of the same server, so a
 * coincidental holder of a key elsewhere cannot satisfy step 3.
 */
export async function sameDatabase(session: Session, labels: OrmLabels): Promise<void> {
	const { onPool, ormQuery } = session;
	const mismatch = (message: string) => databaseMismatch(message, labels);
	// Without the privilege the read fails, which would abort the transaction: a savepoint keeps it.
	await onPool("SAVEPOINT rolebook_system");
	let poolSystem: string | undefined;
	try {
		const value = (await onPool(SYSTEM_SQL))[0]?.system;
		poolSystem = typeof value === "string" ? value : undefined;
		await onPool("RELEASE SAVEPOINT rolebook_system");
	} catch (error) {
		if (hasSqlState(error, "57014")) throw error;
		await onPool("ROLLBACK TO SAVEPOINT rolebook_system");
	}
	const poolIdentity = identityOf(await onPool(IDENTITY_SQL), "storage.pool", labels);
	compareIdentity(
		poolIdentity,
		identityOf(await ormQuery(IDENTITY_SQL), labels.database, labels),
		labels.database,
		labels,
	);
	let ormSystem: string | undefined;
	try {
		const value = (await ormQuery(SYSTEM_SQL))[0]?.system;
		ormSystem = typeof value === "string" ? value : undefined;
	} catch {
		ormSystem = undefined;
	}
	if (poolSystem !== undefined && ormSystem !== undefined && poolSystem !== ormSystem)
		throw mismatch(`storage.pool and ${labels.database} are different clusters`);
	const poolKey = await freeKey((key) => onPool(TRY_XACT_LOCK_SQL, key), labels);
	await session.ormTransaction(async (query) => {
		const ormIdentity = identityOf(await query(IDENTITY_SQL), labels.transaction, labels);
		compareIdentity(poolIdentity, ormIdentity, labels.transaction, labels);
		const seen = pids(await query(HOLDERS_SQL, poolKey));
		if (seen.size !== 1 || !seen.has(poolIdentity.pid))
			throw mismatch(`${labels.database} does not see storage.pool's advisory lock`);
		if (flag(await query(TRY_XACT_LOCK_SQL, poolKey), "acquired"))
			throw mismatch(`${labels.database} took a lock storage.pool holds`);
		const ormKey = await freeKey((key) => query(TRY_XACT_LOCK_SQL, key), labels);
		const holders = pids(await onPool(HOLDERS_SQL, ormKey));
		if (holders.size !== 1 || !holders.has(ormIdentity.pid))
			throw mismatch(`storage.pool does not see ${labels.transaction}'s advisory lock`);
		if (flag(await onPool(TRY_XACT_LOCK_SQL, ormKey), "acquired"))
			throw mismatch(`storage.pool took a lock ${labels.transaction} holds`);
	});
}

/**
 * Internal: the same-database proof alone (`sameDatabase`), within its own startup budget. Refuses
 * with `DATABASE_MISMATCH`; writes nothing.
 */
export async function proveSameDatabase(
	pool: ProofPool,
	internals: OrmBindingInternals,
): Promise<void> {
	await withinBudget(pool, internals, (session) => sameDatabase(session, internals.labels));
}

/**
 * Internal: the identity-schema checks alone (`verifyTables`), within their own startup budget.
 * Refuses with `IDENTITY_SCHEMA_MISMATCH` (a deadline with `DATABASE_MISMATCH`); writes nothing.
 */
export async function verifyIdentitySchema(
	pool: ProofPool,
	internals: OrmBindingInternals,
): Promise<void> {
	await withinBudget(pool, internals, (session) => verifyTables(session, internals));
}

/**
 * The startup checks of an ORM arm, at kit construction and again before any migration DDL: the
 * same-database proof (`DATABASE_MISMATCH`), then the identity-schema checks
 * (`IDENTITY_SCHEMA_MISMATCH`), within one startup budget (`proofTimeout()`, 15 s) on one pool
 * transaction. Writes nothing.
 *
 * Cleanup after a refusal: the pool connection is rolled back or destroyed before this returns
 * (`withinBudget`). An ORM transaction the checks started is ended by the ORM and its driver:
 * every statement the checks send after the deadline fails at once, so the ORM rolls the
 * transaction back as soon as its driver answers. With Prisma, a transaction whose `BEGIN` the
 * driver has not answered is abandoned by Prisma at `maxWait` (the budget left when it was
 * requested), and Prisma rolls it back and releases its connection only once the driver answers
 * that `BEGIN`; until then that connection may sit idle in a transaction that has run nothing of
 * Rolebook's (no lock, no `boundSql`), so only the server's own `idle_in_transaction_session_timeout`,
 * if configured, ends it earlier. A transaction that has run its first statement holds at most a
 * transaction-scoped advisory lock on a random key, and the server ends it by `boundSql`'s bounds;
 * Prisma's `timeout` (the budget left plus `ROLLBACK_GRACE_MS`) also ends it client-side. An ORM
 * autocommit statement in flight at the deadline is a catalog read that holds nothing after it
 * returns.
 */
export async function proveOrmStartup(
	pool: ProofPool,
	internals: OrmBindingInternals,
): Promise<void> {
	await withinBudget(pool, internals, async (session) => {
		await sameDatabase(session, internals.labels);
		await verifyTables(session, internals);
	});
}

/** The SQLSTATE codes a driver error carries (Prisma, Drizzle "Failed query", `pg`). */
function sqlStates(error: unknown): readonly unknown[] {
	const value = error as {
		readonly code?: unknown;
		readonly cause?: { readonly code?: unknown } | null;
		readonly meta?: {
			readonly driverAdapterError?: { readonly cause?: { readonly originalCode?: unknown } };
		} | null;
	} | null;
	return [value?.meta?.driverAdapterError?.cause?.originalCode, value?.cause?.code, value?.code];
}

/**
 * Internal: whether a driver error carries SQLSTATE `code`: in a Prisma error's
 * `meta.driverAdapterError.cause.originalCode`, as the `cause` of a Drizzle "Failed query" error, or
 * on a `pg` error itself. Each candidate is compared with `code`, so one place's code never hides
 * another's, and a non-SQLSTATE code (`EPIPE`) never matches one.
 */
export function hasSqlState(error: unknown, code: string): boolean {
	return sqlStates(error).some((candidate) => candidate === code);
}

/** Take a transaction lock on a fresh random key (another is drawn if someone else holds it). */
async function freeKey(
	tryLock: (key: [number, number]) => Promise<readonly Readonly<Record<string, unknown>>[]>,
	labels: OrmLabels,
): Promise<[number, number]> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const candidate = randomKey();
		if (flag(await tryLock(candidate), "acquired")) return candidate;
	}
	throw databaseMismatch("no free advisory lock key was found", labels);
}

/**
 * The columns Rolebook reads, per table, with the PostgreSQL base types it accepts (`varchar` is
 * `character varying`). Enum and domain types are refused: Rolebook binds these columns as text.
 */
const ID_TYPES = new Set(["text", "varchar", "uuid"]);
const TEXT_TYPES = new Set(["text", "varchar", "citext"]);

interface Expected {
	readonly what: string;
	readonly table: string;
	readonly columns: readonly { readonly name: string; readonly types: ReadonlySet<string> }[];
	/** The column that must be unique on its own: a primary key, unique constraint or unique index. */
	readonly key: string;
	/** `LOCK TABLE ... IN SHARE MODE` (member removal) needs UPDATE, DELETE or TRUNCATE. */
	readonly lockTable: boolean;
}

function expectations(tables: ResolvedBetterAuthTables): readonly Expected[] {
	return [
		{
			what: "user",
			table: tables.user,
			columns: [
				{ name: tables.userId, types: ID_TYPES },
				{ name: tables.userEmail, types: TEXT_TYPES },
				{ name: tables.userEmailVerified, types: new Set(["bool"]) },
				{ name: tables.userName, types: TEXT_TYPES },
			],
			key: tables.userId,
			lockTable: false,
		},
		{
			what: "member",
			table: tables.member,
			columns: [
				{ name: tables.memberId, types: ID_TYPES },
				{ name: tables.memberOrganizationId, types: ID_TYPES },
				{ name: tables.memberUserId, types: ID_TYPES },
				{ name: tables.memberRole, types: TEXT_TYPES },
			],
			key: tables.memberId,
			lockTable: true,
		},
	];
}

const RELATION_SQL = `SELECT c.oid::pg_catalog.text AS oid, c.relkind::pg_catalog.text AS kind, n.oid::pg_catalog.text AS namespace,
  c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
  pg_catalog.has_schema_privilege(n.oid, 'USAGE') AS usage, pg_catalog.has_any_column_privilege(c.oid, 'UPDATE') AS row_lock,
  (pg_catalog.has_table_privilege(c.oid, 'UPDATE')
   OR pg_catalog.has_table_privilege(c.oid, 'DELETE')
   OR pg_catalog.has_table_privilege(c.oid, 'TRUNCATE')) AS table_lock
FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) c.relnamespace
WHERE c.oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass($1::pg_catalog.text)`;
const COLUMNS_SQL = `SELECT a.attname::pg_catalog.text AS name, a.attnum::pg_catalog.int4 AS num, t.typname::pg_catalog.text AS type,
  t.typtype::pg_catalog.text AS kind, pg_catalog.has_column_privilege(a.attrelid, a.attnum, 'SELECT') AS readable
FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_type t ON t.oid OPERATOR(pg_catalog.=) a.atttypid
WHERE a.attrelid OPERATOR(pg_catalog.=) $1::pg_catalog.oid AND a.attnum OPERATOR(pg_catalog.>) 0 AND NOT a.attisdropped`;
/** A valid, non-partial unique index on exactly that column (primary keys and unique constraints have one). */
const KEY_SQL = `SELECT 1 AS present FROM pg_catalog.pg_index
WHERE indrelid OPERATOR(pg_catalog.=) $1::pg_catalog.oid AND indisunique AND indisvalid AND indpred IS NULL AND indexprs IS NULL
  AND indnkeyatts OPERATOR(pg_catalog.=) 1 AND indkey[0] OPERATOR(pg_catalog.=) $2::pg_catalog.int2`;
export const REGCLASS_SQL = `SELECT pg_catalog.to_regclass($1::pg_catalog.text)::pg_catalog.oid::pg_catalog.text AS oid`;

/**
 * Check, through the pool's own role and `search_path` (in the pool transaction), that Better Auth's
 * user and member tables named by the ORM's schema exist as tables without row-level security, have
 * each column Rolebook reads with an accepted type, keep `id` unique on its own, and that the pool
 * role may read those columns, take the row locks the fences take (`FOR SHARE`) and the `SHARE`
 * table lock member removal takes. Then check that the ORM handle (autocommit and in a
 * transaction) resolves the same names to the same tables, and, where the binding can (Prisma),
 * that its own model queries read those tables. Any difference, or a permission error while
 * looking, is `IDENTITY_SCHEMA_MISMATCH`.
 */
async function verifyTables(session: Session, internals: OrmBindingInternals): Promise<void> {
	const labels = internals.labels;
	const { onPool } = session;
	const tables = internals.tables;
	const resolved: { readonly name: string; readonly oid: string }[] = [];
	try {
		for (const expected of expectations(tables)) {
			const name = quotedTable(tables, expected.table);
			const relation = (await onPool(RELATION_SQL, [name]))[0];
			if (relation === undefined)
				schemaMismatch(
					`Better Auth's ${expected.what} table ${name} does not exist for storage.pool`,
				);
			if (relation.kind !== "r" && relation.kind !== "p")
				schemaMismatch(`Better Auth's ${expected.what} relation ${name} is not a table`);
			// Row-level security filters rows by role and by command: Better Auth's reads through the
			// ORM's role, Rolebook's reads and its `FOR SHARE` fences through the pool's role could
			// each see other rows. Refused whatever the roles' bypass today, since a role's
			// BYPASSRLS, ownership or superuser status can change without any Rolebook check.
			if (relation.rls === true || relation.force_rls === true)
				schemaMismatch(
					`Better Auth's ${expected.what} table ${name} has row-level security enabled or forced; Better Auth's identity tables must stay free of row-level security`,
				);
			if (relation.usage !== true)
				schemaMismatch(`storage.pool's role lacks USAGE on the schema of ${name}`);
			if (relation.row_lock !== true)
				schemaMismatch(
					`storage.pool's role lacks UPDATE on any column of ${name}, which its row locks (FOR SHARE) need`,
				);
			if (expected.lockTable && relation.table_lock !== true)
				schemaMismatch(
					`storage.pool's role lacks UPDATE, DELETE or TRUNCATE on ${name}, which member removal's SHARE lock needs`,
				);
			const oid = String(relation.oid);
			const columns = new Map(
				(await onPool(COLUMNS_SQL, [oid])).map((row) => [String(row.name), row]),
			);
			for (const column of expected.columns) {
				const live = columns.get(column.name);
				if (live === undefined) schemaMismatch(`${name} has no column "${column.name}"`);
				if (live.kind !== "b")
					schemaMismatch(
						`${name}."${column.name}" is ${live.kind === "e" ? "an enum" : "a domain or composite"} type (${String(live.type)}); expected one of ${[...column.types].join(", ")}`,
					);
				if (!column.types.has(String(live.type)))
					schemaMismatch(
						`${name}."${column.name}" is ${String(live.type)}, expected one of ${[...column.types].join(", ")}`,
					);
				if (live.readable !== true)
					schemaMismatch(`storage.pool's role cannot SELECT ${name}."${column.name}"`);
			}
			const keyColumn = columns.get(expected.key);
			const keys = await onPool(KEY_SQL, [oid, Number(keyColumn?.num)]);
			if (keys.length === 0)
				schemaMismatch(
					`${name}."${expected.key}" is not a primary key, unique constraint or unique index on that column alone`,
				);
			resolved.push({ name, oid });
		}
	} catch (error) {
		// `to_regclass` of a schema-qualified name the role may not use raises instead of returning
		// NULL.
		if (hasSqlState(error, "42501"))
			schemaMismatch(
				`storage.pool's role may not look up Better Auth's tables: ${(error as Error).message}`,
			);
		throw error;
	}
	const sameTables = async (run: OrmProbeQuery, side: string) => {
		for (const { name, oid } of resolved) {
			let rows: readonly Readonly<Record<string, unknown>>[];
			try {
				rows = await run(REGCLASS_SQL, [name]);
			} catch (error) {
				if (hasSqlState(error, "42501"))
					schemaMismatch(
						`${side}'s role may not look up Better Auth's tables: ${(error as Error).message}`,
					);
				throw error;
			}
			if (rows.length !== 1 || rows[0]?.oid !== oid)
				schemaMismatch(`${side} resolves ${name} to a different table than storage.pool`);
		}
	};
	await sameTables(session.ormQuery, labels.database);
	await session.ormTransaction((run) => sameTables(run, labels.transaction));
	// The ORM's own model queries (Prisma): they must read these very tables.
	const [user, member] = resolved;
	const verifyModels = internals.verifyModels;
	if (verifyModels !== undefined && user !== undefined && member !== undefined)
		await session.ormWork((ms) =>
			verifyModels({ user: user.oid, member: member.oid }, ms, session.onPool),
		);
}

const NAME = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
/** Every relation a migration statement names when it creates one: tables and indexes. */
const CREATES = new RegExp(
	String.raw`\bCREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX)\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${NAME}(?:\s*\.\s*${NAME})?)`,
	"gi",
);
/** A named constraint backed by an index of that name: primary key, unique, exclusion. */
const CONSTRAINT_INDEXES = new RegExp(
	String.raw`\bCONSTRAINT\s+(${NAME})\s+(?:PRIMARY\s+KEY|UNIQUE|EXCLUDE)\b`,
	"gi",
);

function unquote(part: string): string {
	return part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part.toLowerCase();
}

/** One relation the Rolebook migrations create by name, with its schema when known. */
export interface CreatedRelation {
	readonly schema: string | undefined;
	readonly name: string;
	/**
	 * `"index"` for an index (its own or a constraint's), which never collides with an enum type;
	 * `"table"` for a table, and for a relation a step's callback declares (it may be a table).
	 */
	readonly kind: "table" | "index";
}

/**
 * Internal: the relations (tables, indexes, and the indexes of named primary-key, unique and
 * exclusion constraints) the migrations create by name: from each step's SQL, and from the
 * relations a step's callback declares it creates (`relations`). A name from SQL has its schema when
 * qualified; a constraint's index has no known schema. Names PostgreSQL picks itself
 * (`<table>_pkey`, ...) are left out: it picks one that is free.
 */
export function migrationRelations(
	steps: Iterable<{
		readonly sql: string;
		readonly relations?: readonly {
			readonly schema: string;
			readonly name: string;
			readonly kind?: "table" | "index";
		}[];
	}>,
): readonly CreatedRelation[] {
	const found = new Map<string, CreatedRelation>();
	const add = (relation: CreatedRelation) =>
		found.set(
			`${relation.kind}:${relation.schema ?? ""}.${relation.name}`,
			Object.freeze(relation),
		);
	for (const step of steps) {
		for (const match of step.sql.matchAll(CREATES)) {
			const kind = (match[1] ?? "").toUpperCase() === "TABLE" ? "table" : "index";
			const parts = (match[2] ?? "").split(new RegExp(String.raw`\s*\.\s*(?=${NAME}$)`));
			add(
				parts.length === 2
					? { schema: unquote(parts[0] ?? ""), name: unquote(parts[1] ?? ""), kind }
					: { schema: undefined, name: unquote(parts[0] ?? ""), kind },
			);
		}
		for (const match of step.sql.matchAll(CONSTRAINT_INDEXES))
			add({ schema: undefined, name: unquote(match[1] ?? ""), kind: "index" });
		// A relation without a kind (from a release that did not set one) counts as a table, which
		// only refuses more.
		for (const relation of step.relations ?? [])
			add({
				schema: relation.schema,
				name: relation.name,
				kind: relation.kind === "index" ? "index" : "table",
			});
	}
	return Object.freeze([...found.values()]);
}

/**
 * Whether `name` is one the ORM derives from the declared table (Prisma's default index and
 * constraint names): `<table>_<columns>` followed by one of the table's suffixes, or `<table>` and
 * `_pkey`, where `<columns>` is one or more of its columns joined by `_`. Prisma cuts the part before
 * the suffix to the last whole character that fits PostgreSQL's 63 bytes with the suffix, so a
 * shorter name matches when that part is such a cut: a prefix of the full part whose next character
 * no longer fits. The `_seq` suffix is the sequence PostgreSQL itself names for a `serial` column
 * (`makeObjectName`), which shortens the table and the column parts separately.
 */
function derivedName(declared: OrmRelation, name: string): boolean {
	const derived = declared.derived;
	if (derived === undefined) return false;
	const table = declared.name;
	/** Whether `base` is the cut of a longer part whose next code point is at `next[at]`. */
	const cutBefore = (base: string, limit: number) => (next: string, at: number) => {
		const bytes = utf8Bytes(base);
		return bytes <= limit && bytes + utf8Width(next.codePointAt(at) as number) > limit;
	};
	if (name.endsWith("_pkey")) {
		const base = name.slice(0, -"_pkey".length);
		const cut = cutBefore(base, MAX_IDENTIFIER_BYTES - "_pkey".length);
		if (
			base === table ||
			(base.length < table.length && table.startsWith(base) && cut(table, base.length))
		)
			return true;
	}
	for (const suffix of derived.suffixes) {
		if (!name.endsWith(suffix)) continue;
		if (suffix === "_seq") {
			for (const column of derived.columns)
				if (pgSerialSequenceName(table, column) === name) return true;
			continue;
		}
		const base = name.slice(0, -suffix.length);
		const cut = cutBefore(base, MAX_IDENTIFIER_BYTES - utf8Bytes(suffix));
		const head = `${table}_`;
		if (base.startsWith(head)) {
			if (joinsColumns(base.slice(head.length), derived.columns, cut)) return true;
		} else if (head.startsWith(base) && cut(head, base.length)) return true;
	}
	return false;
}

/**
 * Whether `text` is one or more of `columns` joined by `_` (a column name may itself hold `_`), or,
 * when `cut(column, at)` says the part was cut before `column`'s code point at `at`, a proper prefix
 * of such a sequence that ends there (a shortened name).
 */
function joinsColumns(
	text: string,
	columns: readonly string[],
	cut: (column: string, at: number) => boolean,
): boolean {
	// starts[at]: a column may begin at `at` (the start, or right after a column and its `_`).
	const starts: boolean[] = new Array<boolean>(text.length + 1).fill(false);
	starts[0] = true;
	for (let at = 0; at <= text.length; at++) {
		if (starts[at] !== true) continue;
		const rest = text.slice(at);
		for (const column of columns) {
			if (column.length === 0) continue;
			if (column === rest) return true;
			if (rest.length < column.length && column.startsWith(rest) && cut(column, rest.length))
				return true;
			if (text.startsWith(column, at) && text[at + column.length] === "_")
				starts[at + column.length + 1] = true;
		}
	}
	return false;
}

/**
 * Every relation the kit's migrations create (`migrationRelations`) must not be named like a
 * relation of the ORM's schema (Better Auth's or the application's: with Drizzle a table, its named
 * indexes and keys, a view, a sequence; with Prisma every model's and view's table, every enum's
 * type, every implicit many-to-many table, every `map:` name, and every index, key and sequence name
 * Prisma derives from a table and its columns; an enum type only when the migrations create a table
 * of its name) in the namespace it resolves to: refused before any
 * I/O. A name whose schema is not known on either side may resolve to any schema on the
 * `search_path`, so it collides with that name in any schema.
 */
export function assertNoRelationCollision(
	created: readonly CreatedRelation[],
	internals: Pick<OrmBindingInternals, "labels" | "relations">,
): void {
	const labels = internals.labels;
	// PostgreSQL stores each name clipped to 63 bytes (whole characters), so names are compared as
	// stored; a name with a lone surrogate is refused (IDENTITY_SCHEMA_MISMATCH) before any match.
	// Schema names are compared as stored too, on both sides.
	const stored = internals.relations.map((declared) => {
		for (const column of declared.derived?.columns ?? []) utf8Bytes(column);
		return pgIdentifier(declared.name);
	});
	const storedSchemas = internals.relations.map((declared) => pgSchema(declared.schema));
	const createdNames = created.map((relation) => pgIdentifier(relation.name));
	const createdSchemas = created.map((relation) => pgSchema(relation.schema));
	for (const [index, relation] of created.entries()) {
		const name = createdNames[index] as string;
		const schema = createdSchemas[index];
		for (const [at, declared] of internals.relations.entries()) {
			if (stored[at] !== name && !derivedName(declared, name)) continue;
			// An enum type collides with a table's row type, never with an index.
			if (declared.kind === "type" && relation.kind !== "table") continue;
			const declaredSchema = storedSchemas[at];
			if (schema !== undefined && declaredSchema !== undefined && schema !== declaredSchema)
				continue;
			throw new RolebookConfigurationError(
				"MODEL_NAME_COLLISION",
				`the Rolebook migrations create "${relation.name}"${relation.schema === undefined ? "" : ` in schema "${relation.schema}"`}, which ${labels.schema} already declares${declared.schema === undefined ? "" : ` in schema "${declared.schema}"`}`,
			);
		}
	}
}
