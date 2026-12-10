/**
 * Startup proofs for the Drizzle PostgreSQL storage arm. Better Auth writes through the
 * application's Drizzle `db`; Rolebook reads and locks Better Auth's rows through its own executor
 * over `pool`. Rolebook's fences are sound only when both reach the same live PostgreSQL database
 * and the same user and member tables, so the kit proves that at construction and again right
 * before any migration DDL. Every failure is a `RolebookConfigurationError`; nothing here writes.
 */
import type { DrizzleBindingInternals, DrizzleProbeQuery } from "./drizzle-binding.js";
import { RolebookConfigurationError } from "./errors.js";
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

/** Internal test seam: the proof's deadline. */
let proofTimeoutMs = 15_000;

export function useDrizzleProofTimeout(ms: number | undefined): void {
	proofTimeoutMs = ms ?? 15_000;
}

function databaseMismatch(message: string): RolebookConfigurationError {
	return new RolebookConfigurationError(
		"DATABASE_MISMATCH",
		`the Drizzle database and storage.pool are not proven to be the same PostgreSQL database: ${message}`,
	);
}

function schemaMismatch(message: string): never {
	throw new RolebookConfigurationError("IDENTITY_SCHEMA_MISMATCH", message);
}

/**
 * The database identity, read inside the transaction whose backend holds (or looks for) the lock.
 * The postmaster start time is compared as epoch seconds: its text form follows the session's
 * `TimeZone`, which two connections to one server may set differently.
 */
const IDENTITY_SQL = `SELECT current_database()::text AS name, d.oid::text AS oid, pg_is_in_recovery() AS recovery,
  extract(epoch FROM pg_postmaster_start_time())::text AS started, pg_backend_pid() AS pid
FROM pg_database d WHERE d.datname = current_database()`;
/** Readable by superusers and `pg_monitor` only on some servers: compared when both sides read it. */
const SYSTEM_SQL = "SELECT system_identifier::text AS system FROM pg_control_system()";
/** Transaction-scoped: released at the end of its transaction, never left on a pooled connection. */
const TRY_XACT_LOCK_SQL = "SELECT pg_try_advisory_xact_lock($1::int4, $2::int4) AS acquired";
/** The holders of the two-key advisory lock in the current database. */
const HOLDERS_SQL = `SELECT l.pid FROM pg_locks l
WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.classid = ($1::int4)::oid AND l.objid = ($2::int4)::oid`;

/** The parts of a connection's identity the proof compares. */
export interface Identity {
	readonly name: string;
	readonly oid: string;
	readonly recovery: boolean;
	readonly started: string;
	readonly pid: number;
}

function identityOf(rows: readonly Readonly<Record<string, unknown>>[], side: string): Identity {
	const row = rows.length === 1 ? rows[0] : undefined;
	if (
		row === undefined ||
		typeof row.name !== "string" ||
		typeof row.oid !== "string" ||
		typeof row.recovery !== "boolean" ||
		typeof row.started !== "string"
	)
		throw databaseMismatch(`${side} returned no database identity`);
	const pid = Number(row.pid);
	if (!Number.isSafeInteger(pid)) throw databaseMismatch(`${side} returned no backend pid`);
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
export function compareIdentity(pool: Identity, other: Identity, side: string): void {
	if (pool.recovery)
		throw databaseMismatch("storage.pool reaches a server in recovery (a standby)");
	if (other.recovery) throw databaseMismatch(`${side} reaches a server in recovery (a standby)`);
	if (pool.name !== other.name)
		throw databaseMismatch(`storage.pool is in "${pool.name}" and ${side} in "${other.name}"`);
	if (pool.oid !== other.oid)
		throw databaseMismatch(`storage.pool and ${side} see different database OIDs`);
	if (pool.started !== other.started)
		throw databaseMismatch(`storage.pool and ${side} reach servers started at different times`);
}

async function systemIdentifier(
	read: () => Promise<readonly Readonly<Record<string, unknown>>[]>,
): Promise<string | undefined> {
	try {
		const value = (await read())[0]?.system;
		return typeof value === "string" ? value : undefined;
	} catch {
		return undefined;
	}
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
 * destroyed instead, and how long the proof waits for a `db` transaction that has begun to end.
 */
const ROLLBACK_GRACE_MS = 2_000;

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
 * Bound a proof transaction on the server, from its first statement on: the server cancels any
 * later statement or lock wait that runs longer than `ms` (the time left until the deadline when
 * the transaction starts), and ends the session when the transaction sits idle for `ms` plus twice
 * the grace, a backstop for a client that stops answering.
 */
function boundSql(ms: number): string {
	const bound = Math.max(1, Math.ceil(ms));
	const idle = bound + ROLLBACK_GRACE_MS * 2;
	return `SELECT set_config('statement_timeout', '${bound}', true), set_config('lock_timeout', '${bound}', true), set_config('idle_in_transaction_session_timeout', '${idle}', true)`;
}

/**
 * Prove that `probe` (the application's Drizzle `db`, autocommit and inside `db.transaction`) and
 * `pool` reach the same database on the same server, and that neither is a standby. Both sides work
 * in explicit transactions and take only transaction-scoped advisory locks, reading the backend pid
 * inside the same transaction, so nothing outlives a transaction (also behind a transaction-mode
 * pooler, which pins one server connection per transaction):
 *
 * 1. the pool opens a transaction on one checked-out connection and reads its identity: database
 *    name, OID, postmaster start time (as epoch), pid, and `pg_is_in_recovery()`; `db` reads the
 *    same in autocommit (and the cluster system identifier is compared when both may read it);
 * 2. the pool's transaction takes a transaction lock on a fresh random key;
 * 3. inside a `db` transaction, `db` reads its identity, sees in `pg_locks` the pool's key held by
 *    exactly the pool transaction's pid, fails to take it, and takes a second fresh key; the pool's
 *    transaction then sees that key held by exactly the `db` transaction's pid and fails to take it.
 *
 * A lock is visible to another session only inside the same database of the same server, so a
 * coincidental holder of a key elsewhere cannot satisfy step 3. Each transaction's first statement
 * bounds it on the server (`boundSql`); locks are taken only after it. The pool connection is
 * committed and released on success, and rolled back (or destroyed) on any failure.
 *
 * The proof settles at most `2 * ROLLBACK_GRACE_MS` after its deadline: it rolls back the pool
 * transaction (destroying the connection when the rollback does not finish within the grace), then,
 * if the `db` transaction has begun, waits up to the grace for it to end (each of its further
 * statements fails at once). If it has not ended by then (its driver does not answer), the proof
 * refuses anyway. That `db` transaction may then stay open on its Drizzle connection until the
 * server's bounds end it or the driver gives up; it holds at most a transaction-scoped advisory lock
 * on a random key, and nothing if its first statement never ran. Needs two connections at once: one
 * from `pool`, one through `db`.
 */
export async function proveSameDatabase(
	pool: ProofPool,
	internals: DrizzleBindingInternals,
): Promise<void> {
	const deadlineAt = Date.now() + proofTimeoutMs;
	const remaining = () => Math.max(1, deadlineAt - Date.now());
	let client: PoolClient | undefined;
	let released = false;
	let abandoned = false;
	/** "open" from the first statement of the db transaction until `db.transaction` settles. */
	const dbTransaction: { state: "none" | "open" | "closed" } = { state: "none" };
	let inTransaction = false;
	const release = (destroy: boolean) => {
		if (client === undefined || released) return;
		released = true;
		client.release(destroy ? true : undefined);
	};
	/**
	 * End the pool transaction before returning: ROLLBACK (queued after a statement still running,
	 * which the server ends by the deadline), then give the connection back. A rollback that fails
	 * or does not finish within the grace destroys the connection instead.
	 */
	const rollbackOrDestroy = async (): Promise<void> => {
		const held = client;
		if (held === undefined || released) return;
		if (!inTransaction) return release(false);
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
		if (abandoned || released || client === undefined)
			throw databaseMismatch("the proof was abandoned");
		return (await client.query(text, values)).rows;
	};
	const guarded =
		(query: DrizzleProbeQuery): DrizzleProbeQuery =>
		(text, values) => {
			if (abandoned) return Promise.reject(databaseMismatch("the proof was abandoned"));
			return query(text, values);
		};
	const proof = async (): Promise<void> => {
		const probe = internals.probe;
		const connected = await pool.connect();
		client = connected;
		if (abandoned) {
			// The deadline passed while the pool was exhausted: give the late connection back at once.
			release(true);
			return;
		}
		// Read before the transaction: without the privilege it fails, which would abort it.
		const poolSystem = await systemIdentifier(() => onPool(SYSTEM_SQL));
		inTransaction = true;
		await onPool("BEGIN");
		await onPool(boundSql(remaining()));
		const poolIdentity = identityOf(await onPool(IDENTITY_SQL), "storage.pool");
		const dbQuery = guarded(probe.query);
		compareIdentity(
			poolIdentity,
			identityOf(await dbQuery(IDENTITY_SQL), "the Drizzle database"),
			"the Drizzle database",
		);
		const dbSystem = await systemIdentifier(() => dbQuery(SYSTEM_SQL));
		if (poolSystem !== undefined && dbSystem !== undefined && poolSystem !== dbSystem)
			throw databaseMismatch("storage.pool and the Drizzle database are different clusters");
		const poolKey = await freeKey((key) => onPool(TRY_XACT_LOCK_SQL, key));
		try {
			await probe.transaction(async (raw) => {
				dbTransaction.state = "open";
				const query = guarded(raw);
				await query(boundSql(remaining()));
				const dbIdentity = identityOf(await query(IDENTITY_SQL), "a Drizzle transaction");
				compareIdentity(poolIdentity, dbIdentity, "a Drizzle transaction");
				const seen = pids(await query(HOLDERS_SQL, poolKey));
				if (seen.size !== 1 || !seen.has(poolIdentity.pid))
					throw databaseMismatch("the Drizzle database does not see storage.pool's advisory lock");
				if (flag(await query(TRY_XACT_LOCK_SQL, poolKey), "acquired"))
					throw databaseMismatch("the Drizzle database took a lock storage.pool holds");
				const dbKey = await freeKey((key) => query(TRY_XACT_LOCK_SQL, key));
				const holders = pids(await onPool(HOLDERS_SQL, dbKey));
				if (holders.size !== 1 || !holders.has(dbIdentity.pid))
					throw databaseMismatch("storage.pool does not see a Drizzle transaction's advisory lock");
				if (flag(await onPool(TRY_XACT_LOCK_SQL, dbKey), "acquired"))
					throw databaseMismatch("storage.pool took a lock a Drizzle transaction holds");
			});
		} finally {
			dbTransaction.state = "closed";
		}
		await onPool("COMMIT");
		inTransaction = false;
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<"deadline">((resolve) => {
		timer = setTimeout(() => resolve("deadline"), proofTimeoutMs);
	});
	const running = proof();
	running.catch(() => {});
	try {
		const first = await Promise.race([running.then(() => "done" as const), deadline]);
		if (first === "deadline") {
			abandoned = true;
			// Roll back the pool transaction (its lock ends with it) and free its pool slot, so a `db`
			// transaction waiting for that slot (a shared single-connection pool) can start, fail at its
			// first statement and roll back. A statement still running ends at the deadline on the
			// server (`statement_timeout`).
			await rollbackOrDestroy();
			// A `db` transaction that has begun may hold its lock: wait, bounded, until it has ended. Its
			// statements fail at once now, and the server cancels a running one (`statement_timeout`).
			if (dbTransaction.state === "open" && !(await settlesWithin(running, ROLLBACK_GRACE_MS)))
				throw databaseMismatch(
					`the proof did not finish within ${proofTimeoutMs} ms, and its Drizzle transaction did not end within ${ROLLBACK_GRACE_MS} ms more (the Drizzle connection does not answer); the server ends that transaction by its own timeouts`,
				);
			throw databaseMismatch(
				`the proof did not finish within ${proofTimeoutMs} ms (it needs a pool connection and a Drizzle connection at once)`,
			);
		}
		release(false);
	} catch (error) {
		// A failure inside the `db` transaction has already rolled it back (the proof awaited it).
		await rollbackOrDestroy();
		// A statement the server cancelled at the deadline (`statement_timeout`), directly or wrapped by Drizzle.
		const cancelled = (value: unknown) =>
			(value as { readonly code?: unknown } | null)?.code === "57014";
		if (cancelled(error) || cancelled((error as { readonly cause?: unknown } | null)?.cause))
			throw databaseMismatch(
				`the proof did not finish within ${proofTimeoutMs} ms (it needs a pool connection and a Drizzle connection at once)`,
			);
		if (error instanceof RolebookConfigurationError) throw error;
		// Drizzle wraps driver errors ("Failed query: ..."): keep the driver's reason in the message.
		const cause = (error as { readonly cause?: unknown } | null)?.cause;
		const reason = (error as Error)?.message ?? String(error);
		const failure = databaseMismatch(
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

/** Take a transaction lock on a fresh random key (another is drawn if someone else holds it). */
async function freeKey(
	tryLock: (key: [number, number]) => Promise<readonly Readonly<Record<string, unknown>>[]>,
): Promise<[number, number]> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const candidate = randomKey();
		if (flag(await tryLock(candidate), "acquired")) return candidate;
	}
	throw databaseMismatch("no free advisory lock key was found");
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

const RELATION_SQL = `SELECT c.oid::text AS oid, c.relkind::text AS kind, n.oid::text AS namespace,
  has_schema_privilege(n.oid, 'USAGE') AS usage, has_any_column_privilege(c.oid, 'UPDATE') AS row_lock,
  (has_table_privilege(c.oid, 'UPDATE') OR has_table_privilege(c.oid, 'DELETE') OR has_table_privilege(c.oid, 'TRUNCATE')) AS table_lock
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass($1::text)`;
const COLUMNS_SQL = `SELECT a.attname::text AS name, a.attnum::int AS num, t.typname::text AS type,
  t.typtype::text AS kind, has_column_privilege(a.attrelid, a.attnum, 'SELECT') AS readable
FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped`;
/** A valid, non-partial unique index on exactly that column (primary keys and unique constraints have one). */
const KEY_SQL = `SELECT 1 AS present FROM pg_index
WHERE indrelid = $1::oid AND indisunique AND indisvalid AND indpred IS NULL AND indexprs IS NULL
  AND indnkeyatts = 1 AND indkey[0] = $2::int2`;
const REGCLASS_SQL = "SELECT to_regclass($1::text)::oid::text AS oid";

/**
 * Check, through the pool's own role and `search_path`, that Better Auth's user and member tables
 * named by the Drizzle schema exist as tables, have each column Rolebook reads with an accepted
 * type, keep `id` unique on its own, and that the pool role may read those columns, take the row
 * locks the fences take (`FOR SHARE`) and the `SHARE` table lock member removal takes. Then check
 * that the Drizzle `db` (autocommit and in a transaction) resolves the same names to the same
 * tables. Any difference, or a permission error while looking, is `IDENTITY_SCHEMA_MISMATCH`.
 */
export async function verifyIdentitySchema(
	query: (
		sql: string,
		values?: readonly (string | number)[],
	) => Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>,
	internals: DrizzleBindingInternals,
): Promise<void> {
	try {
		await verifyTables(query, internals);
	} catch (error) {
		// `to_regclass` of a schema-qualified name the role may not use raises instead of returning NULL.
		if ((error as { readonly code?: unknown } | null)?.code === "42501")
			schemaMismatch(
				`storage.pool's role or the Drizzle database's role may not look up Better Auth's tables: ${(error as Error).message}`,
			);
		throw error;
	}
}

async function verifyTables(
	query: (
		sql: string,
		values?: readonly (string | number)[],
	) => Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>,
	internals: DrizzleBindingInternals,
): Promise<void> {
	const tables = internals.tables;
	const resolved: { readonly name: string; readonly oid: string }[] = [];
	for (const expected of expectations(tables)) {
		const name = quotedTable(tables, expected.table);
		const { rows } = await query(RELATION_SQL, [name]);
		const relation = rows[0];
		if (relation === undefined)
			schemaMismatch(
				`Better Auth's ${expected.what} table ${name} does not exist for storage.pool`,
			);
		if (relation.kind !== "r" && relation.kind !== "p")
			schemaMismatch(`Better Auth's ${expected.what} relation ${name} is not a table`);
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
			(await query(COLUMNS_SQL, [oid])).rows.map((row) => [String(row.name), row]),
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
		const { rows: keys } = await query(KEY_SQL, [oid, Number(keyColumn?.num)]);
		if (keys.length === 0)
			schemaMismatch(
				`${name}."${expected.key}" is not a primary key, unique constraint or unique index on that column alone`,
			);
		resolved.push({ name, oid });
	}
	const sameTables = async (run: DrizzleProbeQuery, side: string) => {
		for (const { name, oid } of resolved) {
			const rows = await run(REGCLASS_SQL, [name]);
			if (rows.length !== 1 || rows[0]?.oid !== oid)
				schemaMismatch(`${side} resolves ${name} to a different table than storage.pool`);
		}
	};
	await sameTables(internals.probe.query, "the Drizzle database");
	await internals.probe.transaction((run) => sameTables(run, "a Drizzle transaction"));
}

const NAME = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
/** Every relation a migration statement names when it creates one: tables and indexes. */
const CREATES = new RegExp(
	String.raw`\bCREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX)\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(${NAME}(?:\s*\.\s*${NAME})?)`,
	"gi",
);

function unquote(part: string): string {
	return part.startsWith('"') ? part.slice(1, -1).replaceAll('""', '"') : part.toLowerCase();
}

/**
 * Internal: the relations (tables and indexes) the migration SQL creates by name, each with its
 * kind and its schema when qualified. Names PostgreSQL picks itself (`<table>_pkey`, ...) are left out: it picks
 * one that is free.
 */
export function migrationRelations(steps: Iterable<{ readonly sql: string }>): readonly {
	readonly schema: string | undefined;
	readonly name: string;
	readonly kind: "table" | "index";
}[] {
	const found = new Map<
		string,
		{ readonly schema: string | undefined; readonly name: string; readonly kind: "table" | "index" }
	>();
	for (const step of steps)
		for (const match of step.sql.matchAll(CREATES)) {
			const kind: "table" | "index" =
				(match[1] ?? "").toUpperCase() === "TABLE" ? "table" : "index";
			const parts = (match[2] ?? "").split(new RegExp(String.raw`\s*\.\s*(?=${NAME}$)`));
			const relation =
				parts.length === 2
					? { schema: unquote(parts[0] ?? ""), name: unquote(parts[1] ?? ""), kind }
					: { schema: undefined, name: unquote(parts[0] ?? ""), kind };
			found.set(`${kind}:${relation.schema ?? ""}.${relation.name}`, relation);
		}
	return [...found.values()];
}

/**
 * Every relation the kit's migrations create must not be named like a relation of the Drizzle
 * schema (Better Auth's or the application's: a table, its named indexes and keys, a view, a
 * sequence; an enum type only when the migrations create a table of its name) in the namespace it
 * resolves to: refused before any I/O. An unqualified name on either
 * side may resolve to any schema on the `search_path`, so it collides with that name in any schema.
 */
export function assertNoRelationCollision(
	steps: Iterable<{ readonly sql: string }>,
	internals: DrizzleBindingInternals,
): void {
	for (const created of migrationRelations(steps))
		for (const declared of internals.relations) {
			if (declared.name !== created.name) continue;
			// An enum type collides with a table's row type, never with an index.
			if (declared.kind === "type" && created.kind !== "table") continue;
			if (
				created.schema !== undefined &&
				declared.schema !== undefined &&
				created.schema !== declared.schema
			)
				continue;
			throw new RolebookConfigurationError(
				"MODEL_NAME_COLLISION",
				`the Rolebook migrations create "${created.name}", which the Drizzle schema already declares`,
			);
		}
}
