import { canonicalPolicyJson, definePolicy, trustedResource } from "@rolebook/core";
import { policyDigest } from "@rolebook/sharing";
/** Real-PostgreSQL harness for the R6 hierarchy barrier/admission/relation suites. */
import { hierarchyTypeGraph } from "@rolebook/sharing/internal/transaction-runtime";
import { Pool } from "pg";
import {
	createPostgresBootstrapIntegrity,
	type PostgresBootstrapIntegrity,
} from "../src/hierarchy-bootstrap.js";
import {
	HIERARCHY_CONTROL_PREFIX,
	type HierarchyControlProfile,
	type HierarchyControlTableNames,
	hierarchyControlTables,
} from "../src/hierarchy-store.js";
import {
	asSerializablePostgresTransaction,
	createPostgresMembershipEligibilityFence,
	createPolicyStoreMigrations,
	createPostgresPolicyStore,
	createResourceSharingMigrations,
	type ParameterizedSqlExecutor,
	type SqlResult,
	type SqlRow,
	type SqlValue,
} from "../src/index.js";
import { createPgExecutor } from "../src/pg-executor.js";
import {
	createPolicyCatalogRegistrationMigrations,
	type QualifiedPolicyStoreConfig,
} from "../src/policy-catalog.js";
import { postgresTestUrl } from "./postgres-gate.js";

type RawSqlResult = readonly SqlRow[] & { readonly count?: unknown };

export interface BunSql {
	unsafe(query: string, values?: readonly SqlValue[]): Promise<RawSqlResult>;
	begin<T>(operation: (transaction: BunSql) => Promise<T>): Promise<T>;
	close(): Promise<void> | void;
}

export function sqlIdentifier(identifier: string): string {
	if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error("Unsafe test identifier");
	return `"${identifier}"`;
}

/** A possibly schema-qualified dotted name ("schema.table"), each part validated and quoted. */
export function qualifiedIdentifier(name: string): string {
	return name.split(".").map(sqlIdentifier).join(".");
}

function rowCount(rows: RawSqlResult): number {
	return typeof rows.count === "number" ? rows.count : rows.length;
}

/**
 * Bun.SQL reports the SQLSTATE as `errno` and a driver-level `code`; node-postgres reports the
 * SQLSTATE as `code`. Re-raise in the node-postgres shape so the adapter's retry classifier sees
 * 40001/40P01 exactly as it does in production.
 */
class SqlStateError extends Error {
	constructor(
		readonly code: string,
		cause: unknown,
	) {
		super((cause as Error).message, { cause });
		this.name = "SqlStateError";
	}
}

/**
 * Each fixture connection is paired with a one-connection `pg` pool behind the production
 * `createPgExecutor`, so every adapter, store and race in these suites runs on the supported
 * driver boundary (node-postgres SQLSTATE in `code`, verified SERIALIZABLE, rollback handling).
 * Bun.SQL is used only for setup, observation and the explicit READ COMMITTED refusal case.
 */
const production = new WeakMap<
	BunSql,
	{ readonly pool: Pool; readonly executor: ParameterizedSqlExecutor }
>();

export function executorFor(sql: BunSql): ParameterizedSqlExecutor {
	const registered = production.get(sql);
	if (registered) return registered.executor;
	return bunShimExecutor(sql);
}

/** The Bun.SQL shim, only for transactions the test opens itself (isolation refusal case). */
export function bunShimExecutor(sql: BunSql): ParameterizedSqlExecutor {
	return {
		async query<TRow extends SqlRow = SqlRow>(
			query: string,
			values: readonly SqlValue[] = [],
		): Promise<SqlResult<TRow>> {
			try {
				const rows = (await sql.unsafe(query, values)) as RawSqlResult & readonly TRow[];
				return { rows, rowCount: rowCount(rows) };
			} catch (error) {
				const state = (error as { errno?: unknown }).errno;
				if (typeof state === "string" && /^[0-9A-Z]{5}$/.test(state))
					throw new SqlStateError(state, error);
				throw error;
			}
		},
		async transaction(_options, operation) {
			return sql.begin(async (transaction) => {
				await transaction.unsafe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
				return operation(asSerializablePostgresTransaction(bunShimExecutor(transaction)));
			});
		},
	};
}

/** Wait until backend `pid` is blocked on a heavyweight lock. */
export async function waitForLockWait(
	observer: BunSql,
	pid: number,
	timeoutMs = 5_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const rows = await observer.unsafe(
			"SELECT wait_event_type = 'Lock' AS blocked FROM pg_stat_activity WHERE pid = $1",
			[pid],
		);
		if (rows[0]?.blocked === true) return;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for backend ${pid} to block`);
		await Bun.sleep(10);
	}
}

/** The backend pid of the session `executorFor(sql)` runs on (the paired one-connection pool). */
export async function backendPid(sql: BunSql): Promise<number> {
	const registered = production.get(sql);
	if (registered) {
		const result = await registered.pool.query("SELECT pg_backend_pid() AS pid");
		return Number(result.rows[0]?.pid);
	}
	const rows = await sql.unsafe("SELECT pg_backend_pid() AS pid");
	return Number(rows[0]?.pid);
}

export const RESOURCE_TYPE = "document";
/** The control prefix every fixture's profile uses (its schema is the fixture's own schema). */
export const TABLE_PREFIX = HIERARCHY_CONTROL_PREFIX;

let activeTables: HierarchyControlTableNames | undefined;
/**
 * The most recently created fixture's qualified control tables. Suites in one file run one test at
 * a time and each creates its fixture before touching control tables, so this always names the
 * current fixture's profile; reading it before any fixture exists throws.
 */
export const fixtureTables: HierarchyControlTableNames = new Proxy(
	{} as HierarchyControlTableNames,
	{
		get(_target, key) {
			if (!activeTables) throw new Error("No hierarchy fixture has been created yet");
			return Reflect.get(activeTables, key);
		},
	},
);

/** The compatible baseline policy: its graph IS `graph` (derived below, equal by construction). */
export const baselinePolicy = definePolicy({
	version: "1",
	resources: {
		tenant_admin: { actions: ["root_create", "enroll"] },
		folder: { actions: ["read", "create_child"], recursive: true },
		document: { parent: "folder", actions: ["read"] },
	},
	roles: {
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
});

export const graph = hierarchyTypeGraph(baselinePolicy.resources);

/**
 * C0-3 (store-proof classification): save and activate the compatible baseline in the
 * fixture's qualified policy store BEFORE enrollment (default: `baselinePolicy`, whose graph is
 * `graph`; a suite with its own graph passes its own policy), so the owning store helpers' pre-walk proof
 * finds a current policy whose identity and graph match the admission. Idempotent per fixture
 * (an already-active baseline is returned unchanged). Returns the persisted active pointer.
 */
export async function activateBaselinePolicy(
	executor: ParameterizedSqlExecutor,
	policyStore: QualifiedPolicyStoreConfig,
	policy: ReturnType<typeof definePolicy> = baselinePolicy,
) {
	const store = createPostgresPolicyStore({
		executor,
		schema: policyStore.schema,
		tablePrefix: policyStore.tablePrefix,
	});
	const digest = policyDigest(policy);
	const current = await store.readActivePointer();
	if (current.digest === digest) return current;
	const at = new Date();
	const actor = { type: "user", id: "op" };
	await store.saveVersion({
		version: { digest, document: canonicalPolicyJson(policy), createdAt: at, createdBy: actor },
		audit: {
			id: crypto.randomUUID(),
			action: "policy.version_saved",
			digest,
			actor,
			occurredAt: at,
		},
	});
	const activated = await store.activate({
		digest,
		expectedGeneration: current.generation,
		activatedAt: at,
		activatedBy: actor,
		audit: { id: crypto.randomUUID(), action: "policy.activated", digest, actor, occurredAt: at },
	});
	if ((activated as { status?: string }).status !== "activated")
		throw new Error(`baseline policy not activated: ${JSON.stringify(activated)}`);
	const active = await store.readActivePointer();
	if (active.digest !== digest) throw new Error("baseline policy is not the active pointer");
	return active;
}

export const enrollment = (tenantId: string) => ({
	tenantId,
	authorityEpoch: "epoch-1",
	configurationGeneration: "config-1",
	policyGeneration: "0",
	tenantRolesRevision: "0",
	enrolledTypes: ["document", "folder"],
	bootstrap: { type: "tenant_admin", id: "admin", incarnation: "admin-1" },
});

export interface HierarchyFixture {
	readonly schema: string;
	/** Connections, each its own PostgreSQL session (max: 1). */
	readonly connections: readonly BunSql[];
	readonly observer: BunSql;
	readonly resource: Parameters<typeof createResourceSharingMigrations>[0];
	/** A second registered family (`folder`), bound to the same profile. */
	readonly folderResource: Parameters<typeof createResourceSharingMigrations>[0];
	readonly profile: HierarchyControlProfile;
	/** The fixture profile's schema-qualified control tables. */
	readonly tables: HierarchyControlTableNames;
	/** The fixture's explicit qualified policy store (default prefix in the fixture schema). */
	readonly policyStore: QualifiedPolicyStoreConfig;
	readonly lockEligibleSubjects: ReturnType<typeof createPostgresMembershipEligibilityFence>;
	/**
	 * The fixture profile's REAL first-party bootstrap integrity provider over the ordinary
	 * application table `tenant_admin` (supplement §1). Not a test double.
	 */
	readonly bootstrap: PostgresBootstrapIntegrity;
	/** Insert the application-owned bootstrap authority row (`admin`) for a tenant. */
	seedBootstrap(tenantId: string, incarnation?: string): Promise<void>;
	close(): Promise<void>;
}

/**
 * A fresh schema with an application `project` table, a member table for eligibility, the sharing
 * migrations for one resource type and the hierarchy control migrations. Every connection's
 * search_path is that schema.
 */
export async function createHierarchyFixture(
	connectionCount = 3,
	options: {
		readonly withoutHierarchyControl?: boolean;
		/** Skip the policy store migrations and catalog registration (v3) for this fixture. */
		readonly withoutPolicyCatalog?: boolean;
		/**
		 * Unqualified resource tables (resolved through the connections' search_path) with an explicit
		 * `hierarchyControl` profile in the fixture schema, as named queries require.
		 */
		readonly unqualifiedTables?: boolean;
		readonly uuidDocuments?: boolean;
	} = {},
): Promise<HierarchyFixture> {
	if (!postgresTestUrl) throw new Error("PostgreSQL URL required");
	const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
	const schema = `rb_hier_${suffix}`;
	const connections = Array.from(
		{ length: connectionCount },
		() => new Bun.SQL({ url: postgresTestUrl, max: 1 }) as unknown as BunSql,
	);
	const observer = new Bun.SQL({ url: postgresTestUrl, max: 1 }) as unknown as BunSql;
	const [primary] = connections;
	if (!primary) throw new Error("No connection");
	await primary.unsafe(`CREATE SCHEMA ${sqlIdentifier(schema)}`);
	for (const connection of connections)
		await connection.unsafe(`SET search_path TO ${sqlIdentifier(schema)}, pg_catalog`);
	await primary.unsafe(`CREATE TABLE project (
  workspace_id text NOT NULL,
  id ${options.uuidDocuments ? "uuid" : "text"} NOT NULL,
  version text NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`);
	await primary.unsafe(`CREATE TABLE tenant_admin (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  incarnation text NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`);
	await primary.unsafe(`CREATE TABLE member (
  organization_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (organization_id, user_id)
)`);
	const resource = {
		resourceType: RESOURCE_TYPE,
		...(options.uuidDocuments && { resourceSqlType: "uuid" as const }),
		...(options.unqualifiedTables
			? { table: ["project"] as const, hierarchyControl: { schema } }
			: { table: [schema, "project"] as const }),
		sharingTablePrefix: `rbs_${suffix}`,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: RESOURCE_TYPE, id: String(row.id) }, [], {}),
	} as const;
	await primary.unsafe(`CREATE TABLE folder (
  workspace_id text NOT NULL,
  id text NOT NULL,
  version text NOT NULL,
  PRIMARY KEY (workspace_id, id)
)`);
	const folderResource = {
		resourceType: "folder",
		...(options.unqualifiedTables
			? { table: ["folder"] as const, hierarchyControl: { schema } }
			: { table: [schema, "folder"] as const }),
		sharingTablePrefix: `rbf_${suffix}`,
		tenantColumn: "workspace_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "folder", id: String(row.id) }, [], {}),
	} as const;
	// The resource migrations alone install and bind the hierarchy control profile (the resource
	// tables are schema-qualified, so the profile is that schema with the default prefix).
	for (const descriptor of [resource, folderResource])
		for (const migration of createResourceSharingMigrations(descriptor)) {
			if (options.withoutHierarchyControl && migration.name.includes("hierarchy-control")) continue;
			await primary.unsafe(migration.sql);
		}
	const profile = { schema, prefix: HIERARCHY_CONTROL_PREFIX } as const;
	activeTables = hierarchyControlTables(profile);
	const policyStore = Object.freeze({ schema, tablePrefix: "rolebook" });
	if (!options.withoutHierarchyControl && !options.withoutPolicyCatalog) {
		// v3: the policy header/catalog beside the policy relations, then registration of every
		// family bound to the fixture profile, before any enrollment.
		for (const migration of createPolicyStoreMigrations()) await primary.unsafe(migration.sql);
		for (const migration of createPolicyCatalogRegistrationMigrations({
			policyStore,
			profiles: [profile],
		}))
			await primary.unsafe(migration.sql);
	}
	const lockEligibleSubjects = createPostgresMembershipEligibilityFence({
		table: [schema, "member"],
		tenantColumn: "organization_id",
		subjectIdColumn: "user_id",
	});
	const pools = connections.map((connection) => {
		// One idle-stable connection per pool, so its backend pid identifies the session under test.
		const pool = new Pool({
			connectionString: postgresTestUrl,
			max: 1,
			idleTimeoutMillis: 0,
			connectionTimeoutMillis: 5_000,
			options: `-c search_path=${schema},pg_catalog`,
		});
		production.set(connection, { pool, executor: createPgExecutor(pool) });
		return pool;
	});
	return {
		schema,
		connections,
		observer,
		resource,
		folderResource,
		profile,
		tables: hierarchyControlTables(profile),
		policyStore,
		lockEligibleSubjects,
		bootstrap: createPostgresBootstrapIntegrity({
			profile,
			policyStore,
			descriptor: {
				resourceType: "tenant_admin",
				schema,
				table: "tenant_admin",
				tenantColumn: "workspace_id",
				idColumn: "id",
				versionColumn: "version",
				incarnationColumn: "incarnation",
			},
		}),
		async seedBootstrap(tenantId, incarnation = "admin-1") {
			await primary.unsafe(
				`INSERT INTO tenant_admin (workspace_id, id, version, incarnation) VALUES ($1, 'admin', 'v1', $2)
ON CONFLICT (workspace_id, id) DO UPDATE SET incarnation = EXCLUDED.incarnation`,
				[tenantId, incarnation],
			);
		},
		async close() {
			await Promise.all(pools.map((pool) => pool.end()));
			await primary.unsafe(`DROP SCHEMA IF EXISTS ${sqlIdentifier(schema)} CASCADE`);
			await Promise.all([...connections, observer].map((connection) => connection.close()));
		},
	};
}

export function deferred<T = void>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** A SQLSTATE anywhere in the cause chain. */
export function sqlState(error: unknown): string | undefined {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
		const { code, errno, cause } = current as { code?: unknown; errno?: unknown; cause?: unknown };
		if (typeof errno === "string" && /^[0-9A-Z]{5}$/.test(errno)) return errno;
		if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
		current = cause;
	}
	return undefined;
}
