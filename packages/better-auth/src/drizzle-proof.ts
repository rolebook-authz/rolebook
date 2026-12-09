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

const IDENTITY_SQL = `SELECT current_database()::text AS name, d.oid::text AS oid, pg_is_in_recovery() AS recovery,
  pg_postmaster_start_time()::text AS started, pg_backend_pid() AS pid
FROM pg_database d WHERE d.datname = current_database()`;
/** Readable by superusers and `pg_monitor` only on some servers: compared when both sides read it. */
const SYSTEM_SQL = "SELECT system_identifier::text AS system FROM pg_control_system()";
const TRY_LOCK_SQL = "SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired";
const UNLOCK_SQL = "SELECT pg_advisory_unlock($1::int4, $2::int4) AS released";
/** A transaction-scoped try: in autocommit it is released when the statement ends. */
const TRY_XACT_LOCK_SQL =
	"SELECT pg_try_advisory_xact_lock($1::int4, $2::int4) AS acquired, pg_backend_pid() AS pid";
/** The holders of the two-key advisory lock in the current database. */
const HOLDERS_SQL = `SELECT l.pid FROM pg_locks l
WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
  AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND l.classid = ($1::int4)::oid AND l.objid = ($2::int4)::oid`;

interface Identity {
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

function compareIdentity(pool: Identity, other: Identity, side: string): void {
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
 * Prove that `probe` (the application's Drizzle `db`, autocommit and inside `db.transaction`) and
 * `pool` reach the same database on the same server, and that neither is a standby:
 *
 * 1. the database name, its OID and the postmaster start time agree (and the cluster system
 *    identifier, when both sides may read it), and `pg_is_in_recovery()` is false on both;
 * 2. a pool connection takes a session advisory lock on a fresh random key (another key is drawn
 *    if someone else holds it). Through `db`, `pg_locks` of `db`'s current database shows that
 *    lock held by exactly that pool connection's pid, and `db` cannot take it. The pool
 *    connection releases it;
 * 3. inside a `db` transaction, `db` takes the same key as a transaction lock. Through the pool,
 *    `pg_locks` shows it held by that transaction's pid and the pool connection cannot take it.
 *    After the transaction commits, the pool connection can take it again (and releases it).
 *
 * A lock is visible to another session only inside the same database of the same server, so a
 * coincidental holder of the key elsewhere cannot satisfy steps 2 and 3. Every lock and connection
 * is released on every path; on any error the pool connection is destroyed rather than returned.
 * Needs two connections at once: one from `pool`, one through `db`.
 */
export async function proveSameDatabase(
	pool: ProofPool,
	internals: DrizzleBindingInternals,
): Promise<void> {
	let client: PoolClient | undefined;
	let released = false;
	let abandoned = false;
	const release = (destroy: boolean) => {
		if (client === undefined || released) return;
		released = true;
		client.release(destroy ? true : undefined);
	};
	const onPool = async (text: string, values: unknown[] = []) => {
		if (abandoned || released || client === undefined)
			throw databaseMismatch("the proof was abandoned");
		return (await client.query(text, values)).rows;
	};
	const proof = async (): Promise<void> => {
		const probe = internals.probe;
		client = await pool.connect();
		if (abandoned) {
			// The deadline passed while the pool was exhausted: give the late connection back at once.
			release(true);
			return;
		}
		const poolIdentity = identityOf(await onPool(IDENTITY_SQL), "storage.pool");
		const dbIdentity = identityOf(await probe.query(IDENTITY_SQL), "the Drizzle database");
		compareIdentity(poolIdentity, dbIdentity, "the Drizzle database");
		const poolSystem = await systemIdentifier(() => onPool(SYSTEM_SQL));
		const dbSystem = await systemIdentifier(() => probe.query(SYSTEM_SQL));
		if (poolSystem !== undefined && dbSystem !== undefined && poolSystem !== dbSystem)
			throw databaseMismatch("storage.pool and the Drizzle database are different clusters");
		// Step 2: the pool holds, `db` observes.
		let key: [number, number] | undefined;
		for (let attempt = 0; attempt < 5 && key === undefined; attempt++) {
			const candidate = randomKey();
			if (flag(await onPool(TRY_LOCK_SQL, candidate), "acquired")) key = candidate;
		}
		if (key === undefined) throw databaseMismatch("no free advisory lock key was found");
		const seen = pids(await probe.query(HOLDERS_SQL, key));
		if (seen.size !== 1 || !seen.has(poolIdentity.pid))
			throw databaseMismatch("the Drizzle database does not see storage.pool's advisory lock");
		if (flag(await probe.query(TRY_XACT_LOCK_SQL, key), "acquired"))
			throw databaseMismatch("the Drizzle database took a lock storage.pool holds");
		if (!flag(await onPool(UNLOCK_SQL, key), "released"))
			throw databaseMismatch("storage.pool lost its advisory lock");
		// Step 3: a `db` transaction holds, the pool observes.
		await probe.transaction(async (query: DrizzleProbeQuery) => {
			const held = await query(TRY_XACT_LOCK_SQL, key);
			if (!flag(held, "acquired"))
				throw databaseMismatch("a Drizzle transaction could not take a free advisory lock");
			const holder = Number(held[0]?.pid);
			compareIdentity(
				poolIdentity,
				identityOf(await query(IDENTITY_SQL), "a Drizzle transaction"),
				"a Drizzle transaction",
			);
			const holders = pids(await onPool(HOLDERS_SQL, key));
			if (holders.size !== 1 || !holders.has(holder))
				throw databaseMismatch("storage.pool does not see a Drizzle transaction's advisory lock");
			if (flag(await onPool(TRY_LOCK_SQL, key), "acquired")) {
				await onPool(UNLOCK_SQL, key);
				throw databaseMismatch("storage.pool took a lock a Drizzle transaction holds");
			}
		});
		// After commit the transaction lock is gone: the pool takes and releases it.
		if (!flag(await onPool(TRY_LOCK_SQL, key), "acquired"))
			throw databaseMismatch("the Drizzle transaction's advisory lock outlived its commit");
		if (!flag(await onPool(UNLOCK_SQL, key), "released"))
			throw databaseMismatch("storage.pool lost its advisory lock");
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			abandoned = true;
			// Destroying the connection drops any session lock and frees its pool slot, so a `db`
			// query waiting for that slot (a shared single-connection pool) can finish.
			release(true);
			reject(
				databaseMismatch(
					`the proof did not finish within ${proofTimeoutMs} ms (it needs a pool connection and a Drizzle connection at once)`,
				),
			);
		}, proofTimeoutMs);
	});
	const running = proof();
	try {
		await Promise.race([running, deadline]);
		release(false);
	} catch (error) {
		release(true);
		if (error instanceof RolebookConfigurationError) throw error;
		const failure = databaseMismatch((error as Error)?.message ?? String(error));
		(failure as { cause?: unknown }).cause = error;
		throw failure;
	} finally {
		clearTimeout(timer);
		running.catch(() => {});
	}
}

/** The columns Rolebook reads, per table, with the PostgreSQL types it accepts. */
const ID_TYPES = new Set(["text", "varchar", "uuid"]);
const TEXT_TYPES = new Set(["text", "varchar", "citext"]);

interface Expected {
	readonly what: string;
	readonly table: string;
	readonly columns: readonly { readonly name: string; readonly types: ReadonlySet<string> }[];
	/** The column that must be a single-column primary key or unique constraint. */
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
  has_column_privilege(a.attrelid, a.attnum, 'SELECT') AS readable
FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped`;
const KEY_SQL = `SELECT 1 AS present FROM pg_constraint
WHERE conrelid = $1::oid AND contype IN ('p', 'u') AND conkey = ARRAY[$2::int2]`;
const REGCLASS_SQL = "SELECT to_regclass($1::text)::oid::text AS oid";

/**
 * Check, through the pool's own role and `search_path`, that Better Auth's user and member tables
 * named by the Drizzle schema exist as tables, have each column Rolebook reads with an accepted
 * type, keep `id` as a primary key or unique column, and that the pool role may read those columns,
 * take the row locks the fences take (`FOR SHARE`) and the `SHARE` table lock member removal takes.
 * Then check that the Drizzle `db` (autocommit and in a transaction) resolves the same names to the
 * same tables. Any difference is `IDENTITY_SCHEMA_MISMATCH`.
 */
export async function verifyIdentitySchema(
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
			schemaMismatch(`${name}."${expected.key}" is not a primary key or unique column`);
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

/**
 * A Rolebook table whose name is also a table of the Drizzle schema (Better Auth's or the
 * application's) would be the same relation on the shared `search_path`: refused.
 */
export function assertNoTableCollision(
	rolebookTables: Iterable<string>,
	internals: DrizzleBindingInternals,
): void {
	const appTables = new Set(internals.schemaTables.map((table) => table.name));
	for (const name of rolebookTables)
		if (appTables.has(name))
			throw new RolebookConfigurationError(
				"MODEL_NAME_COLLISION",
				`the Rolebook table "${name}" has the name of a table in the Drizzle schema`,
			);
}
