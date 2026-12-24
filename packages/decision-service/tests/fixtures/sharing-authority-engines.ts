// Real PostgreSQL (PGlite, or a server through pg and postgres.js) and SQLite (bun:sqlite)
// databases for the Sharing authority contract:
// the application table and the complete local identity projection table are created here (the
// projection is application-owned; its columns are the ones the Sharing projection adapters
// document), every Sharing table and the policy store come from the REAL Sharing migrations, and
// the contract seed is written into them. The executors are typed against the Sharing packages'
// own executor interfaces, which proves the providers accept them unchanged.

import { Database } from "bun:sqlite";
import { PGlite, type QueryOptions, type Transaction } from "@electric-sql/pglite";
import {
	createPgExecutor,
	type ParameterizedSqlExecutor,
	type SerializablePostgresTransaction,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "@rolebook/sharing-postgres";
import { createPostgresJsExecutor } from "@rolebook/sharing-postgres/postgres-js";
import type {
	ParameterizedSqliteExecutor,
	SqlValue as SqliteValue,
} from "@rolebook/sharing-sqlite";
import { Pool } from "pg";
import postgres from "postgres";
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
import { postgresTestUrl } from "./postgres-gate.js";
import {
	ATTRIBUTE_COLUMNS,
	type ContractSource,
	ENROLLED,
	expiryMs,
	LIVE_GENERATION,
	MEMBER_ROLES,
	NESTED,
	OWNERSHIP_ROLE,
	POLICY_DIGEST,
	POLICY_TEXT,
	SEEDED_TENANTS,
	scopeBindings,
} from "./sharing-authority-contract.js";
import { realSharingSchema } from "./sharing-authority-migrations.js";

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
	tables: {
		readonly project: string;
		readonly projection: string;
		/** The control table names up to their suffix. */
		readonly control: string;
		readonly profileId: string;
	},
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
		sql: `INSERT INTO ${tables.control}tenant_writer_barrier (tenant_id, revision, enrollment_lifecycle) VALUES (${placeholders(3)})`,
		values: [ENROLLED.tenantId, 0, 1],
	});
	// The nested tenant's team graph, as activating it and linking its one edge leave it. Neither
	// writes an admission row or an enrollment mark.
	const digest = `sha256:${"a".repeat(64)}`;
	const { child, parent } = NESTED.edge;
	rows.push({
		sql: `INSERT INTO ${tables.control}group_graph (tenant_id, profile_id, team_type, state, lifecycle_generation, lock_token, structural_allocator, bootstrap_descriptor, bootstrap_type, bootstrap_id, bootstrap_incarnation, policy_store_id, control_binding_id, normal_binding_id, control_configuration, identity_stability) VALUES (${placeholders(16)})`,
		values: [
			NESTED.tenantId,
			tables.profileId,
			"team",
			"active",
			"1",
			"1",
			"2",
			digest,
			"tenant_admin",
			"admin",
			"1",
			"store",
			"control",
			"normal",
			digest,
			"ids_never_reused",
		],
	});
	for (const [id, down] of [
		[child, 0],
		[parent, 1],
	])
		rows.push({
			sql: `INSERT INTO ${tables.control}group_node (tenant_id, group_type, group_id, down, parent_set_revision) VALUES (${placeholders(5)})`,
			values: [NESTED.tenantId, "team", id, down, "1"],
		});
	rows.push({
		sql: `INSERT INTO ${tables.control}group_edge (tenant_id, child_type, child_id, parent_type, parent_id, child_down) VALUES (${placeholders(6)})`,
		values: [NESTED.tenantId, "team", child, "team", parent, 0],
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

// --- PostgreSQL -----------------------------------------------------------------------------

/** How the provider's statements reach PostgreSQL. The first two need no server. */
export type PostgresDriver =
	| "PGlite"
	| "PGlite with postgres.js serializers"
	| "pg"
	| "postgres.js";

/**
 * The installed postgres.js serializers by type OID. The driver picks one by the type PostgreSQL
 * describes for a parameter, and so does PGlite with these in its query options. The client is
 * never queried, so it never connects.
 */
export const postgresJsSerializers = postgres({ max: 1 }).options.serializers as NonNullable<
	QueryOptions["serializers"]
>;

function pgQueryExecutor(
	queryable: Pick<PGlite, "query"> | Pick<Transaction, "query">,
	transaction: ParameterizedSqlExecutor["transaction"],
	options: QueryOptions,
): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			sql: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			const result = await queryable.query<TRow>(sql, [...values], options);
			return { rows: result.rows, rowCount: result.rows.length };
		},
		transaction,
	};
}

/** A ParameterizedSqlExecutor over PGlite: every transaction is SERIALIZABLE, never nested. */
export function pgliteExecutor(
	database: PGlite,
	options: QueryOptions = {},
): ParameterizedSqlExecutor {
	const nested: ParameterizedSqlExecutor["transaction"] = async () => {
		throw new Error("nested transactions are not supported");
	};
	const transaction: ParameterizedSqlExecutor["transaction"] = async (_options, operation) =>
		database.transaction(async (current) => {
			await current.exec("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
			return operation(
				pgQueryExecutor(current, nested, options) as SerializablePostgresTransaction,
			);
		});
	return pgQueryExecutor(database, transaction, options);
}

/** An open PostgreSQL database and the executor under test. */
interface PostgresConnection {
	/** Holds the application tables; the session's `search_path` finds the Sharing tables. */
	readonly schema: string;
	readonly executor: ParameterizedSqlExecutor;
	/** The same kind of executor over a connection that was closed. */
	readonly closed: ParameterizedSqlExecutor;
	/** Runs one statement outside the executor under test. */
	query(sql: string, values: readonly unknown[]): Promise<readonly SqlRow[]>;
	/** Runs literal SQL, possibly several statements. */
	script(sql: string): Promise<unknown>;
	close(): Promise<void>;
}

async function connectPglite(options: QueryOptions): Promise<PostgresConnection> {
	const database = new PGlite();
	const closed = new PGlite();
	await closed.close();
	await database.exec("CREATE SCHEMA app");
	return {
		schema: "app",
		executor: pgliteExecutor(database, options),
		closed: pgliteExecutor(closed, options),
		query: async (sql, values) => (await database.query<SqlRow>(sql, [...values])).rows,
		script: (sql) => database.exec(sql),
		close: () => database.close(),
	};
}

/** A private schema on the test server, dropped on close. Seeding always goes through `pg`. */
async function connectServer(driver: "pg" | "postgres.js"): Promise<PostgresConnection> {
	if (postgresTestUrl === undefined) throw new Error("a PostgreSQL test URL is required");
	const connectionString = postgresTestUrl;
	const schema = `rb_ds_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
	const openPool = () =>
		new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` });
	const openClient = () =>
		postgres(connectionString, { max: 2, connection: { search_path: schema } });
	const pool = openPool();
	await pool.query(`CREATE SCHEMA ${schema}`);
	const connection = {
		schema,
		query: async (sql: string, values: readonly unknown[]) =>
			(await pool.query<SqlRow>(sql, [...values])).rows,
		script: (sql: string) => pool.query(sql),
	};
	const drop = async () => {
		await pool.query(`DROP SCHEMA ${schema} CASCADE`);
		await pool.end();
	};
	if (driver === "pg") {
		const closed = openPool();
		await closed.end();
		return {
			...connection,
			executor: createPgExecutor(pool),
			closed: createPgExecutor(closed),
			close: drop,
		};
	}
	const client = openClient();
	const closed = openClient();
	await closed.end();
	return {
		...connection,
		executor: createPostgresJsExecutor(client),
		closed: createPostgresJsExecutor(closed),
		async close() {
			await client.end();
			await drop();
		},
	};
}

function connect(driver: PostgresDriver): Promise<PostgresConnection> {
	if (driver === "PGlite") return connectPglite({});
	if (driver === "PGlite with postgres.js serializers")
		return connectPglite({ serializers: postgresJsSerializers });
	return connectServer(driver);
}

/** A hierarchy control prefix whose tables no migration created. */
const UNMIGRATED_CONTROL = { hierarchyControl: { prefix: "rolebook_unmigrated" } } as const;

export function postgresOptions(
	executor: ParameterizedSqlExecutor,
	schema: string,
	patch: Partial<SharingAuthorityResource> = {},
): PostgresSharingAuthorityOptions {
	return {
		executor,
		scopeBindings: scopeBindings("postgres"),
		resources: { project: { ...RESOURCE, table: [schema, "project"], ...patch } },
		identityProjection: { table: [schema, "identity_projection"], groupSubjectTypes: ["team"] },
	};
}

export interface PostgresDatabase extends EngineDatabase {
	/** The schema of the application tables. */
	readonly schema: string;
	/** Runs one statement outside the executor under test and returns its rows. */
	query(sql: string, values?: readonly unknown[]): Promise<readonly SqlRow[]>;
}

export async function openPostgres(driver: PostgresDriver = "PGlite"): Promise<PostgresDatabase> {
	const { schema, executor, closed, query, script, close } = await connect(driver);
	await script(`CREATE TABLE ${schema}.project (
  tenant_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  title text NOT NULL,
  archived boolean NOT NULL,
  priority integer NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE ${schema}.identity_projection (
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
	const { migrations, profileId } = realSharingSchema("postgres", schema);
	for (const sql of migrations) await script(sql);
	const exec = async (sql: string, values: readonly unknown[] = []) => {
		await query(sql, values);
	};
	const placeholders = (count: number) =>
		Array.from({ length: count }, (_, index) => `$${index + 1}`).join(", ");
	for (const row of seedRows(
		placeholders,
		{
			project: `${schema}.project`,
			projection: `${schema}.identity_projection`,
			control: `${schema}.rolebook_control_`,
			profileId,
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
	return {
		engine: "postgres",
		schema,
		provider: createPostgresSharingAuthorityProvider(postgresOptions(executor, schema)),
		offline: createPostgresSharingAuthorityProvider(postgresOptions(closed, schema)),
		uncontrolled: createPostgresSharingAuthorityProvider(
			postgresOptions(executor, schema, UNMIGRATED_CONTROL),
		),
		async dbNowMs() {
			const rows = await query(
				"SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now_ms",
				[],
			);
			return (rows[0] as { now_ms: number }).now_ms;
		},
		query: (sql, values = []) => query(sql, values),
		exec,
		activate,
		rewritten: (rewrite) =>
			createPostgresSharingAuthorityProvider(postgresOptions(rewriting(executor, rewrite), schema)),
		close,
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
	const { migrations, profileId } = realSharingSchema("sqlite");
	for (const sql of migrations) database.exec(sql);
	const exec = async (sql: string, values: readonly unknown[] = []) => {
		database.query(sql).run(...(values as never[]));
	};
	const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");
	for (const row of seedRows(
		placeholders,
		{
			project: "project",
			projection: "identity_projection",
			control: "rolebook_control_",
			profileId,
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
