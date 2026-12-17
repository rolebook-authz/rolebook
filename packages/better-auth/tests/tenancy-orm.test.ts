import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DBAdapterInstance } from "better-auth";
import pg from "pg";
import { RolebookConfigurationError } from "../src/errors.js";
import {
	createMembershipEvidenceSource,
	type Dialect,
	type SourceConfiguration,
} from "../src/membership-evidence.js";
import {
	DRIZZLE_LABELS,
	PRISMA_LABELS,
	ormBindingDatabaseKind,
	ormBindingInternals,
	type OrmProbe,
	type OrmProbeQuery,
} from "../src/orm-binding.js";
import { useProofTimeout } from "../src/orm-proof.js";
import { resolveTables } from "../src/tables.js";
import {
	composeTenancyOrmKit,
	type PgBinding,
	type PrivateBinding,
	proveTenancyOrm,
	registerTenancyOrm,
	type SqliteBinding,
	tenancyOrmDatabaseOf,
	tenancyOrmOf,
	type ModelOids,
} from "../src/tenancy-orm.js";
import {
	createScratchDatabase,
	createScratchRole,
	SETUP_URL,
	requireSetupCapabilities,
	SETUP_CAPS,
} from "./pg-setup.js";
import { POSTGRES_URL } from "./pg.js";

const field = <const S extends string>(key: string, column: string, scalar: S) => ({
	key,
	column,
	scalar,
});
const drizzle = { ...DRIZZLE_LABELS, kind: "drizzle" } as const;
const adapter = (): DBAdapterInstance => () => {
	throw new Error("adapter construction is not a proof");
};
const single = { mode: "single", tenantId: "workspace" } as const;
const multi = {
	mode: "membership-table",
	user: { incarnation: "generation", eligibility: { column: "state", equals: "" } },
	membership: {
		table: "access",
		tenant: "workspace_id",
		subject: "user_id",
		tenure: "tenure_id",
		eligibility: { column: "enabled", equals: false },
	},
} as const;

function configuration(dialect: Dialect, pair: boolean): SourceConfiguration {
	const pg = dialect === "postgres";
	return createMembershipEvidenceSource(
		pair
			? { ...multi, membership: { ...multi.membership, ...(pg ? { schema: "work" } : {}) } }
			: single,
		{
			dialect,
			tables: resolveTables({
				...(pg ? { schema: "auth" } : {}),
				user: "profiles",
				fields: { userId: "uid" },
			}),
		},
	).configuration;
}

function userFields(pair: boolean, scalar: "text" | "uuid" = "text") {
	return {
		id: field("id", "uid", scalar),
		email: field("address", "mail", "text"),
		emailVerified: field("verified", "is_verified", "boolean"),
		name: field("display", "display_name", "text"),
		...(pair
			? {
					incarnation: field("created", "generation", "text"),
					eligibility: field("status", "state", "text"),
				}
			: {}),
	};
}

function membershipFields(scalar: "text" | "uuid" = "text") {
	return {
		tenant: field("tenant", "workspace_id", "text"),
		subject: field("subject", "user_id", scalar),
		tenure: field("incarnation", "tenure_id", "text"),
		eligibility: field("active", "enabled", "boolean"),
	};
}

function register<B extends PrivateBinding>(input: B) {
	const authBinding = Object.freeze({ database: input.database });
	registerTenancyOrm(authBinding, input);
	const binding = tenancyOrmOf(authBinding) as B;
	expect(tenancyOrmDatabaseOf(input.database)).toBe(binding);
	return { binding, authBinding };
}

function sqlite(raw: Database, pair = true): SqliteBinding {
	const namespace = { schema: "main" } as const;
	const user = { key: "people", namespace, table: "profiles", fields: userFields(pair) };
	const membership = {
		key: "workspaceAccess",
		namespace,
		table: "access",
		fields: membershipFields(),
	};
	return {
		labels: drizzle,
		dialect: "sqlite",
		raw,
		database: adapter(),
		usePlural: true,
		relations: [{ schema: "main", name: "documents" }],
		models: pair ? { mode: "membership-table", user, membership } : { mode: "single", user },
		verifyModels: () => undefined,
	};
}

async function file(run: (raw: Database) => Promise<void>) {
	const dir = mkdtempSync(join(realpathSync(tmpdir()), "rb-orm-"));
	const db = new Database(join(dir, "main.sqlite"));
	try {
		db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0;
			CREATE TABLE profiles(uid TEXT PRIMARY KEY NOT NULL, mail TEXT, is_verified INTEGER, display_name TEXT, generation TEXT, state TEXT);
			CREATE TABLE access(workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure_id TEXT, enabled INTEGER);
			CREATE UNIQUE INDEX "reversed'key" ON access(user_id,workspace_id)`);
		await run(db);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const mismatch = { code: "IDENTITY_SCHEMA_MISMATCH" };
const invalid = { code: "INVALID_OPTIONS" };

describe("private registration", () => {
	test("ownership is write-once on both keys and independent of organization bindings", () => {
		const raw = new Database(":memory:");
		try {
			const original = sqlite(raw);
			const { binding, authBinding } = register(original);
			expect(binding).not.toBe(original);
			expect(ormBindingDatabaseKind(original.database)).toBeUndefined();
			expect(ormBindingInternals(authBinding)).toBeUndefined();
			for (const other of [
				null,
				undefined,
				{},
				{ ...authBinding },
				Object.create(authBinding),
				new Proxy(authBinding, {}),
			])
				expect(tenancyOrmOf(other)).toBeUndefined();
			for (const other of [
				null,
				{},
				original.database.bind(null),
				new Proxy(original.database, {}),
				() => original.database,
			])
				expect(tenancyOrmDatabaseOf(other)).toBeUndefined();
			expect(() => registerTenancyOrm(authBinding, original)).toThrow(RolebookConfigurationError);
			expect(() => registerTenancyOrm({}, original)).toThrow(RolebookConfigurationError);
			expect(() => registerTenancyOrm({ database: adapter() }, sqlite(raw))).toThrow(
				RolebookConfigurationError,
			);
			expect(tenancyOrmOf(authBinding)).toBe(binding);
			const fresh = sqlite(raw);
			const handle = { database: fresh.database };
			registerTenancyOrm(handle, fresh);
			expect(Object.isFrozen(handle)).toBe(true);
			expect(() => registerTenancyOrm(handle, sqlite(raw))).toThrow(RolebookConfigurationError);
		} finally {
			raw.close();
		}
	});

	test("all record and inventory levels are copied and frozen", () => {
		const raw = new Database(":memory:");
		try {
			const columns = ["key"];
			const derived = { columns, suffixes: ["_key"] };
			const relations = [{ schema: "main", name: "x", columns, derived }];
			const nonBaseTables = { view: "a view" };
			const original = sqlite(raw);
			const { binding } = register({ ...original, relations, nonBaseTables });
			columns.push("changed");
			Object.assign(relations[0] ?? {}, { name: "other" });
			nonBaseTables.view = "other";
			Object.assign(original.models.user.fields.id, { column: "other" });
			expect(binding.models.user.fields.id.column).toBe("uid");
			expect(binding.relations[0]).toEqual({
				schema: "main",
				name: "x",
				columns: ["key"],
				derived: { columns: ["key"], suffixes: ["_key"] },
			});
			expect(binding.nonBaseTables.view).toBe("a view");
			for (const item of [
				binding,
				binding.labels,
				binding.models,
				binding.models.user,
				binding.models.user.namespace,
				binding.models.user.fields,
				binding.models.user.fields.id,
				binding.models.membership?.fields,
				binding.relations,
				binding.relations[0],
				binding.relations[0]?.derived,
				binding.relations[0]?.derived?.suffixes,
				binding.nonBaseTables,
			])
				expect(Object.isFrozen(item)).toBe(true);
		} finally {
			raw.close();
		}
	});

	test("rejects proxies without reflection, accessors, sparse inventories and mixed shapes", () => {
		const raw = new Database(":memory:");
		try {
			const original = sqlite(raw);
			const { models } = original;
			let reads = 0;
			const proxy = <T extends object>(value: T) =>
				new Proxy(value, {
					get() {
						reads++;
						throw new Error("get");
					},
					ownKeys() {
						reads++;
						throw new Error("keys");
					},
				});
			const revoked = Proxy.revocable({}, {});
			revoked.revoke();
			for (const binding of [
				proxy({}),
				revoked.proxy,
				Object.create({ database: original.database }),
			])
				expect(() => registerTenancyOrm(binding, original)).toThrow(RolebookConfigurationError);
			for (const candidate of [
				proxy(original),
				{ ...original, labels: proxy(drizzle) },
				{ ...original, database: proxy(original.database) },
				{ ...original, raw: proxy(raw) },
				{ ...original, models: proxy(models) },
				{ ...original, verifyModels: proxy(original.verifyModels) },
				{
					...original,
					models: {
						...models,
						user: {
							...models.user,
							fields: { ...models.user.fields, id: proxy(models.user.fields.id) },
						},
					},
				},
				{
					...original,
					get models() {
						reads++;
						return models;
					},
				},
				{ ...original, relations: new Array(1) },
				{ ...original, relations: [proxy({})] },
				{ ...original, relations: [{ schema: "main", name: "a", derived: null }] },
				{ ...original, nonBaseTables: new Map() },
				{ ...original, labels: PRISMA_LABELS },
				{ ...original, verifyModels: async () => {} },
				{ ...original, probe: {} },
				{ ...original, dialect: "postgres" },
				{ ...original, dialect: "mysql" },
				{ ...original, models: { ...models, mode: "organization" } },
				{ ...original, models: { ...models, mode: "single" } },
				{ ...original, models: { mode: "membership-table", user: models.user } },
				{
					...original,
					models: { ...models, user: { ...models.user, namespace: { schema: null } } },
				},
				...[
					{ id: field("id", "uid", "uuid") },
					{ name: field("x", "uid", "text") },
					{ name: field("id", "other", "text") },
					{ emailVerified: field("x", "verified", "text") },
					{ name: undefined },
					{ extra: field("x", "x", "text") },
				].map((change) => ({
					...original,
					models: {
						...models,
						user: { ...models.user, fields: { ...models.user.fields, ...change } },
					},
				})),
			])
				expect(() => registerTenancyOrm({}, candidate as PrivateBinding)).toThrow(
					RolebookConfigurationError,
				);
			expect(reads).toBe(0);
			register(original);
		} finally {
			raw.close();
		}
	});
});

describe("Bun SQLite auth connection", () => {
	for (const pair of [false, true])
		test(`live WAL proof, pair = ${pair}, with the release gate closed`, () =>
			file(async (raw) => {
				if (!pair) raw.exec("DROP TABLE access");
				raw.exec("CREATE TABLE pragma_table_list(x); CREATE TEMP TABLE pragma_table_info(x)");
				let calls = 0;
				const { binding, authBinding } = register({
					...sqlite(raw, pair),
					verifyModels: (): undefined => {
						calls++;
					},
				});
				const storage = { dialect: "sqlite", database: raw, authBinding } as const;
				const source = configuration("sqlite", pair);
				await proveTenancyOrm(binding, storage, source, [
					{
						name: "documents",
						schema: "main",
						role: "resource",
						family: "doc",
						content: "application_data",
						resolvedUnqualified: false,
					},
				]);
				expect(calls).toBe(1);
				await expect(
					composeTenancyOrmKit(
						{},
						"drizzle",
						() => ({ storage, source, ownedRelations: [] }),
						async () => {
							throw new Error("unreleased");
						},
					),
				).rejects.toMatchObject({ code: "ADAPTER_UNSUPPORTED" });
				expect(calls).toBe(1);
				expect(raw.inTransaction).toBe(false);
			}));

	test("copies, foreign keys, mode, dialect and non-base tables fail before model queries", () =>
		file(async (raw) => {
			const original = sqlite(raw);
			const { binding, authBinding } = register(original);
			const storage = { dialect: "sqlite", database: raw, authBinding } as const;
			const source = configuration("sqlite", true);
			for (const copy of [original, { ...binding }, new Proxy(binding, {}), null])
				await expect(
					proveTenancyOrm(copy as PrivateBinding, storage, source, []),
				).rejects.toMatchObject(invalid);
			for (const change of [
				{ authBinding: { ...authBinding } },
				{ authBinding: new Proxy(authBinding, {}) },
				{ dialect: "postgres" },
				{ maxConnections: 0 },
				{ executor: {} },
			])
				await expect(
					proveTenancyOrm(binding, { ...storage, ...change } as typeof storage, source, []),
				).rejects.toMatchObject(invalid);
			for (const changed of [
				configuration("postgres", true),
				configuration("sqlite", false),
				new Proxy(source, {}),
				{ ...source, membership: null },
			])
				await expect(proveTenancyOrm(binding, storage, changed, [])).rejects.toMatchObject(invalid);
			const nonBase = register({ ...sqlite(raw), nonBaseTables: { documents: "view" } });
			await expect(
				proveTenancyOrm(
					nonBase.binding,
					{ ...storage, authBinding: nonBase.authBinding },
					source,
					[],
					["documents"],
				),
			).rejects.toMatchObject(mismatch);
			const other = new Database(raw.filename);
			try {
				await expect(
					proveTenancyOrm(binding, { ...storage, database: other }, source, []),
				).rejects.toMatchObject({ code: "DATABASE_MISMATCH" });
			} finally {
				other.close();
			}
			for (const name of ["DOCUMENTS", "access", "Profiles"])
				await expect(
					proveTenancyOrm(binding, storage, source, [{ kind: "index", schema: "main", name }]),
				).rejects.toMatchObject({ code: "MODEL_NAME_COLLISION" });
		}));

	test("exact source mappings include every optional field and the eligibility value's primitive type", () =>
		file(async (raw) => {
			const storage = { dialect: "sqlite", database: raw } as const;
			const source = configuration("sqlite", true);
			const { binding } = register(sqlite(raw));
			for (const change of [
				{ schema: "main" },
				{ table: "Profiles" },
				{ id: "other" },
				{ incarnation: "other" },
				{ incarnation: null },
				{ eligibility: null },
				{ eligibility: { column: "state", equals: false } },
				{ eligibility: { column: "other", equals: "" } },
				{ eligibility: { column: "state", equals: 0 } },
			])
				await expect(
					proveTenancyOrm(
						binding,
						storage,
						{
							...source,
							user: { ...source.user, ...change },
						} as SourceConfiguration,
						[],
					),
				).rejects.toMatchObject(mismatch);
			for (const change of [
				{ table: "other" },
				{ tenant: "other" },
				{ subject: "other" },
				{ tenure: "other" },
				{ eligibility: null },
				{ eligibility: { column: "enabled", equals: "false" } },
			])
				await expect(
					proveTenancyOrm(
						binding,
						storage,
						{
							...source,
							membership: { ...source.membership, ...change },
						} as SourceConfiguration,
						[],
					),
				).rejects.toMatchObject(mismatch);
			const one = configuration("sqlite", false);
			const singleBinding = register(sqlite(raw, false)).binding;
			await expect(
				proveTenancyOrm(singleBinding, storage, { ...one, user: source.user }, []),
			).rejects.toMatchObject(mismatch);
			await expect(
				proveTenancyOrm(
					singleBinding,
					storage,
					{
						...one,
						user: { ...one.user, eligibility: source.user.eligibility },
					},
					[],
				),
			).rejects.toMatchObject(mismatch);
		}));

	test("rechecks raw policy, transaction state, TEMP namesakes and physical schema on every proof", () =>
		file(async (raw) => {
			const storage = { dialect: "sqlite", database: raw } as const;
			const source = configuration("sqlite", true);
			const { binding } = register(sqlite(raw));
			const prove = () => proveTenancyOrm(binding, storage, source, []);
			await prove();
			for (const [set, reset] of [
				["BEGIN", "ROLLBACK"],
				["PRAGMA busy_timeout=1", "PRAGMA busy_timeout=0"],
				["PRAGMA synchronous=NORMAL", "PRAGMA synchronous=FULL"],
				["PRAGMA foreign_keys=OFF", "PRAGMA foreign_keys=ON"],
				["PRAGMA journal_mode=DELETE", "PRAGMA journal_mode=WAL"],
			] as const) {
				raw.exec(set);
				await expect(prove()).rejects.toMatchObject({ code: "SQLITE_CONNECTION_POLICY" });
				raw.exec(reset);
			}
			for (const name of ["PROFILES", "access"]) {
				raw.exec(`CREATE TEMP VIEW ${name} AS SELECT 1`);
				await expect(prove()).rejects.toThrow("TEMP");
				raw.exec(`DROP VIEW temp.${name}`);
			}
			await prove();
			for (const sql of [
				`DROP INDEX "reversed'key";CREATE UNIQUE INDEX partial ON access(workspace_id,user_id) WHERE enabled=1`,
				"CREATE UNIQUE INDEX wider ON access(workspace_id,user_id,enabled)",
				"CREATE UNIQUE INDEX nocase ON access(workspace_id,user_id COLLATE NOCASE)",
				"CREATE UNIQUE INDEX exact ON access(workspace_id,user_id);ALTER TABLE profiles DROP COLUMN mail",
				"ALTER TABLE profiles ADD COLUMN mail BLOB",
				"ALTER TABLE profiles RENAME TO physical; CREATE VIEW profiles AS SELECT * FROM physical",
			]) {
				raw.exec(sql);
				await expect(prove()).rejects.toMatchObject(mismatch);
			}
		}));

	test("quoted column declarations control equality independently of the unique index", () =>
		file(async (raw) => {
			let calls = 0;
			const input = sqlite(raw);
			if (input.models.mode !== "membership-table") throw new Error("expected membership");
			const { binding } = register({
				...input,
				models: {
					...input.models,
					membership: {
						...input.models.membership,
						table: "memberships",
						fields: {
							...input.models.membership.fields,
							tenant: field("tenant", "tenant_id", "text"),
						},
					},
				},
				verifyModels: (): undefined => {
					calls++;
				},
			});
			const source = configuration("sqlite", true);
			const membership = source.membership;
			if (!membership) throw new Error("expected membership");
			const prove = () =>
				proveTenancyOrm(
					binding,
					{ dialect: "sqlite", database: raw },
					{ ...source, membership: { ...membership, table: "memberships", tenant: "tenant_id" } },
					[],
				);
			for (const collation of ["NOCASE", "RTRIM", '"BINARY"']) {
				raw.exec(`DROP TABLE IF EXISTS memberships;
					CREATE TABLE "memberships"([tenant_id] TEXT NOT NULL COLLATE ${collation},
					"user_id" TEXT NOT NULL, 'tenure_id' TEXT DEFAULT 'x, COLLATE RTRIM', enabled INTEGER,
					other TEXT COLLATE NOCASE, CHECK (user_id COLLATE NOCASE <> 'x'));
					CREATE UNIQUE INDEX pair_key ON memberships(tenant_id COLLATE BINARY, user_id COLLATE BINARY)`);
				if (collation === '"BINARY"') await prove();
				else await expect(prove()).rejects.toMatchObject(mismatch);
			}
			expect(calls).toBe(1);
			raw.exec(
				"ALTER TABLE profiles DROP COLUMN mail; ALTER TABLE profiles ADD COLUMN mail TEXT COLLATE /* comment */ RTRIM",
			);
			await expect(prove()).rejects.toMatchObject(mismatch);
			expect(calls).toBe(1);
		}));

	test("a view keyed by the physical user table name is unrelated to the people model", () =>
		file(async (raw) => {
			raw.exec("CREATE VIEW profiles_report AS SELECT uid FROM profiles");
			const { binding } = register({
				...sqlite(raw, false),
				relations: [
					{ schema: "main", name: "profiles" },
					{ schema: "main", name: "profiles_report" },
				],
				nonBaseTables: { profiles: "profiles_report is a view" },
			});
			const prove = (key: string) =>
				proveTenancyOrm(
					binding,
					{ dialect: "sqlite", database: raw },
					configuration("sqlite", false),
					[],
					[key],
				);
			await prove("people");
			await expect(prove("profiles")).rejects.toMatchObject(mismatch);
		}));

	test("SQLite skips a boundary BOM but keeps an embedded BOM in the identifier", () =>
		file(async (raw) => {
			let calls = 0;
			const { binding } = register({
				...sqlite(raw, false),
				verifyModels: (): undefined => {
					calls++;
				},
			});
			const prove = () =>
				proveTenancyOrm(
					binding,
					{ dialect: "sqlite", database: raw },
					configuration("sqlite", false),
					[],
				);
			for (const clause of ["\uFEFFCOLLATE NOCASE", "COLLATE NOCASE", "COLLATE bInArY"]) {
				raw.exec(`DROP TABLE profiles;
					CREATE TABLE profiles(uid\uFEFFdecoy TEXT COLLATE NOCASE, uid TEXT NOT NULL ${clause},
						mail TEXT, is_verified INTEGER, display_name TEXT);
					CREATE UNIQUE INDEX k ON profiles(uid COLLATE bInArY)`);
				if (clause === "COLLATE bInArY") await prove();
				else {
					await expect(prove()).rejects.toMatchObject(mismatch);
					expect(calls).toBe(0);
				}
			}
			expect(calls).toBe(1);
		}));

	test("SQLite rejects a dotless i in either column or unique index collation metadata", () =>
		file(async (raw) => {
			raw.exec(`DROP TABLE profiles;
				CREATE TABLE profiles(uid TEXT NOT NULL COLLATE BINARY, mail TEXT, is_verified INTEGER, display_name TEXT);
				CREATE UNIQUE INDEX k ON profiles(uid COLLATE BINARY)`);
			let calls = 0;
			const { binding } = register({
				...sqlite(raw, false),
				verifyModels: (): undefined => {
					calls++;
				},
			});
			// Simulate a registered custom collation in one catalog result at a time.
			const query = raw.query.bind(raw);
			for (const column of [true, false]) {
				Object.defineProperty(raw, "query", {
					configurable: true,
					value(sql: string) {
						if (column && sql.startsWith("SELECT sql FROM main.sqlite_schema"))
							return query(
								sql.replace("SELECT sql", "SELECT replace(sql,'BINARY','b\u0131nary') AS sql"),
							);
						if (!column && sql === "PRAGMA main.index_xinfo('k')")
							return query("SELECT name, key, 'b\u0131nary' AS coll FROM pragma_index_xinfo('k')");
						return query(sql);
					},
				});
				await expect(
					proveTenancyOrm(
						binding,
						{ dialect: "sqlite", database: raw },
						configuration("sqlite", false),
						[],
					),
				).rejects.toMatchObject(mismatch);
				expect(calls).toBe(0);
			}
		}));

	test("SQLite checks only addressed models and rejects TEMP auth namesakes", () =>
		file(async (raw) => {
			const storage = { dialect: "sqlite", database: raw } as const;
			const source = configuration("sqlite", true);
			for (const key of ["unrelatedReport", "people", "workspaceAccess", "session", "customAuth"]) {
				const { binding } = register({
					...sqlite(raw),
					relations: [
						{ schema: "main", name: "session" },
						{ schema: "main", name: "user's account" },
					],
					nonBaseTables: { [key]: "a view" },
				});
				const prove = () =>
					proveTenancyOrm(binding, storage, source, [], ["customAuth", "session"]);
				if (key !== "unrelatedReport") await expect(prove()).rejects.toMatchObject(mismatch);
				else {
					await prove();
					raw.exec("CREATE TEMP TABLE session(id)");
					await expect(prove()).rejects.toThrow("TEMP");
					raw.exec(`DROP TABLE temp.session; CREATE TEMP TABLE "user's account"(id)`);
					await expect(prove()).rejects.toThrow("TEMP");
					raw.exec(`DROP TABLE temp."user's account"`);
				}
			}
		}));

	test("consumes a wrapped verifier rejection before refusing asynchronous SQLite proof", () =>
		file(async (raw) => {
			const { binding } = register({
				...sqlite(raw),
				verifyModels: () => Promise.reject(new Error("wrapped")) as never,
			});
			await expect(
				proveTenancyOrm(
					binding,
					{ dialect: "sqlite", database: raw },
					configuration("sqlite", true),
					[],
				),
			).rejects.toMatchObject(invalid);
			await Bun.sleep(0);
		}));

	test("a non-undefined synchronous result and a non-file connection cannot pass", () =>
		file(async (raw) => {
			const { binding } = register({ ...sqlite(raw), verifyModels: () => true as never });
			const source = configuration("sqlite", true);
			await expect(
				proveTenancyOrm(binding, { dialect: "sqlite", database: raw }, source, []),
			).rejects.toMatchObject(invalid);
			const mem = new Database(":memory:");
			try {
				await expect(
					proveTenancyOrm(
						register(sqlite(mem)).binding,
						{ dialect: "sqlite", database: mem },
						source,
						[],
					),
				).rejects.toMatchObject({ code: "SQLITE_FILE_IDENTITY" });
			} finally {
				mem.close();
			}
		}));
});

/** Three separate one-slot pools let a TEMP object or search_path change affect exactly one side. */
async function postgres(
	run: (storage: pg.Pool, auto: pg.Pool, tx: pg.Pool, probe: OrmProbe) => Promise<void>,
) {
	const scratch = await createScratchDatabase(`orm_${crypto.randomUUID().replaceAll("-", "")}`);
	const connect = () =>
		new pg.Pool({ connectionString: scratch.url, max: 1, options: "-c search_path=auth,work" });
	const storage = connect(),
		auto = connect(),
		tx = connect();
	const query =
		(db: pg.Pool | pg.PoolClient): OrmProbeQuery =>
		async (sql, values = []) =>
			(await db.query(sql, [...values])).rows;
	const probe: OrmProbe = {
		query: query(auto),
		async transaction(run, ms) {
			expect(ms).toBeGreaterThan(0);
			const client = await tx.connect();
			try {
				await client.query("BEGIN");
				try {
					return await run(query(client));
				} finally {
					await client.query("ROLLBACK");
				}
			} finally {
				client.release();
			}
		},
	};
	try {
		await storage.query(`CREATE SCHEMA auth; CREATE SCHEMA work;
			CREATE TABLE auth.profiles(uid uuid PRIMARY KEY,mail varchar(200),is_verified boolean,display_name text,generation text,state text);
			CREATE TABLE work.access(workspace_id text NOT NULL,user_id uuid NOT NULL,tenure_id text,enabled boolean,
				CONSTRAINT pair UNIQUE(user_id,workspace_id) INCLUDE(tenure_id))`);
		await run(storage, auto, tx, probe);
	} finally {
		try {
			await Promise.all([storage.end(), auto.end(), tx.end()]);
		} finally {
			await scratch.drop();
		}
	}
}

function pgInput(probe: OrmProbe, pair = true, qualified = false): PgBinding {
	const user = {
		key: "profiles",
		table: "profiles",
		namespace: { schema: qualified ? "auth" : null },
		resolvedSchema: "auth",
		fields: userFields(pair, "uuid"),
	};
	const membership = {
		key: "tenantAccess",
		table: "access",
		namespace: { schema: qualified ? "work" : null },
		fields: membershipFields("uuid"),
	};
	return {
		dialect: "postgres",
		database: adapter(),
		labels: DRIZZLE_LABELS,
		usePlural: false,
		probe,
		models: pair ? { mode: "membership-table", user, membership } : { mode: "single", user },
		relations: [
			{ schema: "work", name: "documents", derived: { columns: ["id"], suffixes: ["_key"] } },
		],
		verifyModels: async () => {},
	};
}

requireSetupCapabilities("tenancy ORM");
const live = POSTGRES_URL && SETUP_CAPS.createdb ? test : test.skip;
describe("PostgreSQL application sources", () => {
	test("both entry points require a dense owned inventory before checkout or admission", async () => {
		let calls = 0;
		const unexpected = async (): Promise<never> => {
			calls++;
			throw new Error("unexpected database work");
		};
		const { binding, authBinding } = register({
			...pgInput({ query: unexpected, transaction: unexpected }),
			admit: unexpected,
			relations: [{ schema: "work", name: "rolebook_owned" }],
		});
		const storage = { dialect: "postgres", pool: { connect: unexpected }, authBinding } as const;
		const source = configuration("postgres", true);
		// @ts-expect-error Required even for untyped callers.
		await expect(proveTenancyOrm(binding, storage, source)).rejects.toMatchObject(invalid);
		await expect(
			composeTenancyOrmKit({}, "drizzle", () => ({ storage, source }) as never, unexpected),
		).rejects.toMatchObject(invalid);
		for (const inventory of [
			null,
			{},
			new Proxy([], {}),
			new Array(1),
			[new Proxy({}, {})],
			[{}],
			[{ role: "resource" }],
			[{ kind: "index", name: "idx" }],
			[{ kind: "table", schema: "work", name: "rolebook_owned", role: "resource" }],
		]) {
			await expect(
				proveTenancyOrm(binding, storage, source, inventory as never),
			).rejects.toMatchObject(invalid);
			await expect(
				composeTenancyOrmKit(
					{},
					"drizzle",
					() => ({ storage, source, ownedRelations: inventory }) as never,
					unexpected,
				),
			).rejects.toMatchObject(invalid);
		}
		await expect(
			proveTenancyOrm(binding, storage, source, [
				{ name: "rolebook_owned", schema: "work", table: "other", family: null },
			]),
		).rejects.toMatchObject({ code: "MODEL_NAME_COLLISION" });
		expect(calls).toBe(0);
	});

	live(
		"Prisma nonBaseTables matches the addressed delegate profiles, ignoring model name Profiles",
		() =>
			postgres(async (pool, _auto, _tx, probe) => {
				for (const key of ["Profiles", "profiles"]) {
					const { binding } = register({
						...pgInput(probe, true, true),
						labels: PRISMA_LABELS,
						nonBaseTables: { [key]: "a view" },
					});
					const proof = proveTenancyOrm(
						binding,
						{ dialect: "postgres", pool },
						configuration("postgres", true),
						[],
						["profiles"],
					);
					if (key === "Profiles") await proof;
					else await expect(proof).rejects.toMatchObject(mismatch);
				}
			}),
		20000,
	);

	live(
		"PostgreSQL ignores unrelated views and rejects mapped or addressed views",
		() =>
			postgres(async (pool, _auto, _tx, probe) => {
				for (const key of [
					"unrelatedReport",
					"profiles",
					"tenantAccess",
					"documents",
					"customAuth",
				]) {
					const { binding } = register({ ...pgInput(probe), nonBaseTables: { [key]: "a view" } });
					const proof = proveTenancyOrm(
						binding,
						{ dialect: "postgres", pool },
						configuration("postgres", true),
						[],
						["customAuth", "documents"],
					);
					if (key === "unrelatedReport") await proof;
					else await expect(proof).rejects.toMatchObject(mismatch);
				}
			}),
		20000,
	);

	for (const pair of [false, true])
		live(
			`Drizzle and Prisma, pair = ${pair}, held pool, ordered role OIDs, copied binds and repeated pre-DDL proof`,
			() =>
				postgres(async (pool, _auto, _tx, probe) => {
					if (!pair) await pool.query("DROP TABLE work.access");
					const source = configuration("postgres", pair);
					const expected = (
						await pool.query(
							`SELECT 'auth.profiles'::regclass::oid::text AS "user"${pair ? ", 'work.access'::regclass::oid::text AS membership" : ""}`,
						)
					).rows[0];
					for (const labels of [DRIZZLE_LABELS, PRISMA_LABELS]) {
						const seen: ModelOids[] = [];
						const events: string[] = [];
						const input = pgInput(probe, pair, labels.kind === "prisma");
						const { binding, authBinding } = register({
							...input,
							labels,
							admit: async () => {
								events.push("admit");
							},
							async verifyModels(oids, ms, onPool) {
								events.push("verify");
								expect(ms).toBeGreaterThan(0);
								expect(Object.isFrozen(oids)).toBe(true);
								seen.push(oids);
								expect(await onPool("SELECT $1::int AS n", Object.freeze([7]))).toEqual([{ n: 7 }]);
								expect(await onPool("SELECT 1 AS n")).toEqual([{ n: 1 }]);
							},
						});
						const storage = { dialect: "postgres", authBinding, pool } as const;
						const captured = {
							storage,
							source,
							ownedRelations: [{ kind: "index", schema: "elsewhere", name: "documents_id_key" }],
						} as const;
						const kit = await composeTenancyOrmKit(
							"opts",
							labels.kind,
							(value, kind) => {
								expect([value, kind]).toEqual(["opts", labels.kind]);
								events.push("capture");
								return captured;
							},
							async (options, found, executor, prove) => {
								expect(options).toBe(captured);
								expect(found).toBe(binding);
								events.push("build");
								expect((await executor.query("SELECT 42 AS n")).rows).toEqual([{ n: 42 }]);
								return { prove };
							},
						);
						await kit.prove();
						expect(events).toEqual(["capture", "admit", "verify", "build", "admit", "verify"]);
						expect(seen).toEqual([1, 2].map(() => ({ mode: source.mode, ...expected })));
						await expect(
							composeTenancyOrmKit(
								{},
								labels.kind === "prisma" ? "drizzle" : "prisma",
								() => captured,
								async () => {},
							),
						).rejects.toMatchObject(invalid);
						for (const [schema, name] of [
							["work", "documents_id_key"],
							["auth", "profiles"],
							["work", "documents"],
						] as const)
							await expect(
								proveTenancyOrm(binding, storage, source, [{ kind: "table", schema, name }]),
							).rejects.toMatchObject({ code: "MODEL_NAME_COLLISION" });
					}
				}),
			20000,
		);

	live(
		"each connection must resolve unqualified names to the explicitly configured schema",
		() =>
			postgres(async (pool, auto, tx, probe) => {
				const source = configuration("postgres", true);
				const storage = { dialect: "postgres", pool } as const;
				const bare = register(pgInput(probe)).binding;
				const qualified = register(pgInput(probe, true, true)).binding;
				for (const session of [pool, auto, tx]) {
					for (const name of ["profiles", "access"]) {
						await session.query(`CREATE TEMP TABLE ${name}(x int)`);
						await expect(proveTenancyOrm(bare, storage, source, [])).rejects.toMatchObject(
							mismatch,
						);
						await proveTenancyOrm(qualified, storage, source, []);
						await session.query(`DROP TABLE pg_temp.${name}`);
					}
				}
				await auto.query("CREATE TABLE work.profiles(x int);SET search_path=work,auth");
				await expect(proveTenancyOrm(bare, storage, source, [])).rejects.toMatchObject(mismatch);
				await proveTenancyOrm(qualified, storage, source, []);
				await expect(
					proveTenancyOrm(
						bare,
						storage,
						{ ...source, user: { ...source.user, schema: "work" } },
						[],
					),
				).rejects.toMatchObject(mismatch);
				await expect(
					proveTenancyOrm(
						qualified,
						storage,
						{
							...source,
							membership: { ...multi.membership, schema: "auth" },
						},
						[],
					),
				).rejects.toMatchObject(mismatch);
			}),
		20000,
	);

	live(
		"one budget covers admission and the mandatory verifier, preserving configuration errors and copying parameters",
		() =>
			postgres(async (pool, _auto, _tx, probe) => {
				const source = configuration("postgres", false);
				const failure = new RolebookConfigurationError("ADAPTER_UNSUPPORTED", "rejected driver");
				const input = pgInput(probe, false);
				const refused = register({
					...input,
					async admit() {
						throw failure;
					},
				}).binding;
				await expect(
					proveTenancyOrm(refused, { dialect: "postgres", pool }, source, []),
				).rejects.toBe(failure);
				const values = Object.freeze(["bound"]);
				const sql = "SELECT $1::text AS value";
				let binds: unknown;
				const observed = {
					async connect() {
						const client = await pool.connect();
						return {
							async query(statement: string, params?: unknown[]) {
								if (statement === sql) binds = params;
								return client.query(statement, params);
							},
							release: (error?: Error | boolean) => client.release(error),
						};
					},
				};
				const verified = register({
					...pgInput(probe, false),
					async verifyModels(_oids, _ms, onPool) {
						await onPool(sql, values);
						throw failure;
					},
				}).binding;
				await expect(
					proveTenancyOrm(verified, { dialect: "postgres", pool: observed }, source, []),
				).rejects.toBe(failure);
				expect(binds).toEqual(values);
				expect(binds).not.toBe(values);
				expect(Object.isFrozen(binds)).toBe(false);
				expect(pool.idleCount).toBe(1);
			}),
		20000,
	);

	live(
		"refuses a second database and includes adapter admission in the startup deadline",
		() =>
			postgres(async (pool, _auto, _tx, probe) => {
				const source = configuration("postgres", false);
				const other = new pg.Pool({ connectionString: POSTGRES_URL });
				try {
					const { binding } = register(pgInput(probe, false));
					await expect(
						proveTenancyOrm(binding, { dialect: "postgres", pool: other }, source, []),
					).rejects.toMatchObject({ code: "DATABASE_MISMATCH" });
				} finally {
					await other.end();
				}
				let verified = false;
				const { binding } = register({
					...pgInput(probe, false),
					admit: async () => {
						await Bun.sleep(200);
					},
					verifyModels: async () => {
						verified = true;
					},
				});
				useProofTimeout(50);
				try {
					await expect(
						proveTenancyOrm(binding, { dialect: "postgres", pool }, source, []),
					).rejects.toThrow("within 50 ms");
					expect(verified).toBe(false);
				} finally {
					useProofTimeout(undefined);
				}
			}),
		20000,
	);

	const withRole = SETUP_CAPS.createrole ? live : test.skip;
	withRole(
		"column SELECT and table UPDATE cannot lock in ctid order without system-column access",
		() =>
			postgres(async (pool, owner, _tx, probe) => {
				const role = await createScratchRole(
					`orm_${crypto.randomUUID().replaceAll("-", "")}`,
					"auth",
				);
				const setup = new pg.Client({ connectionString: SETUP_URL });
				try {
					await setup.connect();
					await setup.query(`ALTER ROLE ${role.name} NOINHERIT`);
					await owner.query(`GRANT USAGE ON SCHEMA auth TO ${role.name};
					GRANT SELECT(uid,mail,is_verified,display_name), UPDATE ON auth.profiles TO ${role.name}`);
					const { binding } = register(pgInput(probe, false, true));
					const prove = async () => {
						// A rejected pool query can discard the connection and its SET ROLE.
						await pool.query(`SET ROLE ${role.name}`);
						return proveTenancyOrm(
							binding,
							{ dialect: "postgres", pool },
							configuration("postgres", false),
							[],
						);
					};
					await pool.query(`SET ROLE ${role.name}`);
					await pool.query("SELECT uid FROM auth.profiles WHERE false FOR SHARE");
					await expect(
						pool.query("SELECT 1 FROM auth.profiles u WHERE false ORDER BY u.ctid FOR SHARE OF u"),
					).rejects.toMatchObject({ code: "42501" });
					await expect(prove()).rejects.toMatchObject(mismatch);
					await owner.query(`GRANT SELECT ON auth.profiles TO ${role.name}`);
					await prove();
					await owner.query(
						`REVOKE SELECT ON auth.profiles FROM ${role.name}; GRANT SELECT(uid,mail,is_verified,display_name) ON auth.profiles TO ${role.name}`,
					);
					await expect(prove()).rejects.toMatchObject(mismatch);
				} finally {
					await setup.end();
					await pool.query("RESET ROLE");
					await role.drop(owner);
				}
			}),
		20000,
	);

	live(
		"catalog proof ignores a regtype domain earlier on the search path",
		() =>
			postgres(async (pool, auto, tx, probe) => {
				await pool.query("CREATE SCHEMA app; CREATE DOMAIN app.regtype AS text");
				for (const db of [pool, auto, tx]) await db.query("SET search_path = app,pg_catalog");
				const { binding } = register(pgInput(probe, true, true));
				await proveTenancyOrm(
					binding,
					{ dialect: "postgres", pool },
					configuration("postgres", true),
					[],
				);
			}),
		20000,
	);

	live(
		"catalog drift refuses views, RLS, wrong native types, nullable keys and incomplete or deferred uniqueness",
		() =>
			postgres(async (pool, _auto, _tx, probe) => {
				const source = configuration("postgres", true);
				const { binding } = register(pgInput(probe));
				const prove = () => proveTenancyOrm(binding, { dialect: "postgres", pool }, source, []);
				await prove();
				for (const [change, restore] of [
					[
						"CREATE RULE block_delete AS ON DELETE TO auth.profiles DO INSTEAD NOTHING",
						"DROP RULE block_delete ON auth.profiles",
					],
					[
						"ALTER TABLE auth.profiles ENABLE ROW LEVEL SECURITY",
						"ALTER TABLE auth.profiles DISABLE ROW LEVEL SECURITY",
					],
					[
						"ALTER TABLE auth.profiles FORCE ROW LEVEL SECURITY",
						"ALTER TABLE auth.profiles NO FORCE ROW LEVEL SECURITY",
					],
					[
						"ALTER TABLE auth.profiles ALTER COLUMN mail TYPE int USING NULL",
						"ALTER TABLE auth.profiles ALTER COLUMN mail TYPE varchar",
					],
					[
						"ALTER TABLE auth.profiles RENAME COLUMN display_name TO other",
						"ALTER TABLE auth.profiles RENAME COLUMN other TO display_name",
					],
					[
						"ALTER TABLE work.access ALTER COLUMN user_id DROP NOT NULL",
						"ALTER TABLE work.access ALTER COLUMN user_id SET NOT NULL",
					],
					[
						"ALTER TABLE work.access ALTER COLUMN user_id TYPE text",
						"ALTER TABLE work.access ALTER COLUMN user_id TYPE uuid USING user_id::uuid",
					],
					[
						"ALTER TABLE work.access ALTER COLUMN enabled TYPE text",
						"ALTER TABLE work.access ALTER COLUMN enabled TYPE bool USING enabled::bool",
					],
					[
						"ALTER TABLE work.access DROP CONSTRAINT pair; CREATE UNIQUE INDEX partial ON work.access(workspace_id,user_id) WHERE enabled",
						"DROP INDEX work.partial; ALTER TABLE work.access ADD CONSTRAINT pair UNIQUE(workspace_id,user_id)",
					],
					[
						"ALTER TABLE work.access DROP CONSTRAINT pair; ALTER TABLE work.access ADD CONSTRAINT pair UNIQUE(workspace_id,user_id) DEFERRABLE",
						"ALTER TABLE work.access DROP CONSTRAINT pair; ALTER TABLE work.access ADD CONSTRAINT pair UNIQUE(workspace_id,user_id)",
					],
					[
						"ALTER TABLE work.access RENAME TO physical; CREATE VIEW work.access AS SELECT * FROM work.physical",
						"DROP VIEW work.access; ALTER TABLE work.physical RENAME TO access",
					],
					["ALTER TABLE auth.profiles RENAME TO gone", "ALTER TABLE auth.gone RENAME TO profiles"],
				] as const) {
					await pool.query(change);
					await expect(prove()).rejects.toMatchObject(mismatch);
					await pool.query(restore);
					await prove();
				}
			}),
		20000,
	);
});
