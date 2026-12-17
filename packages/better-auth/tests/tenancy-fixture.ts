/**
 * The tenancy world fixture (Freeze B): a real bound kit over a real database, with real offline
 * enrollment, seeds, an independent writer and observer, and teardown.
 *
 * SQLite: a canonical temporary WAL file with the reconciler's required settings, the Better Auth
 * raw connection and the kit's own worker connections. PostgreSQL: a scratch database through the
 * restricted contract role (gated on `ROLEBOOK_POSTGRES_TEST_URL`). Both worlds enroll through the
 * kit's own operator and then arm it offline, as the operator would: the reconciliation plan arms
 * inside one owned transaction against an enrollment witness, and the pinned seal is handed to
 * `BoundOperator.arm` before any Sharing state exists. Coordination is by awaited statements,
 * never sleeps.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ResourceRef, trustedResource } from "@rolebook/core";
import type { TenantSharing } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";
import { captureBinding } from "../src/membership-binding-config.js";
import type { Row } from "../src/membership-evidence.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { planReconciliation } from "../src/membership-reconciliation-plan.js";
import { enrollmentWitness } from "../src/membership-reconciliation.js";
import type {
	Admission,
	BoundOperator,
	ReconciliationMandate,
	ReconciliationSeal,
	Selection,
} from "../src/tenancy-contract.js";
import { admit, boundOperator, tenantForAdmission } from "../src/tenancy-kit.js";
import { captureTenancyOptions } from "../src/tenancy-options.js";
import {
	type BoundKit,
	buildTenancyKit,
	type TenancyRuntimeSeams,
} from "../src/tenancy-runtime.js";

export type WorldMode = "single" | "membership-table";
export const TENANT = "acme";
export const OTHER_TENANT = "globex";
export const LEDGER = {
	deployment: "rb_deployment",
	families: "rb_family",
	bindings: "rb_binding",
};
export const USERS = Object.freeze({
	owner: "u-owner",
	member: "u-member",
	outsider: "u-outsider",
	recipient: "u-recipient",
	second: "u-second",
});
export const SETTINGS =
	"PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL";

/** A deterministic generated listing key (`generateListingCursorKey()`'s checked text form). */
export function listingKey(seed: number): string {
	const bytes = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 7 + seed) & 0xff));
	const check = new Bun.CryptoHasher("sha256").update(bytes).digest("base64url").slice(0, 6);
	return `rbk1_${bytes.toString("base64url")}${check}`;
}

export const invitationTokens = Object.freeze({
	issue: () => {
		const secret = crypto.randomUUID();
		return { secret, digest: `d:${secret}` };
	},
	digest: (secret: string) => `d:${secret}`,
});

export function rawPolicy() {
	return {
		version: "1",
		resources: { document: { actions: ["read", "write", "manage", "own"] } },
		roles: {
			viewer: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
			editor: {
				scope: "document",
				rules: [
					{ effect: "allow", permission: "document:read" },
					{ effect: "allow", permission: "document:write" },
				],
			},
			manager: {
				scope: "document",
				rules: [
					{ effect: "allow", permission: "document:read" },
					{ effect: "allow", permission: "document:manage" },
				],
			},
			owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
		},
	};
}

export function resourceConfiguration() {
	return {
		memberRoles: { viewer: "viewer", editor: "editor", manager: "manager" },
		ownershipRole: "owner",
		actions: { read: "document:read", write: "document:write" },
		management: {
			members: "document:manage",
			invitations: "document:manage",
			ownership: "document:manage",
			inspect: "document:manage",
		},
		allowLeave: true,
	};
}

export function sqliteDescriptor() {
	return {
		resourceType: "document",
		table: "documents",
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: "document",
		resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
			trustedResource({ type: "document", id: String(row.id) }, []),
	};
}

export function tenancyOf(mode: WorldMode) {
	return mode === "single"
		? {
				mode,
				tenantId: TENANT,
				user: { incarnation: "incarnation", eligibility: { column: "active", equals: true } },
			}
		: {
				mode,
				membership: {
					table: "membership",
					tenant: "tenant_id",
					subject: "user_id",
					tenure: "tenure",
					eligibility: { column: "status", equals: "active" },
				},
			};
}

/** The bound SQLite options of one world over `database`. */
export function sqliteOptions(
	database: Database,
	mode: WorldMode,
	extra: Record<string, unknown> = {},
) {
	return {
		storage: { dialect: "sqlite", database, maxConnections: 2 },
		definition: { policy: rawPolicy(), resources: { document: resourceConfiguration() } },
		descriptors: { document: sqliteDescriptor() },
		invitationTokens,
		listingCursorKey: listingKey(3),
		sharingOptions: { mutationRetries: 2, mutationBackoffMs: () => 0 },
		tenancy: tenancyOf(mode),
		deploymentId: "deployment-1",
		ledger: { ...LEDGER },
		catalog: {},
		...extra,
	};
}

const SQLITE_SCHEMA = {
	user: `CREATE TABLE "user"(id TEXT NOT NULL PRIMARY KEY, email TEXT NOT NULL, emailVerified INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL DEFAULT '', incarnation TEXT, active INTEGER)`,
	membership:
		"CREATE TABLE membership(tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, status TEXT, UNIQUE(user_id, tenant_id))",
	documents:
		"CREATE TABLE documents(tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(tenant_id, id))",
};
const PG_SCHEMA = {
	user: `CREATE TABLE auth."user"(id text PRIMARY KEY, email text NOT NULL, "emailVerified" boolean NOT NULL DEFAULT false, name text NOT NULL DEFAULT '', incarnation text, active boolean)`,
	membership:
		"CREATE TABLE org.membership(tenant_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE(user_id, tenant_id))",
	documents:
		"CREATE TABLE app.documents(tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY(tenant_id, id))",
};

/** The application schema of one mode: a membership relation only where the mode reads one. */
export function schemaOf(mode: WorldMode, dialect: "sqlite" | "postgres" = "sqlite"): string {
	const ddl = dialect === "sqlite" ? SQLITE_SCHEMA : PG_SCHEMA;
	return [ddl.user, ...(mode === "membership-table" ? [ddl.membership] : []), ddl.documents].join(
		";",
	);
}

/** The bound PostgreSQL options of one world over `pool`. */
export function pgOptions(
	pool: unknown,
	executor: unknown,
	mode: WorldMode = "single",
	extra: Record<string, unknown> = {},
) {
	return {
		storage: { dialect: "postgres", pool, executor },
		betterAuthTables: { schema: "auth", user: "user" },
		definition: { policy: rawPolicy(), resources: { document: resourceConfiguration() } },
		descriptors: {
			document: {
				resourceType: "document",
				table: ["app", "documents"],
				tenantColumn: "tenant_id",
				idColumn: "id",
				resourceVersionColumn: "version",
				sharingTablePrefix: "document",
				resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
					trustedResource({ type: "document", id: String(row.id) }, []),
				resourceColumns: ["id", "tenant_id", "version"],
			},
		},
		invitationTokens,
		listingCursorKey: listingKey(1),
		sharingOptions: { mutationRetries: 2, mutationBackoffMs: () => 0 },
		tenancy:
			mode === "single"
				? tenancyOf(mode)
				: {
						mode,
						membership: {
							schema: "org",
							...(tenancyOf(mode) as { membership: object }).membership,
						},
					},
		deploymentId: "deployment-1",
		ledger: { ...LEDGER, schema: "ledger" },
		catalog: { sharingSchema: "rolebook" },
		...extra,
	};
}

/** The reconciliation epoch every world arms under. */
export const EPOCH = "epoch-1";

/**
 * A reconciliation mandate: by default the removal of `subjectId` from `acme` at generation one,
 * issued for the member as the operator's acting user.
 */
export function mandate(
	extra: Partial<ReconciliationMandate> & Pick<ReconciliationMandate, "subjectId">,
): ReconciliationMandate {
	return {
		tenantId: TENANT,
		operationId: "op",
		expectedGeneration: 1n,
		intent: "remove",
		nextM: null,
		nextU: null,
		actor: USERS.owner,
		actorGeneration: 1n,
		oldM: null,
		oldU: null,
		permanent: true,
		proof: "event",
		sessionsInvalidated: true,
		...extra,
	};
}

/** The independent writer: changes Better Auth and membership rows behind the kit's back. */
export interface IndependentWriter {
	suspend(user: string, tenant?: string): Promise<void>;
	reinstate(user: string, tenant?: string): Promise<void>;
	rejoin(user: string, tenant: string, tenure: string): Promise<void>;
	setIncarnation(user: string, incarnation: string): Promise<void>;
	removeMembership(user: string, tenant: string): Promise<void>;
	addMembership(user: string, tenant: string, tenure: string): Promise<void>;
	addUser(user: string): Promise<void>;
	deleteUser(user: string): Promise<void>;
	breakLedger(): Promise<void>;
}

/** Qualified relation names of one world. */
export interface WorldTables {
	readonly user: string;
	readonly membership: string;
	readonly documents: string;
	readonly bindings: string;
	/** The reconciliation relation prefix (`<prefix>action`, `<prefix>history`, ...). */
	readonly rec: string;
}

export interface TenancyWorld {
	readonly dialect: "sqlite" | "postgres";
	readonly mode: WorldMode;
	readonly kit: BoundKit;
	readonly deploymentId: string;
	readonly tenants: readonly string[];
	readonly users: typeof USERS;
	/** `sqlite_version()` or `SHOW server_version`, as the world's own connection reports it. */
	readonly engineVersion: string;
	/** The captured database (the raw SQLite connection or the PostgreSQL pool). */
	readonly connection: unknown;
	readonly tables: WorldTables;
	readonly operator: BoundOperator;
	/** Arm the kit offline (a world built with `armed: false` arms here). */
	arm(): Promise<ReconciliationSeal>;
	admit(actor: string, selection?: Selection): Promise<Admission>;
	sharing(actor: string, tenant?: string): Promise<TenantSharing<never>>;
	createDocument(id: string, owner?: string, tenant?: string): Promise<ResourceRef>;
	writer: IndependentWriter;
	/** One statement on an independent connection; `?` placeholders on both engines. */
	query(sql: string, values?: readonly unknown[]): Promise<Row[]>;
}

/** @deprecated The dialect-neutral world; kept as an alias for SQLite-only call sites. */
export type SqliteWorld = TenancyWorld;

export interface WorldInput {
	readonly mode: WorldMode;
	readonly seams?: TenancyRuntimeSeams;
	readonly options?: Record<string, unknown>;
	/** Arm before `run` (default true). */
	readonly armed?: boolean;
	/**
	 * Create the user table, with `session`, `account` and `verification`, through Better Auth's own
	 * unmodified migrations instead of the fixture's minimal user table.
	 */
	readonly betterAuth?: boolean;
	/** Extra application DDL after the application schema, before the kit is built. */
	readonly prelude?: string;
	/** PostgreSQL: the schema of Better Auth's tables (default `auth`). */
	readonly authSchema?: string;
	/** PostgreSQL: the kit's pool over the scratch database (default: `search_path` in `options`). */
	readonly pool?: (url: string) => pg.Pool;
	/** PostgreSQL: runs on the scratch database's URL before the kit's pool exists. */
	readonly setup?: (url: string) => Promise<void>;
	/** Runs after the seeds, immediately before enrollment, on the world's own connection. */
	readonly beforeEnroll?: (query: Engine["query"]) => Promise<void>;
}

/** Better Auth's user fields the worlds bind: the incarnation and the eligibility column. */
const BETTER_AUTH_FIELDS = {
	user: {
		additionalFields: {
			incarnation: { type: "string", required: false },
			active: { type: "boolean", required: false },
		},
	},
} as const;

/** Run Better Auth's own migrations for its core tables over `database`. */
export async function betterAuthMigrations(database: unknown): Promise<void> {
	await (await getMigrations({ database, ...BETTER_AUTH_FIELDS } as never)).runMigrations();
}

/** The selection a world uses by default for `tenant`. */
export function selectionFor(mode: WorldMode, tenant: string): Selection {
	return mode === "single" ? { kind: "session" } : { kind: "route", tenantId: tenant };
}

interface Engine {
	readonly dialect: "sqlite" | "postgres";
	readonly tables: WorldTables;
	readonly connection: unknown;
	readonly options: Record<string, unknown>;
	query(sql: string, values?: readonly unknown[]): Promise<Row[]>;
	/** Better Auth's own user table: its required columns take values on insert. */
	readonly betterAuth: boolean;
	/** One owned offline transaction, as the operator's independent owner runs it. */
	offline<T>(work: (q: InspectionQuery) => Promise<T>): Promise<T>;
	version(): Promise<string>;
	migrateLedger(): Promise<void>;
}

/**
 * Build one world on `engine`, run `run` with it and close the kit, even on failure. Seeds: in
 * `single` mode every user is an account of `acme`, active except `outsider`; in
 * `membership-table` mode every user holds an active membership of `acme` and the owner also of
 * `globex`, except `outsider`, who holds none. Enrollment is the kit operator's, after the kit's own
 * migrations; arming follows unless `armed: false`.
 */
async function runWorld(
	engine: Engine,
	input: WorldInput,
	run: (world: TenancyWorld) => Promise<void>,
): Promise<void> {
	const { mode } = input;
	const { tables } = engine;
	let kit: BoundKit | undefined;
	try {
		kit = await buildTenancyKit(engine.options, input.seams);
		await kit.migrations.apply();
		await engine.migrateLedger();
		const addUser = (id: string, name: string, active: boolean) =>
			engine.query(
				engine.betterAuth
					? `INSERT INTO ${tables.user}(id, email, name, incarnation, active, "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ${active ? "TRUE" : "FALSE"}, FALSE, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
					: `INSERT INTO ${tables.user}(id, email, name, incarnation, active) VALUES (?, ?, ?, ?, ${active ? "TRUE" : "FALSE"})`,
				[id, `${id}@example.test`, name, `inc-${id}`],
			);
		for (const [name, id] of Object.entries(USERS)) {
			const active = mode === "single" ? name !== "outsider" : true;
			await addUser(id, name, active);
			if (mode === "membership-table" && name !== "outsider") {
				const member = `INSERT INTO ${tables.membership}(tenant_id, user_id, tenure, status) VALUES (?, ?, ?, 'active')`;
				await engine.query(member, [TENANT, id, `tenure-${id}`]);
				if (name === "owner") await engine.query(member, [OTHER_TENANT, id, `tenure-${id}-2`]);
			}
		}
		const built = kit;
		const operator = boundOperator(built);
		await input.beforeEnroll?.((sql, values) => engine.query(sql, values));
		const enrolled = await operator.enroll();
		if (!enrolled.enrolled) throw new Error(`enrollment refused: ${enrolled.reason}`);
		const captured = captureTenancyOptions(engine.options);
		if (captured.mode === "organization") throw new Error("expected a bound arm");
		const binding = captureBinding(captured.verifier.options, captured.verifier.context);
		const arm = async () => {
			// The witness the offline owner pins: the enrolled generation-one tuples.
			const rows = await engine.query(
				`SELECT tenant_id, subject_id, membership_incarnation AS tenure, user_incarnation AS account FROM ${tables.bindings}`,
			);
			const witness = enrollmentWitness(binding, rows);
			const seal = await engine.offline((q) =>
				planReconciliation(binding, EPOCH, { bareUser: engine.dialect === "postgres" }).arm(
					q,
					witness,
				),
			);
			const pinned = { ...seal };
			operator.arm(pinned);
			return pinned;
		};
		if (input.armed !== false) await arm();
		const version = await engine.version();
		const membership = (sql: string, values: readonly unknown[]) =>
			engine.query(sql, values).then(() => undefined);
		const world: TenancyWorld = {
			dialect: engine.dialect,
			mode,
			kit: built,
			deploymentId: "deployment-1",
			tenants: mode === "single" ? [TENANT] : [TENANT, OTHER_TENANT],
			users: USERS,
			engineVersion: version,
			connection: engine.connection,
			tables,
			operator,
			arm,
			admit: (actor, selection) => admit(built, { actor }, selection ?? selectionFor(mode, TENANT)),
			async sharing(actor, tenant = TENANT) {
				const admission = await admit(built, { actor }, selectionFor(mode, tenant));
				if (admission.status !== "ready") throw new Error(`${actor} was not admitted`);
				return tenantForAdmission(built, admission.ticket);
			},
			async createDocument(id, owner = USERS.owner, tenant = TENANT) {
				await engine.query(
					`INSERT INTO ${tables.documents}(tenant_id, id, version) VALUES (?, ?, '1')`,
					[tenant, id],
				);
				const adapter = built.adapters.document as unknown as {
					initializeResource(input: object): Promise<string>;
				};
				const result = await adapter.initializeResource({
					tenantId: tenant,
					resourceId: id,
					actor: { type: "user", id: owner },
					owner: { type: "user", id: owner },
					occurredAt: new Date(),
				});
				if (result !== "applied") throw new Error(`initialize: ${result}`);
				return { type: "document", id };
			},
			writer: {
				suspend: (user, tenant = TENANT) =>
					mode === "single"
						? membership(`UPDATE ${tables.user} SET active = FALSE WHERE id = ?`, [user])
						: membership(
								`UPDATE ${tables.membership} SET status = 'suspended' WHERE user_id = ? AND tenant_id = ?`,
								[user, tenant],
							),
				reinstate: (user, tenant = TENANT) =>
					mode === "single"
						? membership(`UPDATE ${tables.user} SET active = TRUE WHERE id = ?`, [user])
						: membership(
								`UPDATE ${tables.membership} SET status = 'active' WHERE user_id = ? AND tenant_id = ?`,
								[user, tenant],
							),
				rejoin: (user, tenant, tenure) =>
					membership(
						`UPDATE ${tables.membership} SET tenure = ? WHERE user_id = ? AND tenant_id = ?`,
						[tenure, user, tenant],
					),
				setIncarnation: (user, incarnation) =>
					membership(`UPDATE ${tables.user} SET incarnation = ? WHERE id = ?`, [incarnation, user]),
				removeMembership: (user, tenant) =>
					membership(`DELETE FROM ${tables.membership} WHERE user_id = ? AND tenant_id = ?`, [
						user,
						tenant,
					]),
				addMembership: (user, tenant, tenure) =>
					membership(
						`INSERT INTO ${tables.membership}(tenant_id, user_id, tenure, status) VALUES (?, ?, ?, 'active')`,
						[tenant, user, tenure],
					),
				addUser: (user) => addUser(user, user, true).then(() => undefined),
				async deleteUser(user) {
					if (mode === "membership-table")
						await membership(`DELETE FROM ${tables.membership} WHERE user_id = ?`, [user]);
					await membership(`DELETE FROM ${tables.user} WHERE id = ?`, [user]);
				},
				breakLedger: () =>
					membership(
						`UPDATE ${tables.bindings.replace(LEDGER.bindings, LEDGER.deployment)} SET status = 'pending'`,
						[],
					),
			},
			query: (sql, values) => engine.query(sql, values),
		};
		await run(world);
	} finally {
		await kit?.close();
	}
}

/** One SQLite world (see `runWorld`). */
export async function withSqliteWorld(
	input: WorldInput,
	run: (world: TenancyWorld) => Promise<void>,
): Promise<void> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rb-tenancy-")));
	const path = join(dir, "main.db");
	const db = new Database(path);
	db.exec(SETTINGS);
	if (input.betterAuth === true) {
		await betterAuthMigrations(db);
		db.exec(schemaOf(input.mode).split(";").slice(1).join(";"));
	} else db.exec(schemaOf(input.mode));
	if (input.prelude !== undefined) db.exec(input.prelude);
	const all = async (sql: string, values: readonly unknown[] = []) => {
		const statement = db.prepare(sql);
		try {
			return statement.all(...(values as never[])) as Row[];
		} finally {
			statement.finalize();
		}
	};
	try {
		await runWorld(
			{
				dialect: "sqlite",
				tables: {
					user: `"user"`,
					membership: "membership",
					documents: "documents",
					bindings: LEDGER.bindings,
					rec: "main.rblm_rec_",
				},
				connection: db,
				betterAuth: input.betterAuth === true,
				options: sqliteOptions(db, input.mode, input.options),
				query: all,
				async offline(work) {
					await all("BEGIN IMMEDIATE");
					try {
						const value = await work((sql, values) => all(sql, values));
						await all("COMMIT");
						return value;
					} catch (error) {
						await all("ROLLBACK");
						throw error;
					}
				},
				version: async () => String((await all("SELECT sqlite_version() AS v"))[0]?.v),
				migrateLedger: async () => {
					await createMembershipLedgerMigrator({ dialect: "sqlite", ledger: LEDGER }).apply(db);
				},
			},
			input,
			run,
		);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

/** One PostgreSQL world over a scratch database (see `runWorld`); needs a live server. */
export async function withPostgresWorld(
	input: WorldInput,
	run: (world: TenancyWorld) => Promise<void>,
): Promise<void> {
	const { createScratchDatabase } = await import("./pg-setup.js");
	const { dropScratchDatabase } = await import("./membership-reconciliation-fixtures.js");
	const scratch = await createScratchDatabase(`tenancy_${crypto.randomUUID().replaceAll("-", "")}`);
	const auth = input.authSchema ?? "auth";
	try {
		await input.setup?.(scratch.url);
	} catch (error) {
		await dropScratchDatabase(scratch);
		throw error;
	}
	// Sharing's own relations live in the catalog's sharing schema (`rolebook`), first on the path;
	// Better Auth's queries reach its bare user table through `auth`, as the kit checks live.
	const pool =
		input.pool?.(scratch.url) ??
		new pg.Pool({
			connectionString: scratch.url,
			max: 6,
			options: `-c search_path=rolebook,${auth},pg_catalog`,
		});
	const query = async (text: string, values: readonly unknown[] = []) => {
		let index = 0;
		return (
			await pool.query(
				text.replaceAll("?", () => `$${++index}`),
				[...values],
			)
		).rows as Row[];
	};
	try {
		const application = schemaOf(input.mode, "postgres").replace("auth.", `${auth}.`);
		await pool.query(
			`${auth === "public" ? "" : `CREATE SCHEMA ${auth}; `}CREATE SCHEMA app; CREATE SCHEMA org; CREATE SCHEMA ledger; CREATE SCHEMA rolebook; CREATE SCHEMA rolebook_membership`,
		);
		if (input.betterAuth === true) {
			// Better Auth migrates into the first schema of its connection's search_path.
			const migrator = new pg.Pool({
				connectionString: scratch.url,
				max: 1,
				options: `-c search_path=${auth}`,
			});
			try {
				await betterAuthMigrations(migrator);
			} finally {
				await migrator.end();
			}
			await pool.query(application.split(";").slice(1).join(";"));
		} else await pool.query(application);
		if (input.prelude !== undefined) await pool.query(input.prelude);
		await runWorld(
			{
				dialect: "postgres",
				tables: {
					user: `${auth}."user"`,
					membership: "org.membership",
					documents: "app.documents",
					bindings: `ledger.${LEDGER.bindings}`,
					rec: "rolebook_reconciliation.rblm_rec_",
				},
				connection: pool,
				betterAuth: input.betterAuth === true,
				options: pgOptions(pool, createPgExecutor(pool), input.mode, {
					...(auth === "auth" ? {} : { betterAuthTables: { schema: auth, user: "user" } }),
					...input.options,
				}),
				query,
				async offline(work) {
					const client = await pool.connect();
					const q: InspectionQuery = async (sql, values) =>
						(await client.query(sql, [...values])).rows as Row[];
					try {
						await q("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE", []);
						try {
							const value = await work(q);
							await q("COMMIT", []);
							return value;
						} catch (error) {
							await q("ROLLBACK", []);
							throw error;
						}
					} finally {
						client.release();
					}
				},
				version: async () => String((await query("SHOW server_version"))[0]?.server_version),
				migrateLedger: async () => {
					await createMembershipLedgerMigrator({
						dialect: "postgres",
						ledger: { ...LEDGER, schema: "ledger" },
					}).apply(pool as never);
				},
			},
			input,
			run,
		);
	} finally {
		await pool.end();
		await dropScratchDatabase(scratch);
	}
}
