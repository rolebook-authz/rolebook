import { types } from "node:util";
import { canonicalValueJson } from "@rolebook/core";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import type { QueryExecutor } from "./directory.js";
/**
 * Internal (no package export, no caller yet): the same-snapshot binding verifier of increment
 * 1B.1.
 *
 * It answers one question through the executor supplied per call: in one committed state of the
 * database, is this deployment enrolled exactly as configured, with its complete resource family
 * catalog, and does each requested subject have exactly one eligible source (the 1A evidence) and
 * exactly one active binding whose incarnations match it? The answer is immutable evidence tied to
 * each binding's generation, or a refusal. It is never an authorization result, and it creates,
 * retires or advances nothing: no statement it runs writes.
 *
 * The durable facts are read from three ledger relations, named by the configuration (no
 * migration creates them yet; tests create fixtures). On SQLite every relation the verifier reads,
 * the three ledger relations and the source's user and membership tables alike, is named in the
 * durable `main` schema, on reads and writes: a temporary or attached relation of the same name is
 * never read, and a relation missing from `main` is a database error (the 1A source's own rule).
 *
 * - deployment `(deployment_id, status, source, catalog)`: one row per deployment. `status` must
 *   be `enrolled`. `source` and `catalog` hold canonical JSON (keys sorted, no whitespace) of the
 *   evidence source configuration and of the complete family catalog, compared as exact text. The
 *   deployment identity is configured explicitly, independent of any table prefix.
 * - families `(deployment_id, family, storage, status)`: one `enrolled` row per family, `storage`
 *   the canonical JSON of its physical mapping. The rows must be exactly the configured catalog,
 *   which must also be exactly the deployment's recorded catalog: a partial configuration over a
 *   partial enrollment still fails against the recorded catalog.
 * - bindings `(deployment_id, tenant_id, subject_type, subject_id, mode, generation, state,
 *   membership_incarnation, user_incarnation)`: the current binding of one subject in one tenant.
 *   `state` must be `active`, `mode` the configured mode, `generation` a positive `bigint`
 *   (SQLite `integer`), read as decimal text and compared as a `bigint`, never a JavaScript number.
 *   `membership_incarnation` is present exactly in membership-table mode and `user_incarnation`
 *   exactly when the user incarnation column is configured; each present one must equal the
 *   evidence, an absent one must be SQL NULL.
 *
 * Exact types throughout: ledger text must be declared `text` or `varchar` on PostgreSQL and have
 * the `text` storage class on SQLite (read as stored bytes, as in 1A), the generation `int8` or the
 * `integer` storage class. Every relation is matched by its keys and every candidate row is read
 * back exactly before any status is considered, so a duplicate, including one only a non-exact
 * collation matched, refuses. The 1A source checks apply unchanged, including duplicates where one
 * row matches and another is ineligible or mismatched.
 *
 * One statement, one snapshot: every fact (deployment, families, and for each subject its source
 * rows and its binding) is read by a single statement, each relation's candidate rows aggregated
 * as JSON text by a scalar subquery, and checked per requested key exactly as 1A does.
 *
 * - Read (`purpose: "read"`, strict pages): through the executor supplied per call (a transaction
 *   connection or a pool), exactly one statement, so one statement snapshot. No locks, no writes,
 *   valid in a READ ONLY transaction and under SQLite `query_only`.
 * - Write (`purpose: "write"`): only through a lease from `withPostgresBindingWrite` or
 *   `withSqliteBindingWrite` (below, in this module), never an executor: the runner owns the
 *   transaction and its connection, and the lease exposes neither. A missing, foreign,
 *   wrong-dialect, expired or busy lease is refused before anything is read. On PostgreSQL the
 *   transaction is SERIALIZABLE, so all its statements share one snapshot: first one locking
 *   statement per relation, awaited in this order: the deployment row, the family rows, the
 *   membership rows (membership-table mode), the user rows, the binding rows. Within a relation the
 *   rows are locked (`FOR SHARE`) in ascending byte order of their key text, then by physical
 *   position, whatever the order or repetition of the requested subjects. Then the facts statement
 *   above, without locks, in the same snapshot; it also reports the isolation. A conflicting
 *   committed change raises a serialization failure (40001), which propagates: the owner retries
 *   the whole attempt. On SQLite the runner's `BEGIN IMMEDIATE` transaction holds the database
 *   write lock and the facts statement is the only one.
 *
 * Each locking statement is bounded by `LIMIT`: one more row than the most a verified outcome can
 * use (one deployment, the catalog's families, one row per distinct subject). Should more match,
 * some key has a duplicate, and the facts statement, which reads every key separately, refuses.
 * So whenever evidence is returned, every row it rests on was locked first.
 *
 * Commit and retry belong to the runner's caller. The evidence carries each generation so a later
 * step in the same owned transaction can compare it (`expectedGeneration`).
 *
 * Refusals are data, not errors: a foreign tenant in single mode (refused before any read, even
 * for an empty subject list), a non-`user` subject, or missing, ambiguous, pending, malformed or
 * mismatched facts. Database errors, encoding and isolation failures, and a malformed driver
 * answer throw.
 *
 * The trusted write owners. A binding write verification runs only inside a transaction a runner
 * of this module opened itself, on one connection it holds exclusively, and only through the lease
 * it hands to `operation`. The lease is an opaque frozen object with no properties: no query
 * method, no transaction control and no route to the connection. It is recognized by identity in a
 * module-private `WeakMap`, so a structural look-alike, an executor, a pool, a caller-managed
 * transaction or a type assertion is never a lease. A lease is valid only while its `operation`
 * runs, for one verification at a time. The code that runs statements through a lease is private
 * to this module and reachable only through `verify({ purpose: "write" })`, which runs the fixed
 * verification statements and nothing else: no export, internal or not, turns a lease into a query
 * method, a callback or a connection.
 *
 * - PostgreSQL: a trusted driver pool without pipelining (its `options.pipeline` omitted or
 *   `false`; any other pool is refused before any checkout), and one client that pool itself
 *   announced as checked out (its `acquire` event), held by no other runner and itself not
 *   pipelining. It must report the idle status (`I`) before and again after an
 *   empty synchronizing query, which waits out anything a previous borrower left running; any other
 *   status (an open or failed transaction left on a pooled client, or an unknown one), a failed or
 *   slow synchronization refuses and the client is destroyed, never committed or rolled back. Then
 *   `BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE`, owned only once the server confirmed it and
 *   the status is `T`, checked with `SHOW` (which takes no snapshot, so a later owner can still take
 *   its own locks first in the same transaction).
 * - SQLite: one connection with no transaction open. `BEGIN IMMEDIATE` takes the database write
 *   lock before anything is read. A `query_only` connection refuses; a read-only one, where
 *   `BEGIN IMMEDIATE` opens only a read transaction, fails a zero-row write probe on the verifier's
 *   own bindings ledger table, which persists nothing (see `withSqliteBindingWrite`). No header or
 *   application value is ever assigned.
 *
 * Nothing but this module issues statements in that transaction while the lease lives: no
 * savepoint exists in it, so no rollback to an earlier point can release the verifier's locks.
 * When `operation` settles, the lease is revoked first; outstanding statements are drained; then
 * the transaction commits only if `operation` returned, no verification was still running, and no
 * statement or verification failed (a failure the operation caught is still a failure: the
 * original error is thrown). Every other path rolls back, and a connection in an unknown state is
 * discarded (a PostgreSQL client destroyed; a SQLite connection closed with `close(true)` and never
 * accepted again), the original error still the one thrown. Nothing retries: a serialization failure (40001) or `SQLITE_BUSY` reaches the caller,
 * which retries the whole attempt.
 *
 * Same-transaction resource work and Sharing's barrier, commit and retry are a later increment:
 * they will run in this same owned transaction, beside the verification, never in a second one.
 */
import {
	binder,
	type Column,
	capture,
	columnName,
	createMembershipEvidenceSource,
	type Dialect,
	identifierText,
	invalid,
	type MembershipEvidenceSource,
	nameKey,
	POSTGRES_ISOLATION,
	projection,
	type Row,
	readText,
	render,
	requireSerializable,
	requireUtf8,
	statementColumns,
	wellFormed,
} from "./membership-evidence.js";
import { quote, type ResolvedBetterAuthTables } from "./tables.js";

/** The physical mapping of one resource family. */
export interface BindingFamilyOptions {
	/** The stable family key (the resource type). */
	readonly family: string;
	/** PostgreSQL only. */
	readonly schema?: string;
	readonly tablePrefix: string;
	readonly resourceTable: string;
}

export interface BindingVerifierOptions {
	/** The 1A evidence source options (`single` or `membership-table`). */
	readonly tenancy: unknown;
	/** The stable deployment identity. */
	readonly deploymentId: string;
	readonly ledger: {
		/** PostgreSQL only; defaults to the Better Auth tables' schema. */
		readonly schema?: string;
		readonly deployment: string;
		readonly families: string;
		readonly bindings: string;
	};
	/** The complete family catalog. */
	readonly families: readonly BindingFamilyOptions[];
}

export interface BindingSubject {
	readonly type: string;
	readonly id: string;
	/** When given, the binding's generation must be exactly this. */
	readonly expectedGeneration?: bigint;
}

interface BindingVerificationTarget {
	readonly tenantId: string;
	readonly subjects: readonly BindingSubject[];
}

/** A strict page read: one unlocked statement through the caller's executor. */
export interface BindingReadInput extends BindingVerificationTarget {
	readonly purpose: "read";
	readonly executor: QueryExecutor;
	readonly lease?: never;
}

/** A write: only through the lease of an owned write transaction, never an executor. */
export interface BindingWriteInput extends BindingVerificationTarget {
	readonly purpose: "write";
	readonly lease: BindingWriteLease;
	readonly executor?: never;
}

export type BindingVerificationInput = BindingReadInput | BindingWriteInput;

/** One subject's binding, as read in the verified snapshot. Never a permission. */
export interface BoundSubject {
	readonly type: "user";
	readonly id: string;
	readonly generation: bigint;
	readonly membershipIncarnation?: string;
	readonly userIncarnation?: string;
}

export interface BindingEvidence {
	readonly deploymentId: string;
	readonly mode: "single" | "membership-table";
	readonly tenantId: string;
	readonly subjects: readonly BoundSubject[];
}

export type BindingRefusal =
	| "foreign_tenant"
	| "subject_kind"
	| "deployment_missing"
	| "deployment_ambiguous"
	| "deployment_mismatch"
	| "deployment_pending"
	| "catalog_mismatch"
	| "catalog_pending"
	| "source_missing"
	| "binding_missing"
	| "binding_ambiguous"
	| "binding_malformed"
	| "binding_inactive"
	| "incarnation_mismatch"
	| "generation_mismatch";

export type BindingVerification =
	| { readonly verified: true; readonly evidence: BindingEvidence }
	| { readonly verified: false; readonly reason: BindingRefusal };

export interface MembershipBindingVerifier {
	readonly mode: "single" | "membership-table";
	verify(input: BindingVerificationInput): Promise<BindingVerification>;
}

/** The most subjects one verification reads. */
export const MAX_BINDING_SUBJECTS = 64;
/** The most families a catalog names. */
export const MAX_BINDING_FAMILIES = 64;

const MAX_GENERATION = 9_223_372_036_854_775_807n;
const GENERATION = /^[1-9][0-9]{0,18}$/;

interface Family {
	readonly family: string;
	readonly storage: string;
}

interface CapturedSubject {
	readonly type: string;
	readonly id: string;
	readonly expectedGeneration: bigint | undefined;
}

interface CapturedInput {
	readonly tenantId: string;
	readonly subjects: readonly CapturedSubject[];
	readonly access:
		| {
				readonly purpose: "read";
				readonly query: QueryExecutor["query"];
				readonly executor: QueryExecutor;
		  }
		| { readonly purpose: "write"; readonly lease: unknown };
}

/** One own data property of `value`, read once; an accessor is a `TypeError`. */
function field(value: object, key: string, where: string): unknown {
	const descriptor = Object.getOwnPropertyDescriptor(value, key);
	if (descriptor !== undefined && !("value" in descriptor))
		throw new TypeError(`${where}.${key} must be a data property`);
	return descriptor?.value;
}

/** A dense array's elements, each an own data property read once, else `undefined`. */
function elements(value: unknown, max: number): unknown[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const length = value.length;
	if (length > max) return undefined;
	const items: unknown[] = [];
	for (let index = 0; index < length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(value, index);
		if (descriptor === undefined || !("value" in descriptor)) return undefined;
		items.push(descriptor.value);
	}
	return items;
}

/** The per-call input, each field read once. Malformed input is a `TypeError`, never evidence. */
function captureInput(value: unknown, dialect: Dialect): CapturedInput {
	if (typeof value !== "object" || value === null)
		throw new TypeError("binding verification input must be an object");
	const where = "binding verification input";
	const purpose = field(value, "purpose", where);
	if (purpose !== "read" && purpose !== "write")
		throw new TypeError(`${where}.purpose must be "read" or "write"`);
	const executor = field(value, "executor", where);
	const lease = field(value, "lease", where);
	let access: CapturedInput["access"];
	if (purpose === "read") {
		if (lease !== undefined) throw new TypeError(`${where}: a read takes an executor, not a lease`);
		const query =
			typeof executor === "object" && executor !== null
				? (executor as { readonly query?: unknown }).query
				: undefined;
		if (typeof query !== "function")
			throw new TypeError("binding verification requires the caller's executor");
		access = {
			purpose,
			query: query as QueryExecutor["query"],
			executor: executor as QueryExecutor,
		};
	} else {
		// No executor, wrapper or caller-managed transaction is ever a write lease.
		if (executor !== undefined)
			throw new TypeError(`${where}: a write takes its runner's lease, never an executor`);
		requireLease(lease, dialect);
		access = { purpose, lease };
	}
	const tenantId = field(value, "tenantId", where);
	if (!wellFormed(tenantId)) throw new TypeError(`${where}.tenantId must be a non-empty string`);
	const items = elements(field(value, "subjects", where), MAX_BINDING_SUBJECTS);
	if (items === undefined)
		throw new TypeError(
			`${where}.subjects must be an array of at most ${MAX_BINDING_SUBJECTS} subjects`,
		);
	const subjects = items.map((item, index): CapturedSubject => {
		const at = `${where}.subjects[${index}]`;
		if (typeof item !== "object" || item === null) throw new TypeError(`${at} must be an object`);
		const type = field(item, "type", at);
		const id = field(item, "id", at);
		const expectedGeneration = field(item, "expectedGeneration", at);
		if (typeof type !== "string") throw new TypeError(`${at}.type must be a string`);
		if (!wellFormed(id)) throw new TypeError(`${at}.id must be a non-empty string`);
		if (
			expectedGeneration !== undefined &&
			(typeof expectedGeneration !== "bigint" ||
				expectedGeneration < 1n ||
				expectedGeneration > MAX_GENERATION)
		)
			throw new TypeError(`${at}.expectedGeneration must be a positive 64-bit bigint`);
		return { type, id, expectedGeneration };
	});
	return { tenantId, subjects, access };
}

function captureFamilies(value: unknown, dialect: Dialect): readonly Family[] {
	const items = elements(value, MAX_BINDING_FAMILIES);
	if (items === undefined || items.length === 0)
		invalid(`families must be a non-empty array of at most ${MAX_BINDING_FAMILIES} families`);
	const seen = new Set<string>();
	return Object.freeze(
		items.map((item, index) => {
			const where = `families[${index}]`;
			const entry = capture(item, where, ["family", "schema", "tablePrefix", "resourceTable"]);
			const family = identifierText(entry.family, `${where}.family`);
			if (seen.has(family)) invalid(`${where}.family "${family}" is named more than once`);
			seen.add(family);
			const schema =
				entry.schema === undefined ? null : columnName(entry.schema, `${where}.schema`);
			if (dialect === "sqlite" && schema !== null) invalid(`${where}.schema is PostgreSQL only`);
			const storage = canonicalValueJson({
				schema,
				tablePrefix: columnName(entry.tablePrefix, `${where}.tablePrefix`),
				resourceTable: columnName(entry.resourceTable, `${where}.resourceTable`),
			});
			return Object.freeze({ family, storage });
		}),
	);
}

/** A positive generation from its exact decimal text, else `undefined`. */
function generationOf(text: string | undefined): bigint | undefined {
	if (text === undefined || !GENERATION.test(text)) return undefined;
	const value = BigInt(text);
	return value <= MAX_GENERATION ? value : undefined;
}

/** The one row of a driver answer; anything else is a dependency failure, not missing data. */
function soleRow(result: { readonly rows?: unknown } | undefined): Row {
	const rows: unknown = result?.rows;
	if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0] !== "object" || rows[0] === null)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return rows[0] as Row;
}

/** The candidate rows of one relation, from the JSON text its subquery aggregated. */
function rowsOf(value: unknown): readonly Row[] {
	let parsed: unknown;
	try {
		parsed = typeof value === "string" ? JSON.parse(value) : undefined;
	} catch {
		parsed = undefined;
	}
	if (
		!Array.isArray(parsed) ||
		!parsed.every((row) => typeof row === "object" && row !== null && !Array.isArray(row))
	)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return parsed as Row[];
}

// ---------------------------------------------------------------------------------------------
// Write leases. Everything that turns a lease into statements lives below and is not exported:
// the only code that can run SQL in a runner's transaction is that runner and this module's
// write verification. No export takes a lease and returns a query method, a callback or a
// connection, so an operation holding a lease can verify with it and do nothing else.
// ---------------------------------------------------------------------------------------------

declare const leaseBrand: unique symbol;

/** An opaque write lease: no methods, no SQL. Valid only inside its runner's operation. */
export interface BindingWriteLease {
	readonly [leaseBrand]: true;
}

export type BindingWriteLeaseErrorCode = "LEASE_EXPIRED" | "LEASE_BUSY" | "LEASE_UNAWAITED";

/** A lease used after its operation ended, concurrently, or left running when the operation returned. */
export class BindingWriteLeaseError extends Error {
	constructor(readonly code: BindingWriteLeaseErrorCode) {
		super(
			code === "LEASE_EXPIRED"
				? "The binding write lease has ended"
				: code === "LEASE_BUSY"
					? "The binding write lease is already verifying"
					: "A binding write verification was still running when the operation returned",
		);
		this.name = "BindingWriteLeaseError";
	}
}

interface Answer {
	readonly rows?: unknown;
}

type RawQuery = (sql: string, values: readonly string[]) => Promise<Answer> | Answer;

interface LeaseState {
	readonly dialect: Dialect;
	raw: RawQuery | undefined;
	/**
	 * The runner's liveness check: throws the failure its connection already reported. Dropped with
	 * `raw` when the lease is revoked, so an expired lease reaches nothing of the runner's.
	 */
	health: (() => void) | undefined;
	busy: boolean;
	failure: { readonly error: unknown } | undefined;
	readonly pending: Set<Promise<unknown>>;
}

/** Module-private: the only map from a lease to its connection. */
const leases = new WeakMap<object, LeaseState>();

/** One exclusive use of a live lease by this module's write verification. Never exported. */
interface LeaseUse {
	query(sql: string, values: readonly string[]): Promise<Answer>;
	/**
	 * Throws unless the lease is still live and nothing in its transaction has failed, its runner's
	 * connection included.
	 */
	confirm(): void;
	/** Record a failure: the owner will roll back and throw it. */
	fail(error: unknown): void;
	end(): void;
}

function stateOf(value: unknown): LeaseState | undefined {
	return typeof value === "object" && value !== null ? leases.get(value) : undefined;
}

/** Whether `value` is a lease of `dialect` (live or not). A non-lease is a `TypeError`. */
function requireLease(value: unknown, dialect: Dialect): void {
	const state = stateOf(value);
	if (state === undefined)
		throw new TypeError("binding write verification requires a lease from its write runner");
	if (state.dialect !== dialect)
		throw new TypeError(`binding write lease is for ${state.dialect}, not ${dialect}`);
}

/**
 * The live lease's connection: `LEASE_EXPIRED` once revoked, else the first failure in its
 * transaction, including one the runner's connection has reported (recorded here, so the runner
 * never commits), else the query.
 */
function liveRaw(state: LeaseState): RawQuery {
	const raw = state.raw;
	if (raw === undefined) throw new BindingWriteLeaseError("LEASE_EXPIRED");
	if (state.failure === undefined)
		try {
			state.health?.();
		} catch (error) {
			state.failure = { error };
		}
	if (state.failure !== undefined) throw state.failure.error;
	return raw;
}

/** Take the lease for one verification: refused when expired, failed or already in use. */
function useLease(value: unknown, dialect: Dialect): LeaseUse {
	requireLease(value, dialect);
	const state = stateOf(value) as LeaseState;
	liveRaw(state);
	if (state.busy) {
		const error = new BindingWriteLeaseError("LEASE_BUSY");
		state.failure = { error };
		throw error;
	}
	state.busy = true;
	let ended = false;
	const live = (): RawQuery => {
		if (ended) throw new BindingWriteLeaseError("LEASE_EXPIRED");
		return liveRaw(state);
	};
	return {
		query(sql, values) {
			const run = (async () => {
				const raw = live();
				try {
					return await raw(sql, values);
				} catch (error) {
					state.failure ??= { error };
					throw error;
				}
			})();
			state.pending.add(run);
			void run.then(
				() => state.pending.delete(run),
				() => state.pending.delete(run),
			);
			return run;
		},
		confirm() {
			live();
		},
		fail(error) {
			state.failure ??= { error };
		},
		end() {
			if (ended) return;
			ended = true;
			state.busy = false;
		},
	};
}

/**
 * Run `operation` with a fresh lease over `raw`, then revoke it. Returns the operation's value only
 * when the transaction may commit; otherwise throws the operation's error, the first recorded
 * failure, or `LEASE_UNAWAITED`. `health`, when given, is checked synchronously whenever the lease
 * is taken, before each statement and when a verification confirms its result, including one that
 * ran no statement: a failure it throws is recorded as the transaction's failure.
 */
async function leased<T>(
	dialect: Dialect,
	raw: RawQuery,
	operation: (lease: BindingWriteLease) => Promise<T>,
	health?: () => void,
): Promise<T> {
	const state: LeaseState = {
		dialect,
		raw,
		health,
		busy: false,
		failure: undefined,
		pending: new Set(),
	};
	const lease = Object.freeze(Object.create(null)) as BindingWriteLease;
	leases.set(lease, state);
	let outcome: { readonly value: T } | { readonly error: unknown };
	try {
		outcome = { value: await operation(lease) };
	} catch (error) {
		outcome = { error };
	}
	const unawaited = state.busy || state.pending.size > 0;
	state.raw = undefined;
	state.health = undefined;
	// Never end the transaction under a statement still running on the connection.
	while (state.pending.size > 0) await Promise.allSettled(state.pending);
	if ("error" in outcome) throw outcome.error;
	if (unawaited) throw new BindingWriteLeaseError("LEASE_UNAWAITED");
	if (state.failure !== undefined) throw state.failure.error;
	return outcome.value;
}

/**
 * Module-private: the main-schema ledger relation each SQLite verifier owns, used by
 * `withSqliteBindingWrite` for its zero-row write probe. Recognized by verifier identity.
 */
const sqliteProbes = new WeakMap<object, string>();

/** The kind of the probe relation in `main` (SQLite 3.37+). */
const PROBE_KIND = "SELECT schema, type FROM pragma_table_list(?1) WHERE schema = 'main'";

/**
 * Build the binding verifier. `options` is captured once and validated against the resolved Better
 * Auth tables; the verifier holds no executor and reads only through the one supplied per call.
 */
export function createMembershipBindingVerifier(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipBindingVerifier {
	const root = capture(options, "binding", ["tenancy", "deploymentId", "ledger", "families"]);
	const source: MembershipEvidenceSource = createMembershipEvidenceSource(root.tenancy, context);
	const { dialect } = source;
	const deploymentId = identifierText(root.deploymentId, "binding.deploymentId");
	const ledger = capture(root.ledger, "binding.ledger", [
		"schema",
		"deployment",
		"families",
		"bindings",
	]);
	// The ledger defaults to the Better Auth schema exactly as the source captured it.
	const schema =
		ledger.schema === undefined
			? (source.configuration.user.schema ?? undefined)
			: columnName(ledger.schema, "binding.ledger.schema");
	if (dialect === "sqlite" && schema !== undefined)
		invalid("binding.ledger.schema is PostgreSQL only");
	const relation = (key: "deployment" | "families" | "bindings") => {
		const name = columnName(ledger[key], `binding.ledger.${key}`);
		// SQLite: only the durable `main` relation, never a temporary or attached one of that name.
		const sql =
			dialect === "sqlite"
				? `main.${quote(name)}`
				: schema === undefined
					? quote(name)
					: `${quote(schema)}.${quote(name)}`;
		return { name, sql };
	};
	const deployment = relation("deployment");
	const familyRelation = relation("families");
	const bindings = relation("bindings");
	const names = new Set(
		[deployment, familyRelation, bindings].map(({ name }) => nameKey(name, dialect)),
	);
	if (names.size !== 3) invalid("binding.ledger must name three distinct relations");
	const families = captureFamilies(root.families, dialect);
	const expectedSource = canonicalValueJson(source.configuration);
	const expectedCatalog = canonicalValueJson(
		Object.fromEntries(families.map(({ family, storage }) => [family, JSON.parse(storage)])),
	);
	const storageOf = new Map(families.map(({ family, storage }) => [family, storage]));

	const text = (expression: string, alias: string) =>
		projection(dialect, "text", expression, alias);
	/** The generation as exact decimal text, with its type checked in the same row. */
	const generation = (expression: string, alias: string): Column[] =>
		dialect === "sqlite"
			? [
					{
						sql: `CASE typeof(${expression}) WHEN 'integer' THEN CAST(${expression} AS TEXT) END`,
						alias,
					},
				]
			: [
					{ sql: `${expression}::pg_catalog.text`, alias },
					{
						sql: `pg_catalog.pg_typeof(${expression}) = 'pg_catalog.int8'::pg_catalog.regtype`,
						alias: `${alias}_typed`,
					},
				];
	/** Text that is present exactly when expected: its value, its type and an explicit null flag. */
	const optionalText = (expression: string, alias: string): Column[] => [
		...text(expression, alias),
		{ sql: `(${expression} IS NULL)`, alias: `${alias}_null` },
	];
	const readGeneration = (row: Row, alias: string): bigint | undefined => {
		if (dialect === "postgres" && row[`${alias}_typed`] !== true) return undefined;
		const value = row[alias];
		return generationOf(typeof value === "string" ? value : undefined);
	};
	const isNull = (row: Row, alias: string): boolean =>
		dialect === "postgres" ? row[`${alias}_null`] === true : row[`${alias}_null`] === 1;
	/** `expected` absent: SQL NULL. Present: exactly that non-empty text. */
	const optionalMatches = (row: Row, alias: string, expected: string | undefined): boolean => {
		if (dialect === "postgres" && row[`${alias}_typed`] !== true) return false;
		if (expected === undefined) return isNull(row, alias);
		return !isNull(row, alias) && readText(row, dialect, "text", alias) === expected;
	};

	const d = (column: string) => `d.${quote(column)}`;
	const f = (column: string) => `f.${quote(column)}`;
	const b = (column: string) => `b.${quote(column)}`;

	/** One relation's candidate rows as one JSON text value (`[]` when there are none). */
	const aggregate = (inner: string, columns: readonly Column[], alias: string): string => {
		if (dialect === "postgres")
			return `(SELECT COALESCE(pg_catalog.json_agg(q), '[]'::pg_catalog.json)::pg_catalog.text FROM (${inner}) AS q) AS ${alias}`;
		const pairs = columns.map((column) => `'${column.alias}', q.${column.alias}`).join(", ");
		return `(SELECT json_group_array(json_object(${pairs})) FROM (${inner}) AS q) AS ${alias}`;
	};

	/**
	 * The facts statement. Never locks. Each aggregated row carries the encodings it is read under;
	 * the header row repeats them and, for a PostgreSQL write, reports the isolation.
	 */
	const statement = (input: CapturedInput, serializable: boolean) => {
		const { param, values } = binder(dialect);
		const meta = statementColumns(dialect, false);
		const branches: string[] = [];
		{
			const columns = [
				...text(d("deployment_id"), "d_id"),
				...text(d("status"), "d_status"),
				...text(d("source"), "d_source"),
				...text(d("catalog"), "d_catalog"),
				...meta,
			];
			branches.push(
				aggregate(
					`SELECT ${render(columns)}
FROM ${deployment.sql} AS d
WHERE ${d("deployment_id")} = ${param(deploymentId)}
LIMIT 2`,
					columns,
					"rb_deployment",
				),
			);
		}
		{
			const columns = [
				...text(f("deployment_id"), "f_deployment"),
				...text(f("family"), "f_family"),
				...text(f("storage"), "f_storage"),
				...text(f("status"), "f_status"),
				...meta,
			];
			branches.push(
				aggregate(
					`SELECT ${render(columns)}
FROM ${familyRelation.sql} AS f
WHERE ${f("deployment_id")} = ${param(deploymentId)}
LIMIT ${families.length + 1}`,
					columns,
					"rb_families",
				),
			);
		}
		input.subjects.forEach((subject, index) => {
			const candidates = source.candidates(input.tenantId, subject.id, param, false);
			branches.push(aggregate(candidates.sql, candidates.columns, `rb_source_${index}`));
			const columns = [
				...text(b("deployment_id"), "b_deployment"),
				...text(b("tenant_id"), "b_tenant"),
				...text(b("subject_type"), "b_type"),
				...text(b("subject_id"), "b_subject"),
				...text(b("mode"), "b_mode"),
				...generation(b("generation"), "b_generation"),
				...text(b("state"), "b_state"),
				...optionalText(b("membership_incarnation"), "b_membership"),
				...optionalText(b("user_incarnation"), "b_user"),
				...meta,
			];
			branches.push(
				aggregate(
					`SELECT ${render(columns)}
FROM ${bindings.sql} AS b
WHERE ${b("deployment_id")} = ${param(deploymentId)} AND ${b("tenant_id")} = ${param(input.tenantId)} AND ${b("subject_type")} = ${param(subject.type)} AND ${b("subject_id")} = ${param(subject.id)}
LIMIT 2`,
					columns,
					`rb_binding_${index}`,
				),
			);
		});
		const header = statementColumns(dialect, serializable);
		return { sql: `SELECT ${render(header)}, ${branches.join(",\n")}`, values };
	};

	/**
	 * PostgreSQL writes: one `FOR SHARE` statement per relation, in the documented order, each
	 * awaited before the next, rows in ascending byte order of their key text, then physical
	 * position. Nothing is filtered by status: every candidate row is locked.
	 */
	const lockStatements = (input: CapturedInput): { sql: string; values: readonly string[] }[] => {
		const ids = [...new Set(input.subjects.map((subject) => subject.id))];
		const byKey = (alias: string, column: string | undefined) =>
			`${column === undefined ? "" : `(${alias}.${quote(column)})::pg_catalog.text COLLATE pg_catalog."C", `}${alias}.ctid`;
		const lock = (
			from: string,
			alias: string,
			where: (param: (value: string) => string) => string,
			key: string | undefined,
			limit: number,
		) => {
			const { param, values } = binder(dialect);
			return {
				sql: `SELECT 1 AS rb_locked FROM ${from} AS ${alias}
WHERE ${where(param)}
ORDER BY ${byKey(alias, key)}
LIMIT ${limit} FOR SHARE OF ${alias}`,
				values,
			};
		};
		const among = (param: (value: string) => string) => ids.map(param).join(", ");
		const statements = [
			lock(
				deployment.sql,
				"d",
				(param) => `${d("deployment_id")} = ${param(deploymentId)}`,
				undefined,
				2,
			),
			lock(
				familyRelation.sql,
				"f",
				(param) => `${f("deployment_id")} = ${param(deploymentId)}`,
				"family",
				families.length + 1,
			),
		];
		if (ids.length === 0) return statements;
		const { membership, user } = source.relations;
		if (membership !== undefined)
			statements.push(
				lock(
					membership.table,
					"m",
					(param) =>
						`m.${quote(membership.tenant)} = ${param(input.tenantId)} AND m.${quote(membership.subject)} IN (${among(param)})`,
					membership.subject,
					ids.length + 1,
				),
			);
		statements.push(
			lock(
				user.table,
				"u",
				(param) => `u.${quote(user.id)} IN (${among(param)})`,
				user.id,
				ids.length + 1,
			),
			lock(
				bindings.sql,
				"b",
				(param) =>
					`${b("deployment_id")} = ${param(deploymentId)} AND ${b("tenant_id")} = ${param(input.tenantId)} AND ${b("subject_type")} = ${param("user")} AND ${b("subject_id")} IN (${among(param)})`,
				"subject_id",
				ids.length + 1,
			),
		);
		return statements;
	};

	const refuse = (reason: BindingRefusal): BindingVerification =>
		Object.freeze({ verified: false, reason });

	const checkDeployment = (rows: readonly Row[]): BindingRefusal | undefined => {
		if (rows.length === 0) return "deployment_missing";
		if (rows.length > 1) return "deployment_ambiguous";
		const [row] = rows as [Row];
		if (readText(row, dialect, "text", "d_id") !== deploymentId) return "deployment_mismatch";
		if (readText(row, dialect, "text", "d_status") !== "enrolled") return "deployment_pending";
		if (
			readText(row, dialect, "text", "d_source") !== expectedSource ||
			readText(row, dialect, "text", "d_catalog") !== expectedCatalog
		)
			return "deployment_mismatch";
		return undefined;
	};

	const checkFamilies = (rows: readonly Row[]): BindingRefusal | undefined => {
		if (rows.length !== families.length) return "catalog_mismatch";
		const seen = new Set<string>();
		let pending = false;
		for (const row of rows) {
			if (readText(row, dialect, "text", "f_deployment") !== deploymentId)
				return "catalog_mismatch";
			const family = readText(row, dialect, "text", "f_family");
			if (family === undefined || seen.has(family)) return "catalog_mismatch";
			seen.add(family);
			const storage = storageOf.get(family);
			if (storage === undefined || readText(row, dialect, "text", "f_storage") !== storage)
				return "catalog_mismatch";
			if (readText(row, dialect, "text", "f_status") !== "enrolled") pending = true;
		}
		return pending ? "catalog_pending" : undefined;
	};

	const checkSubject = (
		input: CapturedInput,
		subject: CapturedSubject,
		sourceRows: readonly Row[],
		bindingRows: readonly Row[],
	): BindingRefusal | BoundSubject => {
		const evidence =
			sourceRows.length === 1
				? source.interpret(sourceRows[0] as Row, input.tenantId, subject.id)
				: undefined;
		if (evidence === undefined) return "source_missing";
		if (bindingRows.length === 0) return "binding_missing";
		if (bindingRows.length > 1) return "binding_ambiguous";
		const row = bindingRows[0] as Row;
		if (
			readText(row, dialect, "text", "b_deployment") !== deploymentId ||
			readText(row, dialect, "text", "b_tenant") !== input.tenantId ||
			readText(row, dialect, "text", "b_type") !== "user" ||
			readText(row, dialect, "text", "b_subject") !== subject.id ||
			readText(row, dialect, "text", "b_mode") !== source.mode
		)
			return "binding_malformed";
		const bound = readGeneration(row, "b_generation");
		if (bound === undefined) return "binding_malformed";
		const state = readText(row, dialect, "text", "b_state");
		if (state === undefined) return "binding_malformed";
		if (state !== "active") return "binding_inactive";
		const membershipIncarnation =
			evidence.mode === "membership-table" ? evidence.membershipIncarnation : undefined;
		const { userIncarnation } = evidence;
		if (
			!optionalMatches(row, "b_membership", membershipIncarnation) ||
			!optionalMatches(row, "b_user", userIncarnation)
		)
			return "incarnation_mismatch";
		if (subject.expectedGeneration !== undefined && subject.expectedGeneration !== bound)
			return "generation_mismatch";
		return Object.freeze({
			type: "user" as const,
			id: subject.id,
			generation: bound,
			...(membershipIncarnation === undefined ? {} : { membershipIncarnation }),
			...(userIncarnation === undefined ? {} : { userIncarnation }),
		});
	};

	type Run = (sql: string, values: readonly string[]) => Promise<{ readonly rows?: unknown }>;

	const evaluate = async (
		input: CapturedInput,
		run: Run,
		write: boolean,
	): Promise<BindingVerification> => {
		// The pinned tenant is checked before any read, whatever the subjects.
		if (source.mode === "single" && input.tenantId !== source.pinnedTenantId)
			return refuse("foreign_tenant");
		if (input.subjects.some((subject) => subject.type !== "user")) return refuse("subject_kind");
		const serializable = write && dialect === "postgres";
		if (serializable) for (const { sql, values } of lockStatements(input)) await run(sql, values);
		const { sql, values } = statement(input, serializable);
		const header = soleRow(await run(sql, values));
		if (dialect === "postgres") requireUtf8(header);
		if (serializable) requireSerializable(header[POSTGRES_ISOLATION]);
		const read = (alias: string) => {
			const candidates = rowsOf(header[alias]);
			if (dialect === "postgres") for (const row of candidates) requireUtf8(row);
			return candidates;
		};
		const deploymentRows = read("rb_deployment");
		const familyRows = read("rb_families");
		const subjectRows = input.subjects.map((_, index) => ({
			source: read(`rb_source_${index}`),
			binding: read(`rb_binding_${index}`),
		}));
		const refusal = checkDeployment(deploymentRows) ?? checkFamilies(familyRows);
		if (refusal !== undefined) return refuse(refusal);
		const bound: BoundSubject[] = [];
		for (const [index, subject] of input.subjects.entries()) {
			const { source: sourceRows, binding } = subjectRows[index] as (typeof subjectRows)[number];
			const checked = checkSubject(input, subject, sourceRows, binding);
			if (typeof checked === "string") return refuse(checked);
			bound.push(checked);
		}
		return Object.freeze({
			verified: true,
			evidence: Object.freeze({
				deploymentId,
				mode: source.mode,
				tenantId: input.tenantId,
				subjects: Object.freeze(bound),
			}),
		});
	};

	const verifier: MembershipBindingVerifier = Object.freeze({
		mode: source.mode,
		async verify(value: BindingVerificationInput): Promise<BindingVerification> {
			const input = captureInput(value, dialect);
			const { access } = input;
			if (access.purpose === "read")
				return evaluate(
					input,
					(sql, values) => access.query.call(access.executor, sql, values),
					false,
				);
			const use = useLease(access.lease, dialect);
			try {
				const result = await evaluate(input, (sql, values) => use.query(sql, values), true);
				// Nothing is returned, not even a refusal that read nothing, from a lease that ended or
				// failed meanwhile, or whose connection has reported a failure.
				use.confirm();
				return result;
			} catch (error) {
				use.fail(error);
				throw error;
			} finally {
				use.end();
			}
		},
	});
	if (dialect === "sqlite") sqliteProbes.set(verifier, bindings.name);
	return verifier;
}

function requireOperation(operation: unknown): void {
	if (typeof operation !== "function")
		throw new TypeError("a binding write runner requires an operation");
}

/** A client of the trusted driver pool (pg 8), as its pool hands it out. */
export interface BindingPgClient {
	/** pg `Client.pipeline`: must be exactly `false`. */
	readonly pipeline?: boolean;
	query(
		sql: string,
		values?: unknown[],
	): Promise<{ readonly rows: readonly unknown[]; readonly command?: string | null }>;
	release(destroy?: boolean): void;
	getTransactionStatus(): string | null;
	on(event: "error", listener: (error: Error) => void): unknown;
	removeListener(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * The trusted driver pool (pg 8 `Pool`): an event emitter that announces each checkout (`acquire`)
 * and each return (`release`) with the client itself. Only a pool without pipelining is supported.
 */
export interface BindingPgPool {
	/** pg `Pool.options`: `pipeline` must be omitted or `false`. */
	readonly options: { readonly pipeline?: boolean | undefined };
	connect(): Promise<BindingPgClient>;
	on(event: "acquire", listener: (client: BindingPgClient) => void): unknown;
	on(event: "release", listener: (error: unknown, client: BindingPgClient) => void): unknown;
}

/** How long a checkout may take to answer the empty synchronizing query before it is discarded. */
const PG_SYNC_TIMEOUT_MS = 2_000;

/**
 * Module-private, one entry per trusted pool: the clients that pool has announced as checked out
 * and not yet returned. Two listeners per pool, installed once, whatever the concurrency.
 */
const pgCheckouts = new WeakMap<object, WeakSet<object>>();
/** Clients a runner of this module holds now: never handed to a second runner. */
const pgClaimed = new WeakSet<object>();

function checkoutsOf(pool: BindingPgPool): WeakSet<object> {
	const known = pgCheckouts.get(pool);
	if (known !== undefined) return known;
	const out = new WeakSet<object>();
	pool.on("acquire", (client) => {
		if (typeof client === "object" && client !== null) out.add(client);
	});
	pool.on("release", (_error, client) => {
		if (typeof client === "object" && client !== null) out.delete(client);
	});
	pgCheckouts.set(pool, out);
	return out;
}

/**
 * Only a pool without pipelining: its options readable and `pipeline` omitted or `false`. A pool
 * that pipelines may end a returned connection only after its queued statements drain, so its
 * clients are never this runner's. Checked before any listener or checkout; a refused pool stays
 * entirely its owner's.
 */
function requireUnpipelined(pool: BindingPgPool): void {
	let pipeline: unknown;
	try {
		const options: unknown = pool.options;
		pipeline =
			typeof options === "object" && options !== null
				? (options as { readonly pipeline?: unknown }).pipeline
				: null;
	} catch {
		pipeline = null;
	}
	if (pipeline !== undefined && pipeline !== false)
		throw new TypeError("a PostgreSQL binding write requires a pool without pipelining");
}

function settingOf(answer: { readonly rows: readonly unknown[] }, name: string): unknown {
	const row = answer.rows.length === 1 ? answer.rows[0] : undefined;
	return typeof row === "object" && row !== null
		? (row as Record<string, unknown>)[name]
		: undefined;
}

/**
 * Run `operation` in a SERIALIZABLE READ WRITE transaction this runner owns on one client of the
 * trusted pool, and commit it only when everything succeeded.
 *
 * The pool must not pipeline (`options.pipeline` omitted or `false`): any other pool, or one whose
 * options cannot be read, is refused before any listener is added or any client checked out, and
 * stays entirely its owner's. The client must be one the pool itself announced as checked out (its
 * `acquire` event), not held by another runner: a wrapper that answers `connect` with its own object
 * (say, one that forwards each statement to `pool.query` and invents a transaction status) is
 * refused before any statement. That checkout must itself not pipeline (`pipeline` exactly
 * `false`); one that disagrees with its pool is destroyed before any statement, never reused.
 * The pool's status report is then trusted only after the connection has answered: an idle status
 * (`I`) at checkout, then an empty simple query, which waits for anything a previous borrower left
 * running (a statement its client-side timeout gave up on), then a fresh `I`. Only a `BEGIN` the
 * server confirmed, with the status now `T`, makes the transaction this runner's; nothing before
 * that is ever rolled back. Every later statement must leave the status `T`; `COMMIT` and
 * `ROLLBACK` must answer as themselves and leave `I`. Any doubt (a status other than expected, a
 * synchronizing query that fails or takes longer than `PG_SYNC_TIMEOUT_MS`, a lost connection, an
 * unexpected completion) destroys the client instead of returning it to the pool.
 */
export async function withPostgresBindingWrite<T>(
	pool: BindingPgPool,
	operation: (lease: BindingWriteLease) => Promise<T>,
): Promise<T> {
	if (
		typeof pool !== "object" ||
		pool === null ||
		types.isProxy(pool) ||
		typeof pool.connect !== "function" ||
		typeof pool.on !== "function"
	)
		throw new TypeError("a PostgreSQL binding write requires the trusted driver pool");
	requireOperation(operation);
	// Before any listener or checkout: a pipelining pool is never touched.
	requireUnpipelined(pool);
	const checkedOut = checkoutsOf(pool);
	const client = await pool.connect();
	// Not the pool's own checkout, or one another runner holds: not ours to use, release or destroy.
	if (
		typeof client !== "object" ||
		client === null ||
		!checkedOut.has(client) ||
		pgClaimed.has(client) ||
		typeof client.query !== "function" ||
		typeof client.release !== "function" ||
		typeof client.getTransactionStatus !== "function" ||
		typeof client.on !== "function" ||
		typeof client.removeListener !== "function"
	)
		throw new TypeError(
			"a PostgreSQL binding write requires a client checked out of the trusted pool",
		);
	pgClaimed.add(client);
	let discard = false;
	let lost: { readonly error: unknown } | undefined;
	const onError = (error: Error) => {
		lost ??= { error };
		discard = true;
	};
	client.on("error", onError);
	const status = () => client.getTransactionStatus();
	/** A connection error reported by the driver outside any statement ends the attempt. */
	const healthy = () => {
		const failure = lost as { readonly error: unknown } | undefined;
		if (failure !== undefined) throw failure.error;
	};
	const uncertain = (): never => {
		discard = true;
		throw new ConsistencyUnavailableError("dependency_unavailable");
	};
	let owned = false;
	let committing = false;
	try {
		// The checkout's own configuration must agree with its pool's: a pipelining client is
		// destroyed before any statement.
		if (client.pipeline !== false) {
			discard = true;
			throw new TypeError("a PostgreSQL binding write requires a client without pipelining");
		}
		// Only a clean checkout: an open or failed transaction left on a pooled client is refused
		// and that client destroyed.
		if (status() !== "I") uncertain();
		await synchronize(client, uncertain);
		healthy();
		if (status() !== "I") uncertain();
		const begun = await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE");
		healthy();
		if (begun.command !== "BEGIN" || status() !== "T") uncertain();
		owned = true;
		const isolation = await client.query("SHOW transaction_isolation");
		const readOnly = await client.query("SHOW transaction_read_only");
		healthy();
		if (status() !== "T") uncertain();
		if (
			settingOf(isolation, "transaction_isolation") !== "serializable" ||
			settingOf(readOnly, "transaction_read_only") !== "off"
		)
			throw new ConsistencyUnavailableError("unsupported_isolation");
		const value = await leased(
			"postgres",
			async (sql, values) => {
				healthy();
				if (status() !== "T") uncertain();
				const answer = await client.query(sql, [...values]);
				healthy();
				if (status() !== "T") uncertain();
				return answer;
			},
			operation,
			// A connection failure the driver already reported refuses every use of the lease,
			// including a verification that runs no statement.
			healthy,
		);
		healthy();
		if (status() !== "T") uncertain();
		committing = true;
		const completion = await client.query("COMMIT");
		healthy();
		if (completion.command !== "COMMIT" || status() !== "I") uncertain();
		return value;
	} catch (error) {
		if (committing || !owned) discard = true;
		else if (!discard) discard = !(await rolledBack(client));
		throw error;
	} finally {
		client.removeListener("error", onError);
		pgClaimed.delete(client);
		// Returned to the pool only when known idle; a release error never masks the outcome.
		try {
			client.release(discard || lost !== undefined || status() !== "I");
		} catch {
			// The pool's own accounting failed; nothing more this runner can do.
		}
	}
}

/**
 * Await an empty simple query: the driver sends it only after every statement already sent on the
 * connection has finished, so the status it leaves is current. A failure is thrown as it is; no
 * answer within `PG_SYNC_TIMEOUT_MS` is uncertainty.
 */
async function synchronize(client: BindingPgClient, uncertain: () => never): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([
		client.query("").then(
			(answer) => ({ answer }),
			(error: unknown) => ({ error }),
		),
		new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), PG_SYNC_TIMEOUT_MS);
		}),
	]);
	clearTimeout(timer);
	if (settled === undefined) uncertain();
	if ("error" in settled) throw settled.error;
	if (!Array.isArray(settled.answer?.rows) || settled.answer.rows.length !== 0) uncertain();
}

/** Roll back this runner's own transaction; `false` unless the server confirmed it and left `I`. */
async function rolledBack(client: BindingPgClient): Promise<boolean> {
	const before = client.getTransactionStatus();
	if (before !== "T" && before !== "E") return false;
	try {
		const answer = await client.query("ROLLBACK");
		return answer.command === "ROLLBACK" && client.getTransactionStatus() === "I";
	} catch {
		return false;
	}
}

/** The trusted SQLite connection (bun:sqlite `Database`). */
export interface BindingSqliteDatabase {
	query(sql: string): { all(...parameters: never[]): unknown[] };
	readonly inTransaction: boolean;
	/** bun:sqlite: `close(true)` finalizes every outstanding statement and closes at once. */
	close(throwOnError?: boolean): void;
}

/**
 * Module-private: connections a runner discarded because their transaction state became uncertain
 * (a failed rollback, a transaction ended or left open behind the runner). Never used again.
 */
const discardedSqlite = new WeakSet<object>();

/**
 * Discard `database` for good: remember it, then `close(true)`, which finalizes even statements
 * still stepping (prepared ones included) and closes the connection now, so SQLite rolls back its
 * open transaction and releases the write lock. A close that fails is ignored: the caller gets the
 * original error, never the cleanup's.
 */
function discardSqlite(database: BindingSqliteDatabase): void {
	discardedSqlite.add(database);
	try {
		database.close(true);
	} catch {
		// The original failure is the one reported.
	}
}

/**
 * Run `operation` in a `BEGIN IMMEDIATE` transaction this runner opens on a connection with no
 * transaction, and commit it only when everything succeeded. `verifier` is a SQLite binding
 * verifier from `createMembershipBindingVerifier`: its bindings ledger relation is the trusted
 * table of the write probe.
 *
 * Proof of a writable connection, before `operation` runs and without persisting anything: on a
 * read-only connection (opened so, or silently reopened so because the file is write-protected)
 * `BEGIN IMMEDIATE` succeeds but opens only a read transaction, and bun:sqlite exposes neither the
 * open flags nor `sqlite3_db_readonly`. So the runner checks `query_only` (`0`, or `0n` on a
 * `safeIntegers` connection), then that the bindings ledger is an ordinary table of `main` (no
 * view, virtual or shadow table), then runs `DELETE FROM main.<bindings> WHERE 0`. A write
 * statement needs the write transaction on `main` and fails with `SQLITE_READONLY` there; when it
 * succeeds it touches no row, fires no trigger (SQLite triggers are per row) and dirties no page,
 * so a commit writes nothing: no header change, no `data_version` change seen by other
 * connections, no WAL frame. The probe runs in the one immediate transaction, which is never ended
 * and restarted, so the write lock taken by `BEGIN IMMEDIATE` is held from before the first read
 * until the commit or rollback.
 *
 * A failure rolls back. When the rollback itself fails, or the transaction was ended or left open
 * behind the runner, the state is uncertain: the connection is discarded for good (`close(true)`,
 * which releases the write lock even with statements still active) and the original error is
 * thrown. A discarded connection is refused from then on.
 */
export async function withSqliteBindingWrite<T>(
	database: BindingSqliteDatabase,
	verifier: MembershipBindingVerifier,
	operation: (lease: BindingWriteLease) => Promise<T>,
): Promise<T> {
	if (
		typeof database !== "object" ||
		database === null ||
		types.isProxy(database) ||
		typeof database.query !== "function" ||
		typeof database.close !== "function"
	)
		throw new TypeError("a SQLite binding write requires the trusted database connection");
	const probe =
		typeof verifier === "object" && verifier !== null ? sqliteProbes.get(verifier) : undefined;
	if (probe === undefined)
		throw new TypeError("a SQLite binding write requires a SQLite binding verifier");
	requireOperation(operation);
	if (discardedSqlite.has(database))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	if (database.inTransaction !== false)
		throw new ConsistencyUnavailableError("unsupported_isolation");
	const run = (sql: string, values: readonly string[] = []) =>
		database.query(sql).all(...(values as never[]));
	try {
		run("BEGIN IMMEDIATE");
	} catch (error) {
		// Refused (busy, read-only): no transaction was opened. Anything else is not certain.
		if (database.inTransaction !== false) discardSqlite(database);
		throw error;
	}
	/** Set when the transaction this runner opened is no longer known to be its own and open. */
	let uncertain = false;
	const ours = () => {
		if (database.inTransaction !== true) {
			uncertain = true;
			return false;
		}
		return true;
	};
	try {
		const [setting] = run("PRAGMA query_only") as { query_only?: unknown }[];
		if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
		if (setting?.query_only !== 0 && setting?.query_only !== 0n)
			throw new ConsistencyUnavailableError("unsupported_isolation");
		const kinds = run(PROBE_KIND, [probe]) as { schema?: unknown; type?: unknown }[];
		const kind = kinds.length === 1 ? kinds[0] : undefined;
		if (kind?.schema !== "main" || kind.type !== "table")
			throw new ConsistencyUnavailableError("dependency_unavailable");
		// Fails with SQLITE_READONLY unless this transaction can write `main`; writes nothing.
		run(`DELETE FROM main.${quote(probe)} WHERE 0`);
		const value = await leased(
			"sqlite",
			async (sql, values) => {
				// The connection's owner never ends this transaction from outside: if it did, nothing
				// read here could be relied on.
				if (!ours()) throw new BindingWriteLeaseError("LEASE_EXPIRED");
				const rows = run(sql, values);
				if (!ours()) throw new BindingWriteLeaseError("LEASE_EXPIRED");
				return { rows };
			},
			operation,
		);
		if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
		run("COMMIT");
		if (database.inTransaction !== false) {
			uncertain = true;
			throw new ConsistencyUnavailableError("dependency_unavailable");
		}
		return value;
	} catch (error) {
		if (uncertain || !rolledBackSqlite(database, run)) discardSqlite(database);
		throw error;
	}
}

/** Roll back this runner's open transaction; `false` unless no transaction is left open. */
function rolledBackSqlite(database: BindingSqliteDatabase, run: (sql: string) => unknown): boolean {
	try {
		if (database.inTransaction) run("ROLLBACK");
		return database.inTransaction === false;
	} catch {
		return false;
	}
}
