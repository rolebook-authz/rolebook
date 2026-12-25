/**
 * Durable connector state in the customer's database: command admissions and receipts, the console
 * policy number and hash, and tenant custom-role revisions. It never holds membership, ownership or
 * audit data; those stay in Sharing's tables.
 */

/**
 * The admission of one `sharing.execute` command, written before Sharing can be called. It binds the
 * command ID, once per environment, to the hash of the command (tenant included), the resource it
 * targets and its signed expiry.
 */
export interface ConnectorAdmission {
	readonly tenantId: string;
	readonly commandId: string;
	/** The console's sequence number, 1 or more. It is the command's sequence for good. */
	readonly seq: number;
	/** SHA-256 of the canonical command name and parameters. */
	readonly payloadHash: string;
	readonly resourceType: string;
	readonly resourceId: string;
	/** The command's signed expiry, in milliseconds since the epoch. */
	readonly expiresAt: number;
}

/**
 * - `pending`: admitted; Sharing has not been called for it.
 * - `started`: one executor recorded that it is calling Sharing, exactly once.
 * - `committed`: Sharing committed it; `outcome` is the Sharing revision.
 * - `refused`: Sharing refused the one call made; `outcome` is the refusal code.
 * - `expired`: its signed expiry passed before Sharing was called; it never ran.
 * - `unknown`: Sharing was called and its outcome was not recorded.
 *
 * Only `pending` and `started` change, except that a commit recorded later replaces `unknown`: a
 * commit is a fact. Sharing is never called twice for one admission.
 */
export type ConnectorReceiptState =
	| "pending"
	| "started"
	| "committed"
	| "refused"
	| "expired"
	| "unknown";

/** What the store holds for one command. */
export interface ConnectorReceipt {
	readonly tenantId: string;
	readonly seq: number;
	readonly payloadHash: string;
	readonly resourceType: string;
	readonly resourceId: string;
	readonly expiresAt: number;
	readonly state: ConnectorReceiptState;
	/** The Sharing revision when committed, the refusal code when refused, otherwise undefined. */
	readonly outcome: string | undefined;
}

/**
 * Why `admitCommand` did or did not admit: `admitted` now; the command ID `exists` already;
 * `stale`, another admission has an equal or higher sequence; `jump`, the sequence is more than
 * `MAX_SEQUENCE_STEP` above every admission.
 */
export type ConnectorAdmissionResult = "admitted" | "exists" | "stale" | "jump";

/** A state change of one admission: applied only from one of `from`, and only with this hash. */
export interface ConnectorTransition {
	readonly commandId: string;
	readonly payloadHash: string;
	readonly from: readonly ConnectorReceiptState[];
	readonly to: ConnectorReceiptState;
	readonly outcome?: string;
	/** When set, the change applies only while the signed expiry is at or after this time. */
	readonly notAfterExpiry?: number;
	/**
	 * For `started`: the latest time its owner may still be waiting for Sharing. `sweep` never gives
	 * up on it before then.
	 */
	readonly waitUntil?: number;
}

/** The committed result of an admitted command. */
export interface ConnectorCompletion {
	readonly commandId: string;
	readonly payloadHash: string;
	readonly sharingRevision: string;
}

export interface ConnectorStateStore {
	/** The console environment this store belongs to; the connector refuses any other. */
	readonly environmentId: string;
	/** Highest `seq` of a committed command, 0 when none. This is what `hello` reports. */
	highestCommittedSeq(): Promise<number>;
	readReceipt(commandId: string): Promise<ConnectorReceipt | undefined>;
	/**
	 * Admit a command in one atomic step: only when no admission for this command ID exists, no
	 * other admission of the environment has an equal or higher sequence, and the sequence is at most
	 * `MAX_SEQUENCE_STEP` above the highest one. Concurrent writers on one database are serialized.
	 */
	admitCommand(admission: ConnectorAdmission): Promise<ConnectorAdmissionResult>;
	/** Change the state of one admission. Returns whether it changed. */
	transition(change: ConnectorTransition): Promise<boolean>;
	/**
	 * Record the commit of an admission with this hash, from any state but `committed`; the first
	 * revision is kept. Throws unless the admission is committed afterwards.
	 */
	completeReceipt(input: ConnectorCompletion): Promise<void>;
	/** Whether any `pending` or `started` admission has a sequence below `seq`. */
	hasUnresolvedBefore(seq: number): Promise<boolean>;
	/**
	 * Close admissions nobody will finish: `pending` past its expiry becomes `expired`, and
	 * `started` more than `skewMs` past its owner's `waitUntil` becomes `unknown`. Terminal
	 * admissions are kept: each binds its command ID and holds its sequence for good.
	 */
	sweep(now: number, skewMs: number): Promise<void>;
	/** A JSON value under a fixed key, or undefined when absent. */
	read(key: string): Promise<string | undefined>;
	write(key: string, value: string): Promise<void>;
	/** Write only when the key is absent; returns the value stored afterwards. */
	writeOnce(key: string, value: string): Promise<string>;
	/** Replace the value only while it is `expected` (undefined: absent). Returns whether it did. */
	compareAndSet(key: string, expected: string | undefined, value: string): Promise<boolean>;
	/** Every key with the given prefix and its value, ordered by key. */
	list(prefix: string): Promise<readonly (readonly [string, string])[]>;
}

/** The largest step one admission may take above the highest admitted sequence. */
export const MAX_SEQUENCE_STEP = 2 ** 32;

/** The query surface the SQLite and PostgreSQL executors of the Sharing adapters both offer. */
export interface ConnectorSqlExecutor {
	query(
		sql: string,
		values?: readonly (string | number | null)[],
	): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
}

export type ConnectorSqlDialect = "sqlite" | "postgres";

const PREFIX = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_KEY_LENGTH = 512;
const DEFAULT_PREFIX = "rolebook_connector";
const STATES: ReadonlySet<string> = new Set([
	"pending",
	"started",
	"committed",
	"refused",
	"expired",
	"unknown",
]);

function tables(tablePrefix: string): ConnectorTables {
	if (!PREFIX.test(tablePrefix)) throw new TypeError("Invalid connector table prefix");
	return {
		receipt: `${tablePrefix}_admission`,
		state: `${tablePrefix}_state`,
		sequence: `${tablePrefix}_sequence`,
		guard: `${tablePrefix}_guard`,
		watermark: `${tablePrefix}_watermark`,
	};
}

/** The connector's table names for one prefix. */
export interface ConnectorTables {
	readonly receipt: string;
	readonly state: string;
	readonly sequence: string;
	/** One row per command and scope that a fenced writer claimed or a lookup closed. */
	readonly guard: string;
	/** The highest sequence committed through the fenced path, per environment. */
	readonly watermark: string;
}

/**
 * What a SQL store built by `createSqlConnectorStateStore` offers the connector beyond the public
 * interface: its executor (whose identity names the database), dialect and tables, and the start
 * that also records proof provenance. Internal; captured before the connector wraps the store.
 */
export interface ConnectorSqlInternals {
	readonly executor: ConnectorSqlExecutor;
	readonly dialect: ConnectorSqlDialect;
	readonly environmentId: string;
	readonly tables: ConnectorTables;
	/** `p(n)`: the dialect's placeholder for parameter `n`. */
	readonly p: (n: number) => string;
	/**
	 * Move a `pending` admission to `started` and record that its one call runs bounded and claims
	 * the command's guard (PostgreSQL only). Returns whether it changed.
	 */
	startWithProof(change: {
		readonly commandId: string;
		readonly payloadHash: string;
		readonly waitUntil: number;
	}): Promise<boolean>;
}

const internals = new WeakMap<object, ConnectorSqlInternals>();

/** The internals of a store `createSqlConnectorStateStore` built, or undefined for any other. */
export function connectorSqlInternals(store: unknown): ConnectorSqlInternals | undefined {
	return store !== null && typeof store === "object" ? internals.get(store) : undefined;
}

/**
 * The connector tables. Run them through the application's migration owner, in the same
 * database as the Sharing tables. On PostgreSQL the store's statements expect READ COMMITTED, the
 * default.
 */
export function connectorStateMigrations(options: {
	readonly dialect: ConnectorSqlDialect;
	readonly tablePrefix?: string;
}): readonly string[] {
	if (options.dialect !== "sqlite" && options.dialect !== "postgres")
		throw new TypeError("Invalid SQL dialect");
	const { receipt, state, sequence, guard, watermark } = tables(
		options.tablePrefix ?? DEFAULT_PREFIX,
	);
	const postgres = options.dialect === "postgres";
	const integer = postgres ? "BIGINT" : "INTEGER";
	return Object.freeze([
		`CREATE TABLE IF NOT EXISTS ${receipt} (
  environment_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  seq ${integer} NOT NULL CHECK (seq >= 1),
  payload_hash TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  expires_at ${integer} NOT NULL,
  wait_until ${integer},
  state TEXT NOT NULL CHECK (state IN ('pending', 'started', 'committed', 'refused', 'expired', 'unknown')),
  outcome TEXT,
  PRIMARY KEY (environment_id, command_id)
)`,
		`CREATE INDEX IF NOT EXISTS ${receipt}_seq ON ${receipt} (environment_id, seq)`,
		// Sweeps and predecessor checks read only unresolved admissions.
		`CREATE INDEX IF NOT EXISTS ${receipt}_open ON ${receipt} (environment_id, seq) WHERE state IN ('pending', 'started')`,
		`CREATE TABLE IF NOT EXISTS ${sequence} (
  environment_id TEXT NOT NULL PRIMARY KEY,
  seq ${integer} NOT NULL CHECK (seq >= 0)
)`,
		`CREATE TABLE IF NOT EXISTS ${state} (
  environment_id TEXT NOT NULL,
  state_key TEXT NOT NULL,
  state_value TEXT NOT NULL,
  PRIMARY KEY (environment_id, state_key)
)`,
		// A fenced writer claims its command's guard inside its transaction before any effect; a
		// lookup that proves absence closes it. A closed guard is never claimed again.
		`CREATE TABLE IF NOT EXISTS ${guard} (
  environment_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed', 'closed')),
  PRIMARY KEY (environment_id, command_id, tenant_id, resource_type, resource_id)
)`,
		// The highest sequence committed with its receipt, in the change's own transaction. A lower
		// writer that has not committed yet can no longer commit.
		`CREATE TABLE IF NOT EXISTS ${watermark} (
  environment_id TEXT NOT NULL PRIMARY KEY,
  committed_seq ${integer} NOT NULL CHECK (committed_seq >= 0)
)`,
		// Seeded once from the receipts committed before it existed.
		`INSERT INTO ${watermark} (environment_id, committed_seq)
SELECT environment_id, MAX(seq) FROM ${receipt} WHERE state = 'committed' GROUP BY environment_id
ON CONFLICT (environment_id) DO NOTHING`,
		// PostgreSQL only: whether the admission's one call ran bounded and claimed its guard.
		...(postgres
			? [
					`ALTER TABLE ${receipt} ADD COLUMN IF NOT EXISTS proof TEXT CHECK (proof IS NULL OR proof = 'bounded')`,
				]
			: []),
	]);
}

function validKey(key: string) {
	if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY_LENGTH)
		throw new TypeError("Invalid connector state key");
}

function validEnvironment(environmentId: unknown): asserts environmentId is string {
	if (typeof environmentId !== "string" || environmentId.length === 0 || environmentId.length > 128)
		throw new TypeError("Invalid environment ID");
}

const HASH = /^[0-9a-f]{64}$/;

function validHash(value: unknown) {
	if (typeof value !== "string" || !HASH.test(value)) throw new TypeError("Invalid payload hash");
}

function validAdmission(input: ConnectorAdmission) {
	if (!Number.isSafeInteger(input.seq) || input.seq < 1)
		throw new TypeError("Invalid receipt sequence");
	if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt < 0)
		throw new TypeError("Invalid receipt expiry");
	validHash(input.payloadHash);
}

function validTransition(change: ConnectorTransition) {
	validHash(change.payloadHash);
	if (
		!change.from.length ||
		![...change.from, change.to].every((state) => STATES.has(state)) ||
		(change.notAfterExpiry !== undefined && !Number.isFinite(change.notAfterExpiry)) ||
		(change.waitUntil !== undefined && !Number.isSafeInteger(change.waitUntil))
	)
		throw new TypeError("Invalid transition");
}

function storedCount(value: unknown, what = "sequence"): number {
	const parsed = Number(value ?? 0);
	if (!Number.isSafeInteger(parsed) || parsed < 0) throw new TypeError(`Invalid stored ${what}`);
	return parsed;
}

function storedReceipt(row: Readonly<Record<string, unknown>> | undefined) {
	if (!row) return undefined;
	const { tenant_id, payload_hash, resource_type, resource_id, state, outcome } = row;
	if (
		typeof tenant_id !== "string" ||
		typeof payload_hash !== "string" ||
		typeof resource_type !== "string" ||
		typeof resource_id !== "string" ||
		typeof state !== "string" ||
		!STATES.has(state) ||
		(outcome !== null && typeof outcome !== "string")
	)
		throw new TypeError("Invalid stored receipt");
	return {
		tenantId: tenant_id,
		seq: storedCount(row.seq),
		payloadHash: payload_hash,
		resourceType: resource_type,
		resourceId: resource_id,
		expiresAt: storedCount(row.expires_at, "expiry"),
		state: state as ConnectorReceiptState,
		outcome: outcome ?? undefined,
	} satisfies ConnectorReceipt;
}

/** A SQL-backed store scoped to one console environment. */
export function createSqlConnectorStateStore(options: {
	readonly executor: ConnectorSqlExecutor;
	readonly dialect: ConnectorSqlDialect;
	readonly environmentId: string;
	readonly tablePrefix?: string;
}): ConnectorStateStore {
	const { executor, dialect, environmentId } = options;
	if (dialect !== "sqlite" && dialect !== "postgres") throw new TypeError("Invalid SQL dialect");
	validEnvironment(environmentId);
	const names = tables(options.tablePrefix ?? DEFAULT_PREFIX);
	const { receipt, state, sequence } = names;
	const postgres = dialect === "postgres";
	const p = (n: number) => (postgres ? `$${n}` : "?");
	const columns = `tenant_id, seq, payload_hash, resource_type, resource_id, expires_at, state, outcome`;
	const list = (states: readonly string[]) => states.map((s) => `'${s}'`).join(", ");
	async function readReceipt(commandId: string) {
		const { rows } = await executor.query(
			`SELECT ${columns} FROM ${receipt} WHERE environment_id = ${p(1)} AND command_id = ${p(2)}`,
			[environmentId, commandId],
		);
		return storedReceipt(rows[0]);
	}
	async function readValue(key: string) {
		validKey(key);
		const { rows } = await executor.query(
			`SELECT state_value FROM ${state} WHERE environment_id = ${p(1)} AND state_key = ${p(2)}`,
			[environmentId, key],
		);
		const [row] = rows;
		if (!row) return undefined;
		// A row that holds something other than text is not an absent key: SQLite keeps a BLOB in
		// a TEXT column. Reading it as absent would let a caller start over from nothing.
		if (typeof row.state_value !== "string") throw new Error("Invalid stored state");
		return row.state_value;
	}
	const store: ConnectorStateStore = Object.freeze({
		environmentId,
		async highestCommittedSeq() {
			const { rows } = await executor.query(
				`SELECT COALESCE(MAX(seq), 0) AS seq FROM ${receipt} WHERE environment_id = ${p(1)} AND state = 'committed'`,
				[environmentId],
			);
			return storedCount(rows[0]?.seq);
		},
		readReceipt,
		async admitCommand(input: ConnectorAdmission): Promise<ConnectorAdmissionResult> {
			validAdmission(input);
			const values = [
				environmentId,
				input.commandId,
				input.tenantId,
				input.seq,
				input.payloadHash,
				input.resourceType,
				input.resourceId,
				input.expiresAt,
			];
			const insert = `INSERT INTO ${receipt} (environment_id, command_id, ${columns})`;
			let admitted: boolean;
			if (postgres) {
				await executor.query(
					`INSERT INTO ${sequence} (environment_id, seq) VALUES ($1, 0) ON CONFLICT (environment_id) DO NOTHING`,
					[environmentId],
				);
				// The fence row is locked first, so a waiting admission reads its latest value; the fence
				// moves in the same statement, and only when the admission row was inserted.
				const { rows } = await executor.query(
					`WITH fence AS (
  SELECT seq FROM ${sequence} WHERE environment_id = $1 FOR UPDATE
), admitted AS (
  ${insert}
  SELECT $1::text, $2::text, $3::text, $4::bigint, $5::text, $6::text, $7::text, $8::bigint, 'pending', NULL
  FROM fence WHERE fence.seq < $4::bigint AND $4::bigint <= fence.seq + $9::bigint
  ON CONFLICT (environment_id, command_id) DO NOTHING
  RETURNING seq
)
UPDATE ${sequence} SET seq = admitted.seq FROM admitted WHERE ${sequence}.environment_id = $1
RETURNING 1`,
					[...values, MAX_SEQUENCE_STEP],
				);
				admitted = rows.length > 0;
			} else {
				// One SQLite write statement holds the write lock from its start, so the checks and the
				// insert cannot interleave with another writer.
				const { rows } = await executor.query(
					`${insert}
SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL
WHERE NOT EXISTS (SELECT 1 FROM ${receipt} WHERE environment_id = ? AND seq >= ?)
  AND ? <= (SELECT COALESCE(MAX(seq), 0) FROM ${receipt} WHERE environment_id = ?) + ?
ON CONFLICT (environment_id, command_id) DO NOTHING
RETURNING command_id`,
					[...values, environmentId, input.seq, input.seq, environmentId, MAX_SEQUENCE_STEP],
				);
				admitted = rows.length > 0;
			}
			if (admitted) return "admitted";
			if (await readReceipt(input.commandId)) return "exists";
			const { rows } = await executor.query(
				`SELECT COALESCE(MAX(seq), 0) AS seq FROM ${receipt} WHERE environment_id = ${p(1)}`,
				[environmentId],
			);
			return input.seq > storedCount(rows[0]?.seq) + MAX_SEQUENCE_STEP ? "jump" : "stale";
		},
		async transition(change: ConnectorTransition) {
			validTransition(change);
			const expiry = change.notAfterExpiry === undefined ? "" : ` AND expires_at >= ${p(7)}`;
			// A start through this method records no proof: its call is not known to be bounded.
			const proof = postgres && change.to === "started" ? ", proof = NULL" : "";
			const { rows } = await executor.query(
				`UPDATE ${receipt} SET state = ${p(1)}, outcome = ${p(2)}, wait_until = COALESCE(${p(3)}, wait_until)${proof} WHERE environment_id = ${p(4)} AND command_id = ${p(5)} AND payload_hash = ${p(6)} AND state IN (${list(change.from)})${expiry} RETURNING command_id`,
				[
					change.to,
					change.outcome ?? null,
					change.waitUntil ?? null,
					environmentId,
					change.commandId,
					change.payloadHash,
					...(change.notAfterExpiry === undefined ? [] : [change.notAfterExpiry]),
				],
			);
			return rows.length > 0;
		},
		async completeReceipt(input: ConnectorCompletion) {
			validHash(input.payloadHash);
			await executor.query(
				`UPDATE ${receipt} SET state = 'committed', outcome = ${p(1)} WHERE environment_id = ${p(2)} AND command_id = ${p(3)} AND payload_hash = ${p(4)} AND state <> 'committed'`,
				[input.sharingRevision, environmentId, input.commandId, input.payloadHash],
			);
			const stored = await readReceipt(input.commandId);
			if (stored?.state !== "committed" || stored.payloadHash !== input.payloadHash)
				throw new Error("Receipt not recorded");
		},
		async hasUnresolvedBefore(seq: number) {
			const { rows } = await executor.query(
				`SELECT 1 AS found FROM ${receipt} WHERE environment_id = ${p(1)} AND state IN ('pending', 'started') AND seq < ${p(2)} LIMIT 1`,
				[environmentId, seq],
			);
			return rows.length > 0;
		},
		async sweep(now: number, skewMs: number) {
			if (!Number.isFinite(now) || !Number.isFinite(skewMs)) throw new TypeError("Invalid sweep");
			await executor.query(
				`UPDATE ${receipt} SET state = 'expired' WHERE environment_id = ${p(1)} AND state IN ('pending', 'started') AND state = 'pending' AND expires_at < ${p(2)}`,
				[environmentId, now],
			);
			await executor.query(
				`UPDATE ${receipt} SET state = 'unknown' WHERE environment_id = ${p(1)} AND state IN ('pending', 'started') AND state = 'started' AND COALESCE(wait_until, expires_at) < ${p(2)}`,
				[environmentId, Math.trunc(now - skewMs)],
			);
		},
		read: readValue,
		async write(key: string, value: string) {
			validKey(key);
			await executor.query(
				`INSERT INTO ${state} (environment_id, state_key, state_value) VALUES (${p(1)}, ${p(2)}, ${p(3)})
ON CONFLICT (environment_id, state_key) DO UPDATE SET state_value = excluded.state_value`,
				[environmentId, key, value],
			);
		},
		async writeOnce(key: string, value: string) {
			validKey(key);
			await executor.query(
				`INSERT INTO ${state} (environment_id, state_key, state_value) VALUES (${p(1)}, ${p(2)}, ${p(3)})
ON CONFLICT (environment_id, state_key) DO NOTHING`,
				[environmentId, key, value],
			);
			const stored = await readValue(key);
			if (stored === undefined) throw new Error("Value not recorded");
			return stored;
		},
		async compareAndSet(key: string, expected: string | undefined, value: string) {
			validKey(key);
			if (expected === undefined) {
				const { rows } = await executor.query(
					`INSERT INTO ${state} (environment_id, state_key, state_value) VALUES (${p(1)}, ${p(2)}, ${p(3)})
ON CONFLICT (environment_id, state_key) DO NOTHING RETURNING state_key`,
					[environmentId, key, value],
				);
				return rows.length > 0;
			}
			const { rows } = await executor.query(
				`UPDATE ${state} SET state_value = ${p(1)} WHERE environment_id = ${p(2)} AND state_key = ${p(3)} AND state_value = ${p(4)} RETURNING state_key`,
				[value, environmentId, key, expected],
			);
			return rows.length > 0;
		},
		async list(prefix: string) {
			const { rows } = await executor.query(
				`SELECT state_key, state_value FROM ${state} WHERE environment_id = ${p(1)} AND substr(state_key, 1, ${p(2)}) = ${p(3)} ORDER BY state_key`,
				[environmentId, prefix.length, prefix],
			);
			return rows.map((row) => [String(row.state_key), String(row.state_value)] as const);
		},
	});
	internals.set(
		store,
		Object.freeze({
			executor,
			dialect,
			environmentId,
			tables: Object.freeze(names),
			p,
			async startWithProof(change: {
				readonly commandId: string;
				readonly payloadHash: string;
				readonly waitUntil: number;
			}) {
				validHash(change.payloadHash);
				if (!postgres || !Number.isSafeInteger(change.waitUntil))
					throw new TypeError("Invalid transition");
				const { rows } = await executor.query(
					`UPDATE ${receipt} SET state = 'started', outcome = NULL, wait_until = $1, proof = 'bounded' WHERE environment_id = $2 AND command_id = $3 AND payload_hash = $4 AND state = 'pending' RETURNING command_id`,
					[change.waitUntil, environmentId, change.commandId, change.payloadHash],
				);
				return rows.length > 0;
			},
		}),
	);
	return store;
}

/**
 * A process-local store for one environment. Its state is lost on restart. Use the SQL store in
 * production.
 */
export function createMemoryConnectorStateStore(options: {
	readonly environmentId: string;
}): ConnectorStateStore {
	validEnvironment(options?.environmentId);
	type Row = { -readonly [K in keyof ConnectorReceipt]: ConnectorReceipt[K] } & {
		waitUntil?: number;
	};
	const receipts = new Map<string, Row>();
	const values = new Map<string, string>();
	const view = (row: Row | undefined): ConnectorReceipt | undefined => {
		if (!row) return undefined;
		const { waitUntil: _wait, ...receipt } = row;
		return receipt;
	};
	const highest = () => {
		let max = 0;
		for (const row of receipts.values()) max = Math.max(max, row.seq);
		return max;
	};
	return Object.freeze({
		environmentId: options.environmentId,
		async highestCommittedSeq() {
			let max = 0;
			for (const row of receipts.values())
				if (row.state === "committed") max = Math.max(max, row.seq);
			return max;
		},
		async readReceipt(commandId: string) {
			return view(receipts.get(commandId));
		},
		async admitCommand(input: ConnectorAdmission): Promise<ConnectorAdmissionResult> {
			validAdmission(input);
			if (receipts.has(input.commandId)) return "exists";
			const max = highest();
			if (input.seq <= max) return "stale";
			if (input.seq > max + MAX_SEQUENCE_STEP) return "jump";
			receipts.set(input.commandId, {
				tenantId: input.tenantId,
				seq: input.seq,
				payloadHash: input.payloadHash,
				resourceType: input.resourceType,
				resourceId: input.resourceId,
				expiresAt: input.expiresAt,
				state: "pending",
				outcome: undefined,
			});
			return "admitted";
		},
		async transition(change: ConnectorTransition) {
			validTransition(change);
			const row = receipts.get(change.commandId);
			if (
				!row ||
				row.payloadHash !== change.payloadHash ||
				!change.from.includes(row.state) ||
				(change.notAfterExpiry !== undefined && !(row.expiresAt >= change.notAfterExpiry))
			)
				return false;
			row.state = change.to;
			row.outcome = change.outcome;
			if (change.waitUntil !== undefined) row.waitUntil = change.waitUntil;
			return true;
		},
		async completeReceipt(input: ConnectorCompletion) {
			validHash(input.payloadHash);
			const row = receipts.get(input.commandId);
			if (!row || row.payloadHash !== input.payloadHash) throw new Error("Receipt not recorded");
			if (row.state !== "committed") {
				row.state = "committed";
				row.outcome = input.sharingRevision;
			}
		},
		async hasUnresolvedBefore(seq: number) {
			for (const row of receipts.values())
				if ((row.state === "pending" || row.state === "started") && row.seq < seq) return true;
			return false;
		},
		async sweep(now: number, skewMs: number) {
			if (!Number.isFinite(now) || !Number.isFinite(skewMs)) throw new TypeError("Invalid sweep");
			for (const row of receipts.values()) {
				if (row.state === "pending" && row.expiresAt < now) row.state = "expired";
				else if (row.state === "started" && (row.waitUntil ?? row.expiresAt) < now - skewMs)
					row.state = "unknown";
			}
		},
		async read(key: string) {
			validKey(key);
			return values.get(key);
		},
		async write(key: string, value: string) {
			validKey(key);
			values.set(key, value);
		},
		async writeOnce(key: string, value: string) {
			validKey(key);
			if (!values.has(key)) values.set(key, value);
			return values.get(key) as string;
		},
		async compareAndSet(key: string, expected: string | undefined, value: string) {
			validKey(key);
			if (values.get(key) !== expected) return false;
			values.set(key, value);
			return true;
		},
		async list(prefix: string) {
			return [...values]
				.filter(([key]) => key.startsWith(prefix))
				.sort(([a], [b]) => (a < b ? -1 : 1));
		},
	});
}
