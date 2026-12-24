import { AsyncLocalStorage } from "node:async_hooks";
import { types } from "node:util";
import { ConsistencyUnavailableError } from "@rolebook/sharing";
import { contended } from "./contention.js";
import type { QueryExecutor } from "./directory.js";
import { activateEnrollment, type ActivationResult } from "./membership-activation-plan.js";
import { type CapturedBinding, captureBinding, elements } from "./membership-binding-config.js";
import { planDeploymentAnchor } from "./membership-deployment-anchor-plan.js";
import type {
	AnchorInspection,
	MembershipDeploymentAnchorInspector,
} from "./membership-deployment-anchor.js";
import { planEnrollment } from "./membership-enrollment-plan.js";
import { postgresEnrollment } from "./membership-enrollment-postgres.js";
import { sqliteEnrollment } from "./membership-enrollment-sqlite.js";
/**
 * Internal (no package export): the one runtime behind `membership-binding.ts` (the 1B.1 binding
 * verifier and its write runners), `membership-inspection.ts` (the 1B.2a schema inspector),
 * `membership-ledger-migration.ts` (the 1B.2b ledger migrator),
 * `membership-registration-inspection.ts` (the 1B.2d.1 registration inspector),
 * `membership-structure-inspection.ts` (the 1B.2d.2 structure inspector) and
 * `membership-catalog-inspection.ts` (the 1B.2d.3 combined catalog inspector). Those modules
 * re-export its fixed entry points and nothing else; their contracts are documented there.
 *
 * Everything that can run a statement in an owned transaction is module-private: the two generic
 * transaction owners (`ownedPostgres`, `ownedSqlite`), their isolation and finish selection, the
 * pools' announced checkouts, the claimed clients and the discarded SQLite connections, the write
 * leases and the code that runs statements through one. The only callers of the owners are the
 * fixed operations below: the two write runners, which commit only when their operation
 * succeeded, the schema, registration, structure and catalog inspectors, whose transactions are always
 * rolled back, the ledger migrator and enroller, which commit only creation, and the membership
 * reconciliation owner, whose planning phases and first admissions run SERIALIZABLE (PostgreSQL) or
 * under `BEGIN IMMEDIATE` (SQLite) and commit whenever their fixed body returns. Each owner
 * hands its statement function to that fixed operation alone and revokes it when the operation
 * settles, so a reference kept past it reaches nothing. No export takes or returns a statement
 * function, a callback over one or a transaction control: the reconciliation owner takes a
 * trusted connection at construction, then only tickets and requests.
 */
import type { MembershipEnroller, MembershipEnrollment } from "./membership-enrollment.js";
import type { ReconciliationSeal } from "./tenancy-contract.js";

import type {
	BindingPgClient,
	BindingPgPool,
	BindingSqliteDatabase,
	BindingVerification,
	BindingVerificationInput,
	BindingVerifierOptions,
	BindingRefusal,
	BindingWriteLease,
	BindingWriteLeaseErrorCode,
	BoundSubject,
	MembershipBindingVerifier,
} from "./membership-binding.js";
import {
	binder,
	invalid,
	type Column,
	type Dialect,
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
import { planSchemaInspection } from "./membership-inspection-checks.js";
import type { InspectionQuery } from "./membership-inspection-sqlite-metadata.js";
import type {
	InspectionSqliteDatabase,
	MembershipSchemaInspector,
	SchemaInspection,
} from "./membership-inspection.js";
import {
	type LedgerMigrationResult,
	type LedgerMigrationValidation,
	planLedgerMigration,
} from "./membership-ledger-migration-plan.js";
import type { MembershipLedgerMigrator } from "./membership-ledger-migration.js";
import {
	planRegistrationInspection,
	type RegistrationInspection,
} from "./membership-registration-inspection-checks.js";
import type { MembershipRegistrationInspector } from "./membership-registration-inspection.js";
import {
	planStructureInspection,
	type StructureInspection,
} from "./membership-structure-inspection-checks.js";
import type { MembershipStructureInspector } from "./membership-structure-inspection.js";

import {
	type CatalogInspection,
	planCatalogInspection,
} from "./membership-catalog-inspection-checks.js";
import type { MembershipCatalogInspector } from "./membership-catalog-inspection.js";
import { admitFirst } from "./membership-reconciliation-admission.js";
import type { Work } from "./membership-reconciliation-inventory.js";
import { Refusal, requireFact, type Seal, table } from "./membership-reconciliation-layout.js";
import { checked, planPhase, type PhaseTicket } from "./membership-reconciliation-phase.js";
import { withPinnedSearchPath } from "./membership-reconciliation-postgres.js";
import type {
	AdmissionRequest,
	AdmissionResult,
	ReconcileResult,
} from "./membership-reconciliation.js";
import { quote, type ResolvedBetterAuthTables } from "./tables.js";

/** The most subjects one verification reads. */
export const MAX_BINDING_SUBJECTS = 64;

const MAX_GENERATION = 9_223_372_036_854_775_807n;
const GENERATION = /^[1-9][0-9]{0,18}$/;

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

/**
 * The kind of the probe relation in `main` (SQLite 3.37+): the native main-qualified PRAGMA, which
 * no table can shadow (the `pragma_table_list` table-valued function is shadowed by an ordinary
 * table of that name in any schema). Native PRAGMAs take no bound parameter: the configured name
 * (already a validated SQL name) is passed as a single-quoted literal.
 */
const probeKind = (probe: string) => `PRAGMA main.table_list('${probe.replaceAll("'", "''")}')`;

/**
 * Build the binding verifier. `options` is captured once and validated against the resolved Better
 * Auth tables; the verifier holds no executor and reads only through the one supplied per call.
 */
export function createMembershipBindingVerifier(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipBindingVerifier {
	return verifierFor(captureBinding(options, context));
}

function verifierFor(
	captured: CapturedBinding,
	pins?: ReadonlyMap<string, string>,
	activated = false,
): MembershipBindingVerifier {
	const { source, dialect, deploymentId, expectedSource, expectedCatalog } = captured;
	const { deployment, families: familyRelation, bindings } = captured.ledger;
	const families = captured.catalog.families;
	const head =
		dialect === "postgres"
			? 'ONLY "rolebook_reconciliation"."rblm_rec_account_head"'
			: 'main."rblm_rec_account_head"';
	const storageOf = new Map(
		families.map(({ family, expectedStorage }) => [family, expectedStorage]),
	);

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
		const only = pins ? "ONLY " : "";
		const identity = (alias: string): Column[] =>
			pins ? [{ sql: `${alias}.tableoid::pg_catalog.text`, alias: `rb_${alias}_oid` }] : [];
		{
			const columns = [
				...text(d("deployment_id"), "d_id"),
				...text(d("status"), "d_status"),
				...text(d("source"), "d_source"),
				...text(d("catalog"), "d_catalog"),
				...identity("d"),
				...meta,
			];
			branches.push(
				aggregate(
					`SELECT ${render(columns)}
FROM ${only}${deployment.sql} AS d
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
				...identity("f"),
				...meta,
			];
			branches.push(
				aggregate(
					`SELECT ${render(columns)}
FROM ${only}${familyRelation.sql} AS f
WHERE ${f("deployment_id")} = ${param(deploymentId)}
LIMIT ${families.length + 1}`,
					columns,
					"rb_families",
				),
			);
		}
		input.subjects.forEach((subject, index) => {
			if (pins) {
				// Reuse the evidence projection, but read only the fenced base relations.
				const { user, membership } = source.relations;
				const candidate = source.candidates(input.tenantId, subject.id, () => "NULL", false);
				const projected = [...candidate.columns, ...identity("u")];
				const id = `u.${quote(user.id)}`;
				let from = `ONLY ${user.table} AS u`;
				let where: string;
				if (membership) {
					projected.push(...identity("m"));
					const key = `m.${quote(membership.subject)}`;
					from = `ONLY ${membership.table} AS m LEFT JOIN ${from} ON ${key} = ${id}`;
					where = `m.${quote(membership.tenant)} = ${param(input.tenantId)} AND ${key} = ${param(subject.id)}`;
				} else where = `${id} = ${param(subject.id)}`;
				branches.push(
					aggregate(
						`SELECT ${render(projected)} FROM ${from} WHERE ${where} LIMIT 2`,
						projected,
						`rb_source_${index}`,
					),
				);
			} else {
				const candidates = source.candidates(input.tenantId, subject.id, param, false);
				branches.push(aggregate(candidates.sql, candidates.columns, `rb_source_${index}`));
			}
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
				...(activated
					? [
							...text("a.subject_id", "a_subject"),
							...text("a.state", "a_state"),
							...optionalText("a.current_u", "a_user"),
							...optionalText("a.proposed_u", "a_proposed"),
						]
					: []),
				...identity("b"),
				...meta,
			];
			branches.push(
				aggregate(
					`SELECT ${render(columns)}
FROM ${only}${bindings.sql} AS b${activated ? ` LEFT JOIN ${head} AS a ON a.subject_id=b.subject_id` : ""}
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
		if (activated)
			statements.push(
				lock(
					head,
					"a",
					(param) => `a.subject_id IN (${among(param)})`,
					"subject_id",
					ids.length + 1,
				),
			);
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
		// A successor tenant binding may already be active while publication across tenants is pending.
		if (
			activated &&
			(readText(row, dialect, "text", "a_subject") !== subject.id ||
				readText(row, dialect, "text", "a_state") !== "active" ||
				!optionalMatches(row, "a_user", userIncarnation) ||
				!optionalMatches(row, "a_proposed", undefined))
		)
			return "binding_inactive";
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
		const read = (alias: string, relation: string, prefix: string) => {
			const candidates = rowsOf(header[alias]);
			if (dialect === "postgres")
				for (const row of candidates) {
					requireUtf8(row);
					if (!pins) continue;
					const joined = prefix === "u" && source.mode === "membership-table";
					const absent = joined && row.rb_u_oid === null && row.u_id === null;
					if (
						(!absent && row[`rb_${prefix}_oid`] !== pins.get(relation)) ||
						(joined && row.rb_m_oid !== pins.get("source_membership"))
					)
						throw new ConsistencyUnavailableError("dependency_unavailable");
				}
			return candidates;
		};
		const deploymentRows = read("rb_deployment", "ledger_deployment", "d");
		const familyRows = read("rb_families", "ledger_families", "f");
		const subjectRows = input.subjects.map((_, index) => ({
			source: read(`rb_source_${index}`, "source_user", "u"),
			binding: read(`rb_binding_${index}`, "ledger_bindings", "b"),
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

/** Per-call synchronous liveness check for `createMembershipReconciliationOwner().admit`. */
const admissionGuards = new AsyncLocalStorage<() => void>();

/** The live scoped statement runner of one kit-owned Sharing transaction. */
export interface SharingTransactionOwner {
	/**
	 * The statement runner of the transaction `txHandle` stands for, while it is live, with its
	 * synchronous health check (false once its connection failed or the transaction ended).
	 */
	live(txHandle: object): { readonly raw: RawQuery; healthy(): boolean } | undefined;
}

/** The bound kit's verifier and its one in-transaction write verification. */
export interface SharingBindingRuntime {
	readonly verifier: MembershipBindingVerifier;
	verifySharingWrite(
		txHandle: object,
		target: {
			readonly tenantId: string;
			readonly subjects: readonly {
				readonly type: string;
				readonly id: string;
				readonly expectedGeneration?: bigint;
			}[];
		},
	): Promise<BindingVerification>;
	/**
	 * Run one first-admission call under a synchronous liveness guard checked around every SQL
	 * statement and before COMMIT by `createMembershipReconciliationOwner().admit`.
	 */
	guardAdmission<T>(guard: () => void, work: () => Promise<T>): Promise<T>;
}

/**
 * The bound tenancy kit's binding runtime over one `captureBinding` result: the read verifier and
 * the write verification inside a Sharing writer's own transaction.
 *
 * `verifySharingWrite` mints, consumes and revokes one private lease (`leased`, `useLease`) over
 * the transaction `owner` reports live for `txHandle`, forwarding only the verifier's own fixed
 * statements. Liveness is checked before dispatch and after every await; a handle is used once
 * (repeated or concurrent use is `LEASE_EXPIRED`, never a second verification). On SQLite the
 * writer probe (`PRAGMA main.table_list`, `DELETE ... WHERE 0`) runs on that same immediate
 * transaction before any evidence is trusted. Nothing here opens, commits or rolls back a
 * transaction, and nothing returned takes or returns a statement function.
 */
export function createSharingBindingRuntime(
	captured: CapturedBinding,
	owner: SharingTransactionOwner,
	activated = false,
): SharingBindingRuntime {
	if (typeof owner?.live !== "function")
		throw new TypeError("a Sharing binding runtime requires its transaction owner");
	const verifier = verifierFor(captured, undefined, activated);
	const { dialect } = captured;
	const probe = dialect === "sqlite" ? captured.ledger.bindings.name : undefined;
	const used = new WeakSet<object>();
	const runtime: SharingBindingRuntime = {
		verifier,
		async verifySharingWrite(txHandle, target): Promise<BindingVerification> {
			if (typeof txHandle !== "object" || txHandle === null)
				throw new TypeError("a Sharing write verification requires its transaction handle");
			if (used.has(txHandle)) throw new BindingWriteLeaseError("LEASE_EXPIRED");
			used.add(txHandle);
			const live = owner.live(txHandle);
			if (live === undefined || !live.healthy()) throw new BindingWriteLeaseError("LEASE_EXPIRED");
			const health = (): void => {
				if (owner.live(txHandle) !== live || !live.healthy())
					throw new BindingWriteLeaseError("LEASE_EXPIRED");
			};
			const raw: RawQuery = async (sql, values) => {
				health();
				const answer = await live.raw(sql, values);
				health();
				return answer;
			};
			if (probe !== undefined) {
				const kinds = answerRows(await raw(probeKind(probe), []));
				const kind = kinds.length === 1 ? kinds[0] : undefined;
				if (kind?.schema !== "main" || kind.type !== "table")
					throw new ConsistencyUnavailableError("dependency_unavailable");
				await raw(`DELETE FROM main.${quote(probe)} WHERE 0`, []);
			}
			return leased(
				dialect,
				raw,
				(lease) =>
					verifier.verify({
						purpose: "write",
						lease,
						tenantId: target.tenantId,
						subjects: target.subjects,
					}),
				health,
			);
		},
		guardAdmission<T>(guard: () => void, work: () => Promise<T>): Promise<T> {
			return admissionGuards.run(guard, work);
		},
	};
	return Object.freeze(runtime);
}

function requireOperation(operation: unknown): void {
	if (typeof operation !== "function")
		throw new TypeError("a binding write runner requires an operation");
}

// ---------------------------------------------------------------------------------------------
// The owned transactions. Module-private: only the write runners, the inspectors and the ledger
// migrator below call them, each with its own fixed operation and finish.
// ---------------------------------------------------------------------------------------------

/**
 * How an owned transaction ends once its body returned: always the same, or chosen from the value
 * the body returned (the ledger migration commits only what it created). Any failure rolls back
 * whatever this says. Module-private, like the owners.
 */
type Finish<T> = "commit" | "rollback" | ((value: T) => "commit" | "rollback");

function ending<T>(finish: Finish<T>, value: T): "commit" | "rollback" {
	return typeof finish === "function" ? finish(value) : finish;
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
function requireUnpipelined(pool: BindingPgPool, what: string): void {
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
		throw new TypeError(`${what} requires a pool without pipelining`);
}

function settingOf(answer: { readonly rows: readonly unknown[] }, name: string): unknown {
	const row = answer.rows.length === 1 ? answer.rows[0] : undefined;
	return typeof row === "object" && row !== null
		? (row as Record<string, unknown>)[name]
		: undefined;
}

/** The trusted driver pool's shape, before anything else: a refused pool stays its owner's. */
function requirePool(pool: BindingPgPool, what: string): void {
	if (
		typeof pool !== "object" ||
		pool === null ||
		types.isProxy(pool) ||
		typeof pool.connect !== "function" ||
		typeof pool.on !== "function"
	)
		throw new TypeError(`${what} requires the trusted driver pool`);
}

/**
 * The owned PostgreSQL transaction shared by the binding write runner and the schema inspection:
 * the checkout, ownership, statement and cleanup rules documented on `withPostgresBindingWrite`.
 * `body` gets the guarded statement function once the transaction is owned and confirmed
 * SERIALIZABLE READ WRITE (or, for ledger migration and enrollment, READ COMMITTED READ WRITE). With
 * `"commit"` the transaction commits only when `body` returned; with `"rollback"` it is always
 * rolled back, and a `body` that returned after a statement failed (the status then `E`) is rolled
 * back the same way; a function chooses one of the two from the value `body` returned. A rollback
 * the server did not confirm discards the client and is a `dependency_unavailable` failure. The
 * statement function goes to `body` alone and stops working when `body` settles. Module-private:
 * called only by `withPostgresBindingWrite` (`"commit"`), the schema and registration inspectors
 * (`"rollback"`), all SERIALIZABLE, and the ledger migrator (READ COMMITTED; `"rollback"` to
 * validate, and to apply a commit only of what it created) and enrollment (READ COMMITTED,
 * commit only on creation).
 */
async function ownedPostgres<T>(
	pool: BindingPgPool,
	what: string,
	body: (raw: RawQuery, healthy: () => void, taint: () => void) => Promise<T>,
	finish: Finish<T>,
	isolation: "serializable" | "read committed" = "serializable",
): Promise<T> {
	const checkedOut = checkoutsOf(pool);
	const client = await pool.connect();
	// Not the pool's own checkout, or one another runner holds: not ours to use, release or destroy.
	if (
		typeof client !== "object" ||
		client === null ||
		types.isProxy(client) ||
		!checkedOut.has(client) ||
		pgClaimed.has(client) ||
		typeof client.query !== "function" ||
		typeof client.release !== "function" ||
		typeof client.getTransactionStatus !== "function" ||
		typeof client.on !== "function" ||
		typeof client.removeListener !== "function"
	)
		throw new TypeError(`${what} requires a client checked out of the trusted pool`);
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
			throw new TypeError(`${what} requires a client without pipelining`);
		}
		// Only a clean checkout: an open or failed transaction left on a pooled client is refused
		// and that client destroyed.
		if (status() !== "I") uncertain();
		await synchronize(client, uncertain);
		healthy();
		if (status() !== "I") uncertain();
		const begun = await client.query(
			isolation === "serializable"
				? "BEGIN ISOLATION LEVEL SERIALIZABLE, READ WRITE"
				: "BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE",
		);
		healthy();
		if (begun.command !== "BEGIN" || status() !== "T") uncertain();
		owned = true;
		const confirmed = await client.query("SHOW transaction_isolation");
		const readOnly = await client.query("SHOW transaction_read_only");
		healthy();
		if (status() !== "T") uncertain();
		if (
			settingOf(confirmed, "transaction_isolation") !== isolation ||
			settingOf(readOnly, "transaction_read_only") !== "off"
		)
			throw new ConsistencyUnavailableError("unsupported_isolation");
		// The statement function reaches the client only while `body` runs: revoked when it settles,
		// so a reference kept past it can never run a statement on this client again, whoever holds
		// the client by then.
		let active = true;
		let value: T;
		try {
			value = await body(
				async (sql, values) => {
					if (!active) throw new ConsistencyUnavailableError("dependency_unavailable");
					healthy();
					if (status() !== "T") uncertain();
					const answer = await client.query(sql, [...values]);
					healthy();
					if (status() !== "T") uncertain();
					return answer;
				},
				healthy,
				() => {
					discard = true;
				},
			);
		} finally {
			active = false;
		}
		healthy();
		if (ending(finish, value) === "rollback") {
			// Rollback only: the transaction is never committed, whatever `body` returned.
			const ended = status();
			if (ended !== "T" && ended !== "E") uncertain();
			if (!(await rolledBack(client))) uncertain();
			return value;
		}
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

/** What the owned SQLite transaction needs of a connection besides running statements. */
interface OwnedSqliteConnection {
	readonly inTransaction: boolean;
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
function discardSqlite(database: OwnedSqliteConnection): void {
	discardedSqlite.add(database);
	try {
		database.close(true);
	} catch {
		// The original failure is the one reported.
	}
}

/**
 * The owned SQLite transaction shared by the binding write runner and the schema inspection: the
 * rules documented on `withSqliteBindingWrite`. A discarded connection or one with a transaction
 * open is refused before anything runs; then `BEGIN IMMEDIATE` and a `query_only` check, then
 * `body` with a statement function over `run` and `ours` (whether the transaction is still this
 * runner's; once it is not, the state is uncertain). The statement function stops working when
 * `body` settles. With `"commit"` the transaction commits only when `body` returned; with
 * `"rollback"` it is always rolled back; a function chooses one of the two from the value `body`
 * returned. Any failure rolls back; an uncertain state or a failed rollback discards the connection
 * for good, the original error still the one thrown. Module-private: called only by
 * `withSqliteBindingWrite` (`"commit"`), the schema and registration inspectors (`"rollback"`)
 * and the ledger migrator (`"rollback"` to validate, and to apply a commit only of what it
 * created), each with its own `run`.
 */
async function ownedSqlite<T>(
	database: OwnedSqliteConnection,
	run: (sql: string, values?: readonly string[]) => unknown[],
	body: (
		statement: (sql: string, values?: readonly string[]) => unknown[],
		ours: () => boolean,
	) => Promise<T>,
	finish: Finish<T>,
): Promise<T> {
	if (discardedSqlite.has(database))
		throw new ConsistencyUnavailableError("dependency_unavailable");
	if (database.inTransaction !== false)
		throw new ConsistencyUnavailableError("unsupported_isolation");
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
		// Revoked when `body` settles, like the PostgreSQL owner's.
		let active = true;
		let value: T;
		try {
			value = await body((sql, values) => {
				if (!active) throw new ConsistencyUnavailableError("dependency_unavailable");
				return run(sql, values);
			}, ours);
		} finally {
			active = false;
		}
		if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
		run(ending(finish, value) === "commit" ? "COMMIT" : "ROLLBACK");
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
function rolledBackSqlite(database: OwnedSqliteConnection, run: (sql: string) => unknown): boolean {
	try {
		if (database.inTransaction) run("ROLLBACK");
		return database.inTransaction === false;
	} catch {
		return false;
	}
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
	requirePool(pool, "a PostgreSQL binding write");
	requireOperation(operation);
	// Before any listener or checkout: a pipelining pool is never touched.
	requireUnpipelined(pool, "a PostgreSQL binding write");
	return ownedPostgres(
		pool,
		"a PostgreSQL binding write",
		(raw, healthy) =>
			leased(
				"postgres",
				raw,
				operation,
				// A connection failure the driver already reported refuses every use of the lease,
				// including a verification that runs no statement.
				healthy,
			),
		"commit",
	);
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
	const run = (sql: string, values: readonly string[] = []) =>
		database.query(sql).all(...(values as never[]));
	return ownedSqlite(
		database,
		run,
		async (statement, ours) => {
			const kinds = statement(probeKind(probe)) as { schema?: unknown; type?: unknown }[];
			const kind = kinds.length === 1 ? kinds[0] : undefined;
			if (kind?.schema !== "main" || kind.type !== "table")
				throw new ConsistencyUnavailableError("dependency_unavailable");
			// Fails with SQLITE_READONLY unless this transaction can write `main`; writes nothing.
			statement(`DELETE FROM main.${quote(probe)} WHERE 0`);
			return leased(
				"sqlite",
				async (sql, values) => {
					// The connection's owner never ends this transaction from outside: if it did, nothing
					// read here could be relied on.
					if (!ours()) throw new BindingWriteLeaseError("LEASE_EXPIRED");
					const rows = statement(sql, values);
					if (!ours()) throw new BindingWriteLeaseError("LEASE_EXPIRED");
					return { rows };
				},
				operation,
			);
		},
		"commit",
	);
}

// ---------------------------------------------------------------------------------------------
// The schema inspector: the fixed checks of `membership-inspection-checks.ts` in an owned
// transaction that is always rolled back. It never touches a write lease.
// ---------------------------------------------------------------------------------------------

/** Statement rows from a driver answer; anything else is a dependency failure. */
function answerRows(answer: Answer | undefined): readonly Row[] {
	const rows: unknown = answer?.rows;
	if (!Array.isArray(rows)) throw new ConsistencyUnavailableError("dependency_unavailable");
	for (let i = 0; i < rows.length; i++) {
		if (!Object.hasOwn(rows, i) || typeof rows[i] !== "object" || rows[i] === null)
			throw new ConsistencyUnavailableError("dependency_unavailable");
	}
	return rows as Row[];
}

/**
 * The trusted SQLite connection's statement function for the inspector and the ledger migrator:
 * one fresh statement per call, finalized after its one use (a failure keeps its own error), so
 * nothing cached survives the schema changes they make or roll back.
 */
function freshStatements(
	database: InspectionSqliteDatabase,
	what: string,
): (sql: string, values?: readonly string[]) => unknown[] {
	if (
		typeof database !== "object" ||
		database === null ||
		types.isProxy(database) ||
		typeof database.prepare !== "function" ||
		typeof database.close !== "function"
	)
		throw new TypeError(`${what} requires the trusted database connection`);
	return (sql, values = []) => {
		const statement = database.prepare(sql);
		let rows: unknown[];
		try {
			rows = statement.all(...(values as never[]));
		} catch (error) {
			try {
				statement.finalize();
			} catch {
				// The statement's own failure is the one reported.
			}
			throw error;
		}
		statement.finalize();
		return rows;
	};
}

/** Observe the durable seal and its enrolled header in one rollback-only transaction. */
export function createMembershipDeploymentAnchorInspector(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipDeploymentAnchorInspector {
	const captured = captureBinding(options, context);
	const plan = planDeploymentAnchor(captured);
	const { dialect } = captured;
	return Object.freeze({
		dialect,
		mode: captured.source.mode,
		async inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<AnchorInspection> {
			if (dialect === "postgres") {
				const what = "a PostgreSQL deployment anchor inspection";
				const pool = connection as BindingPgPool;
				requirePool(pool, what);
				requireUnpipelined(pool, what);
				return ownedPostgres(
					pool,
					what,
					(raw) => plan.postgres(async (sql, values) => answerRows(await raw(sql, values))),
					"rollback",
				);
			}
			const database = connection as InspectionSqliteDatabase;
			const run = freshStatements(database, "a SQLite deployment anchor inspection");
			return ownedSqlite(
				database,
				run,
				(statement, ours) =>
					plan.sqlite(async (sql, values) => {
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						const rows = statement(sql, values);
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						return answerRows({ rows });
					}),
				"rollback",
			);
		},
	});
}

/**
 * Build the offline schema inspector for one binding configuration. `options` are the binding
 * verifier's own, captured once by the same code, with the same defaults and quoting, the family
 * catalog planned by the same single planner call (whose resolved-schema and namespace checks
 * therefore apply here too); the inspection additionally requires a resolved PostgreSQL schema
 * for every relation and five distinct relations (a `RolebookConfigurationError` here
 * otherwise). It still inspects only the source and ledger relations, never a catalog table.
 *
 * Each `inspect` call runs the fixed checks in a fresh owned transaction and rolls it back: on
 * PostgreSQL the pool's own checkout in SERIALIZABLE READ WRITE, on SQLite `BEGIN IMMEDIATE`
 * (refused when `query_only` or when a transaction is open; a read-only connection fails the
 * first rolled-back probe index, so no compatible result is possible there). The statement
 * function the owner hands to the checks stops working when they settle. A rollback the database
 * does not confirm discards the connection and throws; an earlier failure stays the one thrown.
 * The result describes only this transaction (see `membership-inspection.ts`).
 */
export function createMembershipSchemaInspector(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipSchemaInspector {
	const captured = captureBinding(options, context);
	const plan = planSchemaInspection(captured);
	const { dialect } = captured;
	return Object.freeze({
		dialect,
		mode: captured.source.mode,
		async inspect(connection: BindingPgPool | InspectionSqliteDatabase): Promise<SchemaInspection> {
			if (dialect === "postgres") {
				const what = "a PostgreSQL schema inspection";
				const pool = connection as BindingPgPool;
				requirePool(pool, what);
				requireUnpipelined(pool, what);
				return ownedPostgres(
					pool,
					what,
					(raw) => plan.postgres(async (sql, values) => answerRows(await raw(sql, values))),
					"rollback",
				);
			}
			const database = connection as InspectionSqliteDatabase;
			const run = freshStatements(database, "a SQLite schema inspection");
			return ownedSqlite(
				database,
				run,
				(statement, ours) =>
					plan.sqlite(async (sql, values) => {
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						const rows = statement(sql, values);
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						return answerRows({ rows });
					}),
				"rollback",
			);
		},
	});
}

/**
 * Build the offline registration inspector for one binding configuration (see
 * `membership-registration-inspection.ts`). `options` and `context` are the binding verifier's own,
 * captured once by the same code; the plan's registries and registrations are fixed here, and a
 * configuration error is a `RolebookConfigurationError` before any connection is touched. Each
 * `inspect` call runs the fixed checks in a fresh owned transaction and rolls it back, exactly as
 * the schema inspector does: on PostgreSQL the pool's own unpipelined checkout in SERIALIZABLE
 * READ WRITE, on SQLite `BEGIN IMMEDIATE` (refused when `query_only` or when a transaction is
 * open) with fresh finalized statements. A rollback the database does not confirm discards the
 * connection and throws; an earlier failure stays the one thrown.
 */
export function createMembershipRegistrationInspector(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipRegistrationInspector {
	const captured = captureBinding(options, context);
	const plan = planRegistrationInspection(captured);
	const { dialect } = captured;
	return Object.freeze({
		dialect,
		mode: captured.source.mode,
		async inspect(
			connection: BindingPgPool | InspectionSqliteDatabase,
		): Promise<RegistrationInspection> {
			if (dialect === "postgres") {
				const what = "a PostgreSQL registration inspection";
				const pool = connection as BindingPgPool;
				requirePool(pool, what);
				requireUnpipelined(pool, what);
				return ownedPostgres(
					pool,
					what,
					(raw) => plan.postgres(async (sql, values) => answerRows(await raw(sql, values))),
					"rollback",
				);
			}
			const database = connection as InspectionSqliteDatabase;
			const run = freshStatements(database, "a SQLite registration inspection");
			return ownedSqlite(
				database,
				run,
				(statement, ours) =>
					plan.sqlite(async (sql, values) => {
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						const rows = statement(sql, values);
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						return answerRows({ rows });
					}),
				"rollback",
			);
		},
	});
}

/**
 * Build the offline structure inspector for one binding configuration (see
 * `membership-structure-inspection.ts`). `options` and `context` are the binding verifier's own,
 * captured once by the same code; the plan's relation specs are fixed here, and a configuration
 * error is a `RolebookConfigurationError` before any connection is touched. Each `inspect` call
 * runs the fixed checks in a fresh owned transaction and rolls it back, exactly as the
 * registration inspector does: on PostgreSQL the pool's own unpipelined checkout in SERIALIZABLE
 * READ WRITE, on SQLite `BEGIN IMMEDIATE` (refused when `query_only` or when a transaction is
 * open) with fresh finalized statements. A rollback the database does not confirm discards the
 * connection and throws; an earlier failure stays the one thrown.
 */
export function createMembershipStructureInspector(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipStructureInspector {
	const captured = captureBinding(options, context);
	const plan = planStructureInspection(captured);
	const { dialect } = captured;
	return Object.freeze({
		dialect,
		mode: captured.source.mode,
		async inspect(
			connection: BindingPgPool | InspectionSqliteDatabase,
		): Promise<StructureInspection> {
			if (dialect === "postgres") {
				const what = "a PostgreSQL structure inspection";
				const pool = connection as BindingPgPool;
				requirePool(pool, what);
				requireUnpipelined(pool, what);
				return ownedPostgres(
					pool,
					what,
					(raw) => plan.postgres(async (sql, values) => answerRows(await raw(sql, values))),
					"rollback",
				);
			}
			const database = connection as InspectionSqliteDatabase;
			const run = freshStatements(database, "a SQLite structure inspection");
			return ownedSqlite(
				database,
				run,
				(statement, ours) =>
					plan.sqlite(async (sql, values) => {
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						const rows = statement(sql, values);
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						return answerRows({ rows });
					}),
				"rollback",
			);
		},
	});
}

/**
 * Build the offline combined catalog inspector for one binding configuration (see
 * `membership-catalog-inspection.ts`). `options` and `context` are the binding verifier's own,
 * captured once by the same code; the combined plan, and the schema, structure and registration
 * plans it is built from, are fixed here from that one captured object, and a configuration error
 * is a `RolebookConfigurationError` before any connection is touched. Each `inspect` call runs the
 * fixed plan in a fresh owned transaction and rolls it back, exactly as the other inspectors do: on
 * PostgreSQL the pool's own unpipelined checkout in SERIALIZABLE READ WRITE, on SQLite `BEGIN
 * IMMEDIATE` (refused when `query_only` or when a transaction is open) with fresh finalized
 * statements. A rollback the database does not confirm discards the connection and throws; an
 * earlier failure stays the one thrown. Nothing is committed or retried.
 */
export function createMembershipCatalogInspector(
	options: unknown,
	context: { readonly tables: ResolvedBetterAuthTables; readonly dialect: Dialect },
): MembershipCatalogInspector {
	const captured = captureBinding(options, context);
	const plan = planCatalogInspection(captured);
	const { dialect } = captured;
	return Object.freeze({
		dialect,
		mode: captured.source.mode,
		async inspect(
			connection: BindingPgPool | InspectionSqliteDatabase,
		): Promise<CatalogInspection> {
			if (dialect === "postgres") {
				const what = "a PostgreSQL catalog inspection";
				const pool = connection as BindingPgPool;
				requirePool(pool, what);
				requireUnpipelined(pool, what);
				return ownedPostgres(
					pool,
					what,
					(raw) => plan.postgres(async (sql, values) => answerRows(await raw(sql, values))),
					"rollback",
					"serializable",
				);
			}
			const database = connection as InspectionSqliteDatabase;
			const run = freshStatements(database, "a SQLite catalog inspection");
			return ownedSqlite(
				database,
				run,
				(statement, ours) =>
					plan.sqlite(async (sql, values) => {
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						const rows = statement(sql, values);
						if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
						return answerRows({ rows });
					}),
				"rollback",
			);
		},
	});
}

// ---------------------------------------------------------------------------------------------
// The ledger migrator: the fixed plan of `membership-ledger-migration-plan.ts` in an owned
// READ COMMITTED (PostgreSQL) or `BEGIN IMMEDIATE` (SQLite) transaction, committed only when it
// created the ledgers. It never touches a write lease.
// ---------------------------------------------------------------------------------------------

/**
 * Build the offline ledger migrator for one ledger configuration (see
 * `membership-ledger-migration.ts`). `options` are captured once; a configuration error is a
 * `RolebookConfigurationError` here, before any connection is touched. Each `validate` or `apply`
 * call runs the fixed plan in a fresh transaction this migrator owns: on PostgreSQL the pool's own
 * checkout in READ COMMITTED READ WRITE, on SQLite `BEGIN IMMEDIATE` (refused when `query_only` or
 * when a transaction is open). `validate` always rolls back; `apply` commits only when it created
 * the three ledgers and rolls back every other path, the successful no-op included. Nothing
 * retries.
 */
export function createMembershipLedgerMigrator(options: unknown): MembershipLedgerMigrator {
	const plan = planLedgerMigration(options);
	const { dialect } = plan;
	const run = (
		connection: BindingPgPool | InspectionSqliteDatabase,
		mode: "validate" | "apply",
	): Promise<LedgerMigrationValidation | LedgerMigrationResult> => {
		const finish = (value: LedgerMigrationValidation | LedgerMigrationResult) =>
			mode === "apply" && value.status === "created" ? "commit" : "rollback";
		if (dialect === "postgres") {
			const what = `a PostgreSQL ledger ${mode === "apply" ? "migration" : "validation"}`;
			const pool = connection as BindingPgPool;
			requirePool(pool, what);
			requireUnpipelined(pool, what);
			return ownedPostgres(
				pool,
				what,
				(raw) => plan.postgres(async (sql, values) => answerRows(await raw(sql, values)), mode),
				finish,
				"read committed",
			);
		}
		const database = connection as InspectionSqliteDatabase;
		const statement = freshStatements(
			database,
			`a SQLite ledger ${mode === "apply" ? "migration" : "validation"}`,
		);
		return ownedSqlite(
			database,
			statement,
			(owned, ours) =>
				plan.sqlite(async (sql, values) => {
					if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
					const rows = owned(sql, values);
					if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
					return answerRows({ rows });
				}, mode),
			finish,
		);
	};
	return Object.freeze({
		dialect,
		statements: () => plan.statements,
		async validate(
			connection: BindingPgPool | InspectionSqliteDatabase,
		): Promise<LedgerMigrationValidation> {
			return (await run(connection, "validate")) as LedgerMigrationValidation;
		},
		async apply(
			connection: BindingPgPool | InspectionSqliteDatabase,
		): Promise<LedgerMigrationResult> {
			return (await run(connection, "apply")) as LedgerMigrationResult;
		},
	});
}

function enrollmentOwner<T>(
	dialect: Dialect,
	connection: BindingPgPool | InspectionSqliteDatabase,
	what: string,
	work: (query: InspectionQuery, taint: () => void) => Promise<T>,
	finish: Finish<T>,
): Promise<T> {
	if (dialect === "postgres") {
		const pool = connection as BindingPgPool;
		requirePool(pool, what);
		requireUnpipelined(pool, what);
		return ownedPostgres(
			pool,
			what,
			(raw, _healthy, taint) =>
				work(async (sql, values) => answerRows(await raw(sql, values)), taint),
			finish,
			"read committed",
		);
	}
	const db = connection as InspectionSqliteDatabase;
	// The dialect selects both the connection and the enrollment implementation.
	// Only the PostgreSQL implementation accepts a pool checkout taint callback.
	const sqliteWork = work as (query: InspectionQuery) => Promise<T>;
	const run = freshStatements(db, what);
	return ownedSqlite(
		db,
		run,
		(statement, ours) =>
			sqliteWork(async (sql, values) => {
				if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
				const rows = statement(sql, values);
				if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
				return answerRows({ rows });
			}),
		finish,
	);
}

export function createMembershipActivator(
	options: BindingVerifierOptions,
	context: Readonly<{ tables: ResolvedBetterAuthTables; dialect: Dialect }>,
	bareUser = false,
	runtimeRole?: string,
) {
	const c = captureBinding(options, context);
	if (Reflect.ownKeys(context).some((key) => key !== "dialect" && key !== "tables"))
		invalid("Unknown membership activation context option");
	const plan = planEnrollment(c, (pins) => verifierFor(c, pins), bareUser === true);
	return Object.freeze({
		dialect: c.dialect,
		mode: c.source.mode,
		async activate(
			connection: BindingPgPool | InspectionSqliteDatabase,
			operationId: string,
			expected?: ReconciliationSeal,
		): Promise<ActivationResult> {
			const pinned = expected === undefined ? undefined : Object.freeze({ ...expected });
			return enrollmentOwner<ActivationResult>(
				c.dialect,
				connection,
				"membership activation",
				(query, taint) => activateEnrollment(plan, query, taint, operationId, pinned, runtimeRole),
				(result) => (result.status === "activated" ? "commit" : "rollback"),
			);
		},
	});
}

/** A single captured configuration, a private facts reader and exactly one owner per attempt. */
export function createMembershipEnroller(
	options: BindingVerifierOptions,
	context: Readonly<{ tables: ResolvedBetterAuthTables; dialect: Dialect }>,
	/** Internal: a built-in kit, whose Better Auth names the user table bare (PostgreSQL). */
	bareUser = false,
): MembershipEnroller {
	const captured = captureBinding(options, context);
	if (Reflect.ownKeys(context).some((key) => key !== "dialect" && key !== "tables"))
		invalid("Unknown membership enrollment context option");
	const plan = planEnrollment(captured, (pins) => verifierFor(captured, pins), bareUser === true);
	const { dialect } = captured;
	const pgEnroll = postgresEnrollment(plan);
	const sqliteEnroll = sqliteEnrollment(plan);
	const finish = (result: MembershipEnrollment) =>
		result.enrolled && result.status === "created" ? "commit" : "rollback";
	return Object.freeze({
		dialect,
		mode: captured.source.mode,
		async enroll(
			connection: BindingPgPool | InspectionSqliteDatabase,
		): Promise<MembershipEnrollment> {
			const what = "membership enrollment";
			return enrollmentOwner(
				dialect,
				connection,
				what,
				dialect === "postgres" ? pgEnroll : sqliteEnroll,
				finish,
			);
		},
	});
}

// ---------------------------------------------------------------------------------------------
// The membership reconciliation owner: start, finish and step planning, and first admissions,
// in Wave 2's own transactions on a trusted connection. Both take the same writer barrier as the
// Sharing adapters (SQLite: the database write lock; PostgreSQL: B first), so no new lock order.
// ---------------------------------------------------------------------------------------------

/** The most attempts one owned unit of work makes, whatever is left of its budget. */
const CONTENTION_ATTEMPTS = 100;

/** How long after a lost attempt every PostgreSQL owner on that pool queues from its first one. */
const CROWDED_MS = 1_000;

/** Per host pool, the `performance.now()` until which its owners queue from the first attempt. */
const crowdedUntil = new WeakMap<object, number>();

/**
 * Bounded retry within the caller's budget: PostgreSQL `40001`/`40P01` and SQLite busy, at most
 * `CONTENTION_ATTEMPTS` attempts with jittered exponential pauses never past the deadline.
 * `attempt` learns whether it follows a lost one. No attempt starts without budget. Every abort
 * rolled its attempt back, so contention that outlasts the limit or the budget is the refusal
 * `busy`; any other error is rethrown unchanged.
 */
async function retrying<T>(
	dialect: Dialect,
	remainingMs: () => number,
	attempt: (again: boolean) => Promise<T>,
): Promise<T> {
	let last: { readonly error: unknown } | undefined;
	for (let n = 1; n <= CONTENTION_ATTEMPTS; n++) {
		if (last) {
			const pause = Math.floor(Math.random() * (Math.min(100, 5 * 2 ** (n - 2)) + 1));
			const ms = Math.max(0, Math.min(pause, remainingMs()));
			await new Promise((resolve) => setTimeout(resolve, ms));
		}
		if (!(remainingMs() > 0)) throw new Refusal(last ? "busy" : "unproven", last?.error);
		try {
			return await attempt(last !== undefined);
		} catch (error) {
			if (!contended(dialect, error)) throw error;
			last = { error };
		}
	}
	throw new Refusal("busy", last?.error);
}

/** The one `main` file of a `PRAGMA database_list` answer; anything else is not one database. */
function mainFile(rows: readonly unknown[]): string {
	let file: unknown;
	for (const row of rows) {
		const { name, file: path } = (row ?? {}) as {
			readonly name?: unknown;
			readonly file?: unknown;
		};
		if (name === "main" && file === undefined) file = path;
		else if (name !== "temp") file = null;
	}
	if (typeof file !== "string" || file.length === 0)
		throw new ConsistencyUnavailableError("dependency_unavailable");
	return file;
}

export type ReconciliationOwner = Readonly<{
	dialect: Dialect;
	phase(ticket: PhaseTicket): Promise<ReconcileResult | Work>;
	admit(request: AdmissionRequest, remainingMs: () => number): Promise<AdmissionResult>;
	/** SQLite: the database file the last owned attempt proved both connections share. */
	file(): string | undefined;
}>;

/**
 * Wave 2's own transaction owner for reconciliation: never a general transaction bridge. The
 * connection is checked at construction. On SQLite each attempt first proves the host connection
 * and the Sharing executor open the same database file.
 */
export function createMembershipReconciliationOwner(
	captured: CapturedBinding,
	seal: Seal,
	connection: BindingPgPool | InspectionSqliteDatabase,
	executor: object,
): ReconciliationOwner {
	const what = "membership reconciliation";
	const { dialect } = captured;
	type Body<T> = (writer: {
		query(text: string, values: readonly string[]): Promise<{ readonly rows: readonly Row[] }>;
	}) => Promise<T>;
	let owned: <T>(remainingMs: () => number, authorize: () => void, body: Body<T>) => Promise<T>;
	const beforeCommit =
		(authorize: () => void, remainingMs: () => number): Finish<unknown> =>
		() => {
			authorize();
			requireFact(remainingMs() > 0);
			return "commit";
		};
	let file: string | undefined;
	if (dialect === "postgres") {
		const pool = connection as BindingPgPool;
		requirePool(pool, what);
		requireUnpipelined(pool, what);
		const { barrier } = captured.catalog.control.tables;
		// Every writer of a tenant updates one barrier row, and a SERIALIZABLE transaction that
		// waited for it aborts once the winner commits. After a lost attempt this pool's owners
		// therefore queue for the barrier table before their snapshot, first attempts included, or
		// newcomers would keep aborting the head of the queue. LOCK TABLE and SET take no snapshot,
		// unlike an advisory lock's SELECT. The mode conflicts with itself, never with the row locks
		// and writes of Sharing, and it ends with the transaction. A role holding only column
		// privileges cannot take it (42501) and keeps the pauses alone.
		let queueable = barrier !== undefined;
		owned = <T>(remainingMs: () => number, authorize: () => void, body: Body<T>) => {
			const attempt = async (queue: boolean): Promise<T> => {
				try {
					return await ownedPostgres(
						pool,
						what,
						async (raw) => {
							if (queue && barrier) {
								authorize();
								const ms = remainingMs();
								requireFact(ms > 0, "busy");
								await raw(`SET LOCAL lock_timeout = '${ms}ms'`, []);
								await raw(`LOCK TABLE ONLY ${table(barrier)} IN SHARE UPDATE EXCLUSIVE MODE`, []);
							}
							return body({
								query: async (text, values) => ({ rows: answerRows(await raw(text, values)) }),
							});
						},
						beforeCommit(authorize, remainingMs),
						"serializable",
					);
				} catch (error) {
					if (contended(dialect, error)) crowdedUntil.set(pool, performance.now() + CROWDED_MS);
					const code = queue ? (error as { readonly code?: unknown } | null)?.code : undefined;
					// This attempt's own lock_timeout: a wait for a lock used up the budget.
					if (code === "55P03") throw new Refusal("busy", error);
					if (code !== "42501") throw error;
					// Without the queue, a privilege the work itself lacks fails again, unchanged.
					queueable = false;
					return attempt(false);
				}
			};
			return retrying(dialect, remainingMs, (again) =>
				attempt(queueable && (again || performance.now() < (crowdedUntil.get(pool) ?? 0))),
			);
		};
	} else {
		const db = connection as InspectionSqliteDatabase;
		const run = freshStatements(db, what);
		const sharing = executor as {
			query?(sql: string, values: readonly string[]): Promise<{ readonly rows?: unknown }>;
		};
		if (types.isProxy(executor) || typeof sharing.query !== "function")
			throw new TypeError(`${what} requires the Sharing executor`);
		const sameFile = async () => {
			file = undefined;
			const theirs = (await (sharing.query as NonNullable<typeof sharing.query>)(
				"PRAGMA database_list",
				[],
			)) as Answer;
			const expected = mainFile(answerRows(theirs));
			if (mainFile(run("PRAGMA database_list")) !== expected)
				throw new ConsistencyUnavailableError("dependency_unavailable");
			file = expected;
		};
		owned = (remainingMs, authorize, body) =>
			retrying(dialect, remainingMs, async () => {
				await sameFile();
				return ownedSqlite(
					db,
					run,
					(statement, ours) =>
						body({
							async query(text, values) {
								if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
								const rows = statement(text, values);
								if (!ours()) throw new ConsistencyUnavailableError("dependency_unavailable");
								return { rows: answerRows({ rows }) };
							},
						}),
					beforeCommit(authorize, remainingMs),
				);
			});
	}
	return Object.freeze({
		dialect,
		phase: (ticket: PhaseTicket) =>
			owned(
				ticket.remainingMs,
				() => ticket.authorize(),
				(writer) => planPhase(captured, seal, ticket, writer),
			),
		admit: (request: AdmissionRequest, remainingMs: () => number) => {
			const authorize = admissionGuards.getStore() ?? (() => {});
			return owned(remainingMs, authorize, async (writer) => {
				authorize();
				const { s } = checked(captured, writer, { authorize, remainingMs }, true);
				const result = await withPinnedSearchPath(s, () => admitFirst(s, seal, request), true);
				authorize();
				requireFact(remainingMs() > 0);
				return result;
			});
		},
		file: () => file,
	});
}
