// Real PostgreSQL (PGlite) and SQLite (bun:sqlite) databases for the Sharing authority contract:
// the application table and the complete local identity projection table are created here (the
// projection is application-owned; its columns are the ones the Sharing projection adapters
// document), every Sharing table and the policy store come from the REAL Sharing migrations, and
// the contract seed is written into them. The executors are typed against the Sharing packages'
// own executor interfaces, which proves the providers accept them unchanged.

import { Database } from "bun:sqlite";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import type {
	ParameterizedSqlExecutor,
	SerializablePostgresTransaction,
	SqlResult,
	SqlRow,
	SqlValue,
} from "@rolebook/sharing-postgres";
import type {
	ParameterizedSqliteExecutor,
	SqlValue as SqliteValue,
} from "@rolebook/sharing-sqlite";
import type { AuthorityProvider } from "../../src/index.js";
import {
	createPostgresSharingAuthorityProvider,
	type PostgresSharingAuthorityOptions,
	type SharingAuthorityResource,
} from "../../src/sharing-postgres.js";
import {
	createSqliteSharingAuthorityProvider,
	type SqliteSharingAuthorityOptions,
} from "../../src/sharing-sqlite.js";
import {
	ATTRIBUTE_COLUMNS,
	type ContractSource,
	ENROLLED,
	expiryMs,
	LIVE_GENERATION,
	MEMBER_ROLES,
	OWNERSHIP_ROLE,
	POLICY_DIGEST,
	POLICY_TEXT,
	SEEDED_TENANTS,
	scopeBindings,
} from "./sharing-authority-contract.js";
import { realSharingMigrations } from "./sharing-authority-migrations.js";

export interface EngineDatabase extends ContractSource {
	/** Runs one statement with the engine's own placeholders (`$n` or `?`). */
	exec(sql: string, values?: readonly unknown[]): Promise<void>;
	/** Activates `generation` of the seeded policy, as a policy activation would. */
	activate(generation: number): Promise<void>;
	/** The honest provider over this database, with every statement it issues rewritten. */
	rewritten(rewrite: (sql: string) => string): AuthorityProvider;
	close(): Promise<void>;
}

const RESOURCE = {
	tenantColumn: "tenant_id",
	idColumn: "id",
	sharingTablePrefix: "project",
	ownershipRole: OWNERSHIP_ROLE,
	memberRoles: MEMBER_ROLES,
	attributeColumns: ATTRIBUTE_COLUMNS,
} as const;

interface SeedRow {
	readonly sql: string;
	readonly values: readonly unknown[];
}

/** Engine-native seed statements. `at` renders an epoch-ms instant (or null) for the engine. */
function seedRows(
	placeholders: (count: number) => string,
	tables: { readonly project: string; readonly projection: string; readonly barrier: string },
	at: (ms: number | null) => unknown,
	json: (value: unknown) => unknown,
	boolean: (value: boolean) => unknown,
	createdAt: unknown,
): SeedRow[] {
	const rows: SeedRow[] = [];
	for (const tenant of SEEDED_TENANTS) {
		for (const [id, project] of Object.entries(tenant.projects)) {
			rows.push({
				sql: `INSERT INTO ${tables.project} (tenant_id, id, version, title, archived, priority) VALUES (${placeholders(6)})`,
				values: [
					tenant.tenantId,
					id,
					"1",
					project.title,
					boolean(project.archived),
					project.priority,
				],
			});
			rows.push({
				sql: `INSERT INTO project_rolebook_owner (tenant_id, resource_id, subject_type, subject_id, created_at, created_by_type, created_by_id) VALUES (${placeholders(7)})`,
				values: [tenant.tenantId, id, "user", project.owner, createdAt, "user", "seed"],
			});
		}
		for (const member of tenant.members)
			rows.push({
				sql: `INSERT INTO project_rolebook_member (tenant_id, resource_id, subject_type, subject_id, role, created_at, created_by_type, created_by_id, expires_at) VALUES (${placeholders(9)})`,
				values: [
					tenant.tenantId,
					member.project,
					member.subject.type,
					member.subject.id,
					member.role,
					createdAt,
					"user",
					"seed",
					at(expiryMs(member.expires)),
				],
			});
		for (const [id, user] of Object.entries(tenant.users))
			rows.push({
				sql: `INSERT INTO ${tables.projection} (tenant_id, subject_type, id, eligible, revision, assignments, groups, attributes, expires_at) VALUES (${placeholders(9)})`,
				values: [
					tenant.tenantId,
					"user",
					id,
					boolean(user.eligible),
					user.revision,
					json(user.assignments),
					json(user.groups.map((group) => ({ type: "team", id: group }))),
					json(user.attributes),
					at(expiryMs(user.expires)),
				],
			});
	}
	// The enrolled tenant's sticky barrier mark: its Sharing hierarchy enrollment has started.
	rows.push({
		sql: `INSERT INTO ${tables.barrier} (tenant_id, revision, enrollment_lifecycle) VALUES (${placeholders(3)})`,
		values: [ENROLLED.tenantId, 0, 1],
	});
	return rows;
}

interface RewritableExecutor {
	query(sql: string, values?: readonly never[]): Promise<unknown>;
	transaction(
		options: never,
		operation: (transaction: never) => Promise<unknown>,
	): Promise<unknown>;
}

/** `executor` with every statement passed through `rewrite`, inside transactions too. */
export function rewriting<TExecutor>(
	executor: TExecutor,
	rewrite: (sql: string) => string,
): TExecutor {
	const inner = executor as unknown as RewritableExecutor;
	return {
		query: (sql: string, values?: readonly never[]) => inner.query(rewrite(sql), values),
		transaction: (options: never, operation: (transaction: never) => Promise<unknown>) =>
			inner.transaction(options, (transaction) =>
				operation(rewriting(transaction, rewrite) as never),
			),
	} as unknown as TExecutor;
}

// --- PostgreSQL (PGlite) --------------------------------------------------------------------

function pgQueryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values]);
			return { rows: result.rows, rowCount: result.rows.length };
		},
		transaction,
	};
}

/** A ParameterizedSqlExecutor over PGlite: every transaction is SERIALIZABLE, never nested. */
export function pgliteExecutor(database: PGlite): ParameterizedSqlExecutor {
	const nested: ParameterizedSqlExecutor["transaction"] = async () => {
		throw new Error("nested transactions are not supported");
	};
	const transaction: ParameterizedSqlExecutor["transaction"] = async (_options, operation) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			return operation(pgQueryExecutor(current, nested) as SerializablePostgresTransaction);
		});
	return pgQueryExecutor(database, transaction);
}

/** A hierarchy control prefix whose tables no migration created. */
const UNMIGRATED_CONTROL = { hierarchyControl: { prefix: "rolebook_unmigrated" } } as const;

export function postgresOptions(
	executor: ParameterizedSqlExecutor,
	patch: Partial<SharingAuthorityResource> = {},
): PostgresSharingAuthorityOptions {
	return {
		executor,
		scopeBindings: scopeBindings("postgres"),
		resources: { project: { ...RESOURCE, table: ["app", "project"], ...patch } },
		identityProjection: { table: "app.identity_projection", groupSubjectTypes: ["team"] },
	};
}

export async function openPostgres(): Promise<EngineDatabase> {
	const database = new PGlite();
	await database.exec(`CREATE SCHEMA app;
CREATE TABLE app.project (
  tenant_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  title text NOT NULL,
  archived boolean NOT NULL,
  priority integer NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE app.identity_projection (
  tenant_id text NOT NULL,
  subject_type text NOT NULL,
  id text NOT NULL,
  eligible boolean NOT NULL,
  revision bigint NOT NULL,
  assignments jsonb NOT NULL,
  groups jsonb NOT NULL,
  attributes jsonb NOT NULL,
  expires_at timestamptz,
  PRIMARY KEY (tenant_id, subject_type, id)
);`);
	for (const sql of realSharingMigrations("postgres")) await database.exec(sql);
	const exec = async (sql: string, values: readonly unknown[] = []) => {
		await database.query(sql, [...values]);
	};
	const placeholders = (count: number) =>
		Array.from({ length: count }, (_, index) => `$${index + 1}`).join(", ");
	for (const row of seedRows(
		placeholders,
		{
			project: "app.project",
			projection: "app.identity_projection",
			barrier: "app.rolebook_control_tenant_writer_barrier",
		},
		(ms) => (ms === null ? null : new Date(ms).toISOString()),
		(value) => JSON.stringify(value),
		(value) => value,
		new Date().toISOString(),
	))
		await exec(row.sql, row.values);
	await exec(
		`INSERT INTO rolebook_policy_version (digest, document, label, created_at, created_by_type, created_by_id) VALUES ($1, $2, NULL, now(), 'user', 'seed')`,
		[`sha256:${POLICY_DIGEST}`, POLICY_TEXT],
	);
	const activate = (generation: number) =>
		exec(
			`UPDATE rolebook_policy_active SET generation = $1, digest = $2, activated_at = now() WHERE singleton`,
			[generation, `sha256:${POLICY_DIGEST}`],
		);
	await activate(Number(LIVE_GENERATION));
	const offlineDatabase = new PGlite();
	await offlineDatabase.close();
	return {
		engine: "postgres",
		provider: createPostgresSharingAuthorityProvider(postgresOptions(pgliteExecutor(database))),
		offline: createPostgresSharingAuthorityProvider(
			postgresOptions(pgliteExecutor(offlineDatabase)),
		),
		uncontrolled: createPostgresSharingAuthorityProvider(
			postgresOptions(pgliteExecutor(database), UNMIGRATED_CONTROL),
		),
		async dbNowMs() {
			const result = await database.query<{ now_ms: number }>(
				"SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms",
			);
			return (result.rows[0] as { now_ms: number }).now_ms;
		},
		exec,
		activate,
		rewritten: (rewrite) =>
			createPostgresSharingAuthorityProvider(
				postgresOptions(rewriting(pgliteExecutor(database), rewrite)),
			),
		close: () => database.close(),
	};
}

// --- SQLite (bun:sqlite) --------------------------------------------------------------------

const SQLITE_CLOCK_MS =
	"CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4, 3) AS INTEGER)";

/** A ParameterizedSqliteExecutor over one bun:sqlite connection. */
export function bunSqliteExecutor(database: Database): ParameterizedSqliteExecutor {
	let open = false;
	const query: ParameterizedSqliteExecutor["query"] = async <TRow extends SqlRow = SqlRow>(
		sql: string,
		values: readonly SqliteValue[] = [],
	) => {
		const rows = database.query(sql).all(...(values as never[])) as TRow[];
		return { rows, rowCount: rows.length };
	};
	const executor: ParameterizedSqliteExecutor = {
		query,
		async transaction(options, operation) {
			if (open) throw new Error("nested transactions are not supported");
			open = true;
			database.exec(options.behavior === "immediate" ? "BEGIN IMMEDIATE" : "BEGIN DEFERRED");
			try {
				const result = await operation({ query, transaction: executor.transaction });
				database.exec("COMMIT");
				return result;
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			} finally {
				open = false;
			}
		},
	};
	return executor;
}

export function sqliteOptions(
	executor: ParameterizedSqliteExecutor,
	patch: Partial<SharingAuthorityResource> = {},
): SqliteSharingAuthorityOptions {
	return {
		executor,
		scopeBindings: scopeBindings("sqlite"),
		resources: { project: { ...RESOURCE, table: "project", ...patch } },
		identityProjection: { table: "identity_projection" },
	};
}

export async function openSqlite(): Promise<EngineDatabase> {
	const database = new Database(":memory:");
	database.exec(`CREATE TABLE project (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  archived INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, id)
)`);
	database.exec(`CREATE TABLE identity_projection (
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  id TEXT NOT NULL,
  eligible INTEGER NOT NULL CHECK (eligible IN (0, 1)),
  revision INTEGER NOT NULL,
  assignments TEXT NOT NULL,
  groups TEXT NOT NULL,
  attributes TEXT NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY (tenant_id, subject_type, id)
)`);
	for (const sql of realSharingMigrations("sqlite")) database.exec(sql);
	const exec = async (sql: string, values: readonly unknown[] = []) => {
		database.query(sql).run(...(values as never[]));
	};
	const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");
	for (const row of seedRows(
		placeholders,
		{
			project: "project",
			projection: "identity_projection",
			barrier: "rolebook_control_tenant_writer_barrier",
		},
		(ms) => ms,
		(value) => JSON.stringify(value),
		(value) => (value ? 1 : 0),
		Date.now(),
	))
		await exec(row.sql, row.values);
	await exec(
		`INSERT INTO rolebook_policy_version (digest, document, label, created_at, created_by_type, created_by_id) VALUES (?, ?, NULL, ?, 'user', 'seed')`,
		[`sha256:${POLICY_DIGEST}`, POLICY_TEXT, Date.now()],
	);
	const activate = (generation: number) =>
		exec(
			`UPDATE rolebook_policy_active SET generation = ?, digest = ?, activated_at = ? WHERE singleton = 1`,
			[generation, `sha256:${POLICY_DIGEST}`, Date.now()],
		);
	await activate(Number(LIVE_GENERATION));
	const offlineDatabase = new Database(":memory:");
	offlineDatabase.close();
	return {
		engine: "sqlite",
		provider: createSqliteSharingAuthorityProvider(sqliteOptions(bunSqliteExecutor(database))),
		offline: createSqliteSharingAuthorityProvider(
			sqliteOptions(bunSqliteExecutor(offlineDatabase)),
		),
		uncontrolled: createSqliteSharingAuthorityProvider(
			sqliteOptions(bunSqliteExecutor(database), UNMIGRATED_CONTROL),
		),
		async dbNowMs() {
			return (database.query(`SELECT ${SQLITE_CLOCK_MS} AS now_ms`).get() as { now_ms: number })
				.now_ms;
		},
		exec,
		activate,
		rewritten: (rewrite) =>
			createSqliteSharingAuthorityProvider(
				sqliteOptions(rewriting(bunSqliteExecutor(database), rewrite)),
			),
		close: async () => database.close(),
	};
}

export type { AuthorityProvider };
