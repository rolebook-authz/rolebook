/**
 * Track 2A contract: the Better Auth server plugin, active workspace selection and the server helper
 * for `single` and `membership-table` kits, over real Better Auth 1.7.29 (`auth.handler` with a
 * cookie jar, `auth.api`), a real bound kit and a real database. Every cell runs on SQLite (a
 * canonical temporary WAL file); the PostgreSQL cells run when `ROLEBOOK_POSTGRES_TEST_URL` is set
 * (and must, with `ROLEBOOK_REQUIRE_POSTGRES`).
 *
 * World order (Freeze B, offline operator): the application's user, membership and resource tables;
 * the bound kit; `rolebook(kit)` in Better Auth; Better Auth's own unmodified migrations (session,
 * account and verification, with their foreign keys to `"user"`); Rolebook's migrations through
 * `getRolebookMigrations(auth)`; the membership ledger; offline enrollment and arming. Users then
 * sign up through Better Auth and are provisioned with the operator's first admission. Suite K uses the merged 2B transport
 * (`../src/client/transport.js`) read-only.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { organization } from "better-auth/plugins";
import pg from "pg";
import { fetchScope, sharingClientFor } from "../src/client/transport.js";
import { RolebookConfigurationError, RolebookUnauthenticatedError } from "../src/errors.js";
import { getRolebook, getRolebookMigrations, getRolebookTenancy } from "../src/helpers.js";
import { captureBinding } from "../src/membership-binding-config.js";
import type { Row } from "../src/membership-evidence.js";
import type { InspectionQuery } from "../src/membership-inspection-sqlite-metadata.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { planReconciliation } from "../src/membership-reconciliation-plan.js";
import { enrollmentWitness } from "../src/membership-reconciliation.js";
import { rolebook, rolebookTenancy } from "../src/plugin.js";
import type { ReconciliationMandate } from "../src/tenancy-contract.js";
import { admit, boundOperator, scopePolicy } from "../src/tenancy-kit.js";
import { captureTenancyOptions } from "../src/tenancy-options.js";
import { type BoundKit, buildTenancyKit } from "../src/tenancy-runtime.js";
import {
	reconciliationBindingOf,
	type RolebookAuthorizeReconciliation,
	type TenancyForRequest,
	useAdmissionHook,
} from "../src/tenancy-server.js";
import {
	boundPolicyLabelInput,
	DIRECT_OPERATIONS,
	decodeErrorEnvelope,
	decodeServerScopeBody,
	expectedScopeAdmits,
	formatBoundPolicyLabel,
	isBoundPolicyLabel,
	operationPath,
	WIRE_REFUSALS,
	type WireRefusalName,
} from "../src/tenancy-wire.js";
import {
	Agent,
	BASE,
	createOrganization,
	inviteAndAccept,
	migrateSqlite,
	ORIGIN,
	SECRET,
	setActive,
	signUp,
	sqliteSetup,
} from "./harness.js";
import {
	EPOCH,
	LEDGER,
	OTHER_TENANT,
	pgOptions,
	SETTINGS,
	sqliteOptions,
	TENANT,
	type WorldMode,
} from "./tenancy-fixture.js";
import {
	BOUND_LABEL_CASES,
	ERROR_ENVELOPE_CASES,
	EXPECTED_SCOPE_CASES,
	RAW_HEADER_COMPARISON_CASES,
	READY_SCOPE,
} from "./tenancy-wire-cases.js";

setDefaultTimeout(120_000);

const POSTGRES_URL = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;
const REQUIRED = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (REQUIRED && POSTGRES_URL === undefined)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");

type Dialect = "sqlite" | "postgres";
const DIALECTS: readonly Dialect[] =
	POSTGRES_URL === undefined ? ["sqlite"] : ["sqlite", "postgres"];
const MODES: readonly WorldMode[] = ["single", "membership-table"];

const PASSWORD = "correct-horse-battery-staple";
const NAMES = ["owner", "member", "outsider", "second"] as const;
type Name = (typeof NAMES)[number];
const ADDITIONAL_FIELDS = {
	incarnation: { type: "string", required: false, input: false },
	active: { type: "boolean", required: false, input: false },
} as const;

/* ------------------------------------------------------------------------------ world */

interface Engine {
	readonly dialect: Dialect;
	readonly database: unknown;
	readonly tables: {
		readonly user: string;
		readonly membership: string;
		readonly bindings: string;
	};
	options(mode: WorldMode, extra: Record<string, unknown>): Record<string, unknown>;
	schema(mode: WorldMode): Promise<void>;
	ledger(): Promise<void>;
	query(sql: string, values?: readonly unknown[]): Promise<Row[]>;
	offline<T>(work: (q: InspectionQuery) => Promise<T>): Promise<T>;
	close(): Promise<void>;
}

const SQLITE_DDL = {
	user: `CREATE TABLE "user"(id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL, image TEXT, createdAt DATE NOT NULL, updatedAt DATE NOT NULL, incarnation TEXT, active INTEGER)`,
	membership:
		"CREATE TABLE membership(tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, status TEXT, UNIQUE(user_id, tenant_id))",
	documents:
		"CREATE TABLE documents(tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(tenant_id, id))",
};

async function sqliteEngine(): Promise<Engine> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rb-2a-contract-")));
	const db = new Database(join(dir, "main.db"));
	db.exec(SETTINGS);
	const all = async (sql: string, values: readonly unknown[] = []) => {
		const statement = db.prepare(sql);
		try {
			return statement.all(...(values as never[])) as Row[];
		} finally {
			statement.finalize();
		}
	};
	return {
		dialect: "sqlite",
		database: db,
		tables: { user: `"user"`, membership: "membership", bindings: LEDGER.bindings },
		options: (mode, extra) => sqliteOptions(db, mode, extra),
		async schema(mode) {
			db.exec(
				[
					SQLITE_DDL.user,
					...(mode === "membership-table" ? [SQLITE_DDL.membership] : []),
					SQLITE_DDL.documents,
				].join(";"),
			);
		},
		ledger: async () => {
			await createMembershipLedgerMigrator({ dialect: "sqlite", ledger: LEDGER }).apply(db);
		},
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
		async close() {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

async function postgresEngine(): Promise<Engine> {
	const { createScratchDatabase } = await import("./pg-setup.js");
	const { dropScratchDatabase } = await import("./membership-reconciliation-fixtures.js");
	const scratch = await createScratchDatabase(`tsrv_${crypto.randomUUID().replaceAll("-", "")}`);
	// Better Auth's unqualified tables and Sharing's relations resolve to `rolebook` through the
	// startup search_path; the plugin never reads it, the kit resolves the bare user table live.
	const pool = new pg.Pool({
		connectionString: scratch.url,
		max: 6,
		options: "-c search_path=rolebook,pg_catalog",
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
	return {
		dialect: "postgres",
		database: pool,
		tables: {
			user: `rolebook."user"`,
			membership: "org.membership",
			bindings: "ledger.rb_binding",
		},
		options: (mode, extra) =>
			pgOptions(pool, createPgExecutor(pool), mode, {
				betterAuthTables: { schema: "rolebook", user: "user" },
				...extra,
			}),
		async schema(mode) {
			await pool.query(
				[
					"CREATE SCHEMA app",
					"CREATE SCHEMA org",
					"CREATE SCHEMA ledger",
					"CREATE SCHEMA rolebook",
					"CREATE SCHEMA rolebook_membership",
					`CREATE TABLE rolebook."user"(id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, "emailVerified" boolean NOT NULL, image text, "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL, incarnation text, active boolean)`,
					...(mode === "membership-table"
						? [
								"CREATE TABLE org.membership(tenant_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE(user_id, tenant_id))",
							]
						: []),
					"CREATE TABLE app.documents(tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY(tenant_id, id))",
				].join(";"),
			);
		},
		ledger: async () => {
			await createMembershipLedgerMigrator({
				dialect: "postgres",
				ledger: { ...LEDGER, schema: "ledger" },
			}).apply(pool as never);
		},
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
		async close() {
			await pool.end();
			await dropScratchDatabase(scratch);
		},
	};
}

/**
 * Better Auth's own tables (`session`, `account`, `verification`) from its unmodified migrations,
 * before Rolebook's migrations, enrollment and arming: the generated foreign keys to `"user"`
 * (`ON DELETE CASCADE`) stay in place.
 */
async function authTables(auth: { options: unknown }) {
	const { getMigrations } = await import("better-auth/db/migration");
	const migrations = await getMigrations(auth.options as never);
	const sql = await migrations.compileMigrations();
	expect(sql.toLowerCase()).toContain('references "user" ("id") on delete cascade');
	await migrations.runMigrations();
}

type ResolverCall = { readonly self: unknown; readonly input: unknown; readonly argc: number };

interface WorldInput {
	readonly mode: WorldMode;
	/** `membership-table`: register a resolver (default true). */
	readonly resolver?: boolean;
	readonly pluginOptions?: Record<string, unknown>;
	readonly auth?: Record<string, unknown>;
	readonly plugins?: readonly unknown[];
	/** The owner's user ID (default: Better Auth's generated one). */
	readonly ownerId?: string;
	/** An extra `membership-table` tenant the owner holds. */
	readonly extraTenant?: string;
}

type Auth = ReturnType<typeof makeAuth>;

interface World {
	readonly dialect: Dialect;
	readonly mode: WorldMode;
	readonly kit: BoundKit;
	readonly auth: Auth;
	readonly plugin: ReturnType<typeof rolebook>;
	readonly engine: Engine;
	readonly ids: Record<Name, string>;
	readonly agents: Record<Name, Agent>;
	readonly reports: unknown[];
	readonly resolver: { calls: ResolverCall[]; impl: (input: { actor: string }) => unknown };
	/** The generation each first admission answered, by `<name>:<tenant>`. */
	readonly generations: Map<string, bigint>;
	makeAuth(plugins: readonly unknown[], overrides?: Record<string, unknown>): Auth;
	headers(name: Name, extra?: Record<string, string>): Headers;
	suspend(name: Name, tenant?: string): Promise<void>;
	reinstate(name: Name, tenant?: string): Promise<void>;
	createDocument(id: string, owner?: Name, tenant?: string): Promise<{ type: string; id: string }>;
}

function makeAuth(
	database: unknown,
	plugins: readonly unknown[],
	overrides: Record<string, unknown> = {},
) {
	const { user, ...rest } = overrides as { user?: Record<string, unknown> };
	return betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: database as never,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		user: { additionalFields: ADDITIONAL_FIELDS, ...user } as never,
		plugins: [...plugins] as never,
		...rest,
	});
}

async function withWorld(
	dialect: Dialect,
	input: WorldInput,
	run: (world: World) => Promise<void>,
): Promise<void> {
	const engine = dialect === "sqlite" ? await sqliteEngine() : await postgresEngine();
	let kit: BoundKit | undefined;
	try {
		const { mode } = input;
		await engine.schema(mode);
		const reports: unknown[] = [];
		const options = engine.options(mode, {
			onInternalError: (error: unknown) => {
				reports.push(error);
			},
		});
		kit = await buildTenancyKit(options);
		const built = kit;
		const resolver: World["resolver"] = { calls: [], impl: () => TENANT };
		const pluginOptions: Record<string, unknown> = { ...input.pluginOptions };
		if (mode === "membership-table" && input.resolver !== false)
			pluginOptions.resolveTenant = function (this: unknown, ...args: unknown[]) {
				resolver.calls.push({ self: this, input: args[0], argc: args.length });
				return resolver.impl(args[0] as { actor: string });
			};
		const plugin = rolebookTenancy(built, pluginOptions as never) as unknown as ReturnType<
			typeof rolebook
		>;
		let generated = 0;
		const ownerId = input.ownerId;
		const authOverrides = {
			...(ownerId === undefined
				? {}
				: {
						advanced: {
							database: {
								generateId: ({ model }: { model: string }) =>
									model === "user" && generated++ === 0 ? ownerId : crypto.randomUUID(),
							},
						},
					}),
			...input.auth,
		};
		const auth = makeAuth(engine.database, [plugin, ...(input.plugins ?? [])], authOverrides);
		await authTables(auth);
		await getRolebookMigrations(auth).apply();
		await engine.ledger();
		const operator = boundOperator(built);
		const enrolled = await operator.enroll();
		if (!enrolled.enrolled) throw new Error(`enrollment refused: ${enrolled.reason}`);
		const captured = captureTenancyOptions(options);
		if (captured.mode === "organization") throw new Error("expected a bound arm");
		const binding = captureBinding(captured.verifier.options, captured.verifier.context);
		const rows = await engine.query(
			`SELECT tenant_id, subject_id, membership_incarnation AS tenure, user_incarnation AS account FROM ${engine.tables.bindings}`,
		);
		const witness = enrollmentWitness(binding, rows);
		const seal = await engine.offline((q) =>
			planReconciliation(binding, EPOCH, { bareUser: dialect === "postgres" }).arm(q, witness),
		);
		operator.arm({ ...seal });
		const ids = {} as Record<Name, string>;
		const agents = {} as Record<Name, Agent>;
		const generations = new Map<string, bigint>();
		for (const name of NAMES) {
			const agent = new Agent(auth.handler);
			const signed = await agent.json("/sign-up/email", {
				body: { name, email: `${name}@example.test`, password: PASSWORD },
			});
			if (signed.status !== 200) throw new Error(`sign-up ${signed.status}`);
			const id = signed.body.user.id as string;
			ids[name] = id;
			agents[name] = agent;
			const active = mode === "membership-table" || name !== "outsider";
			await engine.query(
				`UPDATE ${engine.tables.user} SET incarnation = ?, active = ${active ? "TRUE" : "FALSE"} WHERE id = ?`,
				[`inc-${name}`, id],
			);
			const tenants =
				mode === "single" || name === "outsider"
					? mode === "single" && active
						? [TENANT]
						: []
					: name === "owner"
						? [TENANT, OTHER_TENANT, ...(input.extraTenant ? [input.extraTenant] : [])]
						: [TENANT];
			for (const tenant of tenants) {
				if (mode === "membership-table")
					await engine.query(
						`INSERT INTO ${engine.tables.membership}(tenant_id, user_id, tenure, status) VALUES (?, ?, ?, 'active')`,
						[tenant, id, `tenure-${name}-${tenant}`],
					);
				const admitted = await operator.admitFirst({ tenantId: tenant, subjectId: id });
				if (admitted.status !== "admitted")
					throw new Error(`first admission: ${JSON.stringify(admitted)}`);
				generations.set(`${name}:${tenant}`, admitted.generation);
			}
		}
		const world: World = {
			dialect,
			mode,
			kit: built,
			auth,
			plugin,
			engine,
			ids,
			agents,
			reports,
			resolver,
			generations,
			makeAuth: (plugins, overrides) => makeAuth(engine.database, plugins, overrides),
			headers(name, extra = {}) {
				return new Headers({ cookie: agents[name].cookieHeader(), ...extra });
			},
			suspend: (name, tenant = TENANT) =>
				engine
					.query(
						mode === "single"
							? `UPDATE ${engine.tables.user} SET active = FALSE WHERE id = ?`
							: `UPDATE ${engine.tables.membership} SET status = 'suspended' WHERE user_id = ? AND tenant_id = ?`,
						mode === "single" ? [ids[name]] : [ids[name], tenant],
					)
					.then(() => undefined),
			reinstate: (name, tenant = TENANT) =>
				engine
					.query(
						mode === "single"
							? `UPDATE ${engine.tables.user} SET active = TRUE WHERE id = ?`
							: `UPDATE ${engine.tables.membership} SET status = 'active' WHERE user_id = ? AND tenant_id = ?`,
						mode === "single" ? [ids[name]] : [ids[name], tenant],
					)
					.then(() => undefined),
			async createDocument(id, owner = "owner", tenant = TENANT) {
				await engine.query(
					`INSERT INTO ${dialect === "sqlite" ? "documents" : "app.documents"}(tenant_id, id, version) VALUES (?, ?, '1')`,
					[tenant, id],
				);
				const adapter = built.adapters.document as unknown as {
					initializeResource(input: object): Promise<string>;
				};
				const result = await adapter.initializeResource({
					tenantId: tenant,
					resourceId: id,
					actor: { type: "user", id: ids[owner] },
					owner: { type: "user", id: ids[owner] },
					occurredAt: new Date(),
				});
				if (result !== "applied") throw new Error(`initialize: ${result}`);
				return { type: "document", id };
			},
		};
		await run(world);
	} finally {
		useAdmissionHook(undefined);
		await kit?.close();
		await engine.close();
	}
}

/* ------------------------------------------------------------------------------ helpers */

async function rejection(promise: unknown): Promise<any> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}

function thrown(run: () => unknown): any {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}

const code = (run: () => unknown) => (thrown(run) as { code?: string }).code;

async function expectRefusal(
	response: { status: number; body: unknown; response: Response },
	name: WireRefusalName,
) {
	const refusal = WIRE_REFUSALS[name];
	expect(response.status).toBe(refusal.status);
	expect(response.body).toEqual({ error: { code: refusal.code, message: refusal.message } });
	expect(decodeErrorEnvelope(response.body)).toEqual(response.body as never);
	expectFixedHeaders(response.response);
}

function expectFixedHeaders(response: Response) {
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.get("x-content-type-options")).toBe("nosniff");
	expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
	for (const [name] of response.headers) expect(name.startsWith("x-rolebook-")).toBe(false);
}

const discover = (agent: Agent, headers: Record<string, string> = {}) =>
	agent.json("/rolebook/scope", { headers });

const permissions = (agent: Agent, headers: Record<string, string> = {}) =>
	agent.sharing("sharing.permissions", { resource: { type: "document", id: "doc-1" } }, headers);

const readScope = (world: World, name: Name, tenant = TENANT) => ({
	"x-rolebook-actor": world.ids[name],
	"x-rolebook-tenant": tenant,
});

/** A plugin whose before-hook makes the authoritative session lookup itself throw. */
function sessionFault(state: { failing: boolean }, fault: Error) {
	return {
		id: "test-session-fault",
		hooks: {
			before: [
				{
					matcher: (ctx: { readonly path?: string }) =>
						state.failing && typeof ctx.path === "string" && ctx.path.startsWith("/rolebook/"),
					handler: createAuthMiddleware(async (ctx) => {
						Object.defineProperty(ctx.context, "session", {
							configurable: true,
							get: () => null,
							set: () => {
								throw fault;
							},
						});
					}),
				},
			],
		},
	};
}

/**
 * The typed helper of a `membership-table` world: the worlds build Better Auth with loosely typed
 * plugins, so the mode marker is restored here (the typecheck file covers the inference itself).
 */
const tableHelper = (auth: Auth) =>
	getRolebookTenancy(auth) as unknown as {
		readonly forRequest: TenancyForRequest<
			"membership-table",
			ReturnType<ReturnType<typeof getRolebookTenancy<Auth>>["forRequest"]>
		>;
	};

/* ------------------------------------------------------------------------------ suites */

for (const dialect of DIALECTS)
	for (const mode of MODES)
		describe(`tenancy server: ${dialect} × ${mode}`, () => {
			const world = (run: (w: World) => Promise<void>, input: Partial<WorldInput> = {}) =>
				withWorld(dialect, { mode, ...input }, run);

			test("A: registration, binding and option capture", () =>
				world(async (w) => {
					const before = Reflect.ownKeys(w.kit);
					const endpoints = Object.keys(w.plugin.endpoints).sort();
					expect(endpoints).toEqual(
						[
							"rolebookAuditHistory",
							"rolebookAuthorize",
							"rolebookDescribeAccess",
							"rolebookDescribeAccessDetails",
							"rolebookDescribeInheritedAccess",
							"rolebookExecute",
							"rolebookExecuteIfUnchanged",
							"rolebookExplain",
							"rolebookListAccessible",
							"rolebookPermissions",
							"rolebookScope",
							"rolebookSession",
						].sort(),
					);
					expect(w.plugin.hooks.after).toEqual([]);
					expect(Reflect.ownKeys(w.plugin.options)).toEqual(["kit"]);
					expect(w.plugin.options.kit).toBe(w.kit as never);
					// The private binding: kit, mode and the captured authorizer, never on the kit.
					const bound = reconciliationBindingOf(w.plugin);
					expect(bound).toEqual({ kit: w.kit, mode, authorizeReconciliation: undefined });
					expect(Object.isFrozen(bound)).toBe(true);
					expect(code(() => reconciliationBindingOf({}))).toBe("FOREIGN_KIT");
					expect(code(() => reconciliationBindingOf(rolebook))).toBe("FOREIGN_KIT");
					const authorizer: RolebookAuthorizeReconciliation = async () => false as const;
					const withAuthorizer = rolebookTenancy(w.kit, { authorizeReconciliation: authorizer });
					expect(reconciliationBindingOf(withAuthorizer).authorizeReconciliation).toBe(authorizer);
					expect(Reflect.ownKeys(w.kit)).toEqual(before);
					expect(rolebookTenancy(w.kit, undefined as never).options.kit).toBe(w.kit);
					expect(rolebook(w.kit, Object.create(null)).id).toBe("rolebook");

					// Every refused shape is INVALID_OPTIONS, and no trap or getter ever runs.
					const traps: string[] = [];
					const invalid = (options: unknown) => code(() => rolebook(w.kit, options as never));
					const proxy = new Proxy(
						{},
						{
							get: () => traps.push("get"),
							has: () => !!traps.push("has"),
							ownKeys: () => {
								traps.push("ownKeys");
								return [];
							},
							getPrototypeOf: () => {
								traps.push("proto");
								return Object.prototype;
							},
						},
					);
					const accessor = Object.defineProperty({}, "authorizeReconciliation", {
						enumerable: true,
						get: () => traps.push("getter"),
					});
					const hidden = Object.defineProperty({}, "authorizeReconciliation", {
						enumerable: false,
						value: () => false,
					});
					const proxiedFunction = new Proxy(() => false, {
						apply: () => traps.push("apply"),
					});
					// An object whose prototype is neither Object.prototype nor null.
					const classInstance = Object.create(Object.create(null) as object) as object;
					for (const options of [
						null,
						1,
						"x",
						() => ({}),
						[],
						proxy,
						classInstance,
						{ memberRemoval: "revoke" },
						{ memberRemoval: "retain" },
						{ memberRemoval: undefined },
						{ tenantId: TENANT },
						{ mode: "single" },
						{ other: 1 },
						{ [Symbol("key")]: 1 },
						accessor,
						hidden,
						{ authorizeReconciliation: 1 },
						{ authorizeReconciliation: proxiedFunction },
						Object.create({ authorizeReconciliation: () => false }),
						...(mode === "single" ? [{ resolveTenant: () => TENANT }] : []),
						...(mode === "membership-table"
							? [
									{ resolveTenant: 1 },
									{ resolveTenant: {} },
									{ resolveTenant: proxiedFunction },
									Object.defineProperty({}, "resolveTenant", {
										enumerable: true,
										get: () => traps.push("resolver getter"),
									}),
								]
							: []),
					])
						expect(invalid(options)).toBe("INVALID_OPTIONS");
					expect(traps).toEqual([]);
					expect(
						(thrown(() => rolebook(w.kit, { memberRemoval: "retain" } as never)) as Error).message,
					).toContain("organization-only");

					// Mutating the caller's options after registration changes nothing.
					if (mode === "membership-table") {
						const calls: string[] = [];
						const options: Record<string, unknown> = {
							resolveTenant: () => {
								calls.push("original");
								return OTHER_TENANT;
							},
						};
						const plugin = rolebook(w.kit, options as never);
						options.resolveTenant = () => {
							calls.push("replaced");
							return TENANT;
						};
						const auth = w.makeAuth([plugin]);
						const scope = await getRolebook(auth).forRequest(w.headers("owner"));
						expect(scope.tenant).toBe(OTHER_TENANT);
						expect(calls).toEqual(["original"]);
					}
					// Registration ran no resolver.
					expect(w.resolver.calls).toEqual([]);
				}));

			test("B: init refusals, and migrations only after a successful bound init", () =>
				world(async (w) => {
					const initCode = async (auth: { readonly $context: Promise<unknown> }) =>
						((await rejection(auth.$context)) as { code?: string }).code;
					const fresh = () => rolebook(w.kit);
					expect(await initCode(w.makeAuth([organization(), fresh()]))).toBe(
						"BETTER_AUTH_INCOMPATIBLE",
					);
					expect(await initCode(w.makeAuth([fresh(), fresh()]))).toBe("BETTER_AUTH_INCOMPATIBLE");
					expect(
						await initCode(w.makeAuth([fresh()], { advanced: { database: { joins: true } } })),
					).toBe("ADAPTER_UNSUPPORTED");
					expect(
						await initCode(w.makeAuth([fresh()], { user: { modelName: "people" } }) as never),
					).toBe("IDENTITY_SCHEMA_MISMATCH");
					expect(
						await initCode(
							w.makeAuth([fresh()], {
								user: { fields: { email: "mail" } },
							}) as never,
						),
					).toBe("IDENTITY_SCHEMA_MISMATCH");
					const own = Object.values(w.kit.schema)[0]?.modelName as string;
					expect(
						await initCode(w.makeAuth([fresh()], { verification: { modelName: own } }) as never),
					).toBe("MODEL_NAME_COLLISION");
					// A different database object, and an adapter-backed database.
					const other =
						w.dialect === "sqlite"
							? new Database(":memory:")
							: new pg.Pool({ connectionString: POSTGRES_URL });
					try {
						expect(
							await initCode(
								betterAuth({
									baseURL: BASE,
									secret: SECRET,
									logger: { disabled: true },
									database: other as never,
									plugins: [fresh()],
								}),
							),
						).toBe("DATABASE_MISMATCH");
					} finally {
						if (other instanceof Database) other.close();
						else await other.end();
					}
					const { memoryAdapter } = await import("better-auth/adapters/memory");
					expect(
						await initCode(
							betterAuth({
								baseURL: BASE,
								secret: SECRET,
								logger: { disabled: true },
								database: memoryAdapter({}) as never,
								plugins: [fresh()],
							}),
						),
					).toBe("ADAPTER_UNSUPPORTED");

					// A failed init: getRolebookMigrations rejects with that error and runs no DDL.
					const refused = w.makeAuth([organization(), fresh()]);
					expect((await rejection(getRolebookMigrations(refused).apply())).code).toBe(
						"BETTER_AUTH_INCOMPATIBLE",
					);
					// A structural auth without $context, or whose init never ran, gets no plan.
					const structural = { options: { plugins: [fresh()] }, api: {} };
					expect(await rejection(getRolebookMigrations(structural).apply())).toBeInstanceOf(
						TypeError,
					);
					const uninitialized = {
						options: { plugins: [fresh()] },
						api: {},
						$context: Promise.resolve({}),
					};
					expect((await rejection(getRolebookMigrations(uninitialized).apply())).message).toContain(
						"has not initialized",
					);
					// A hand-built entry carrying the bound kit is foreign; no plugin is a TypeError.
					expect(
						code(() =>
							getRolebook({
								options: { plugins: [{ id: "rolebook", options: { kit: w.kit } }] },
								api: {},
							}),
						),
					).toBe("FOREIGN_KIT");
					expect(thrown(() => getRolebook({ options: { plugins: [] }, api: {} }))).toBeInstanceOf(
						TypeError,
					);
					// The world's own auth initialized: its plan applies again idempotently.
					await getRolebookMigrations(w.auth).apply();
				}));

			test("unmodified Better Auth tables before enrollment, and application DDL after arming", () =>
				world(async (w) => {
					const pg = w.dialect === "postgres";
					// session and account kept Better Auth's own cascading foreign keys to "user".
					if (pg)
						expect(
							await w.engine.query(
								`SELECT n.nspname || '.' || r.relname AS child, c.confdeltype AS action FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class r ON r.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace WHERE c.contype = 'f' AND c.confrelid = 'rolebook."user"'::regclass ORDER BY 1`,
							),
						).toEqual([
							{ child: "rolebook.account", action: "c" },
							{ child: "rolebook.session", action: "c" },
						]);
					else
						for (const [table, expected] of [
							["account", [{ table: "user", on_delete: "CASCADE" }]],
							["session", [{ table: "user", on_delete: "CASCADE" }]],
							["verification", []],
						] as const)
							expect(
								(
									await w.engine.query(
										`SELECT "table", on_delete FROM pragma_foreign_key_list('${table}')`,
									)
								).map((row) => ({ table: row.table, on_delete: row.on_delete })),
							).toEqual([...expected]);
					// After arming, the application keeps evolving its schema.
					const app = pg ? "app." : "";
					await w.engine.query(`ALTER TABLE ${w.engine.tables.user} ADD COLUMN nickname TEXT`);
					await w.engine.query(
						`CREATE TABLE ${app}profile(id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES ${w.engine.tables.user}(id) ON DELETE CASCADE)`,
					);
					await w.engine.query(`INSERT INTO ${app}profile(id, user_id) VALUES ('p-owner', ?)`, [
						w.ids.owner,
					]);
					await w.engine.query(`UPDATE ${w.engine.tables.user} SET nickname = 'o' WHERE id = ?`, [
						w.ids.owner,
					]);
					expect(await w.kit.ready()).toBe(true);
					// Discovery, a read and a mutation over HTTP, and the server helper.
					await w.createDocument("doc-1");
					const scope = await discover(w.agents.owner);
					expect(scope.body).toMatchObject({
						status: "ready",
						scope: { actor: w.ids.owner, tenant: TENANT },
					});
					expect((await permissions(w.agents.owner)).status).toBe(200);
					const granted = await w.agents.owner.sharing("sharing.execute", {
						command: {
							kind: "grantRole",
							resource: { type: "document", id: "doc-1" },
							subject: { type: "user", id: w.ids.member },
							role: "viewer",
							idempotencyKey: "ddl-grant",
						},
					});
					expect(granted.body).toMatchObject({ ok: true, code: "APPLIED" });
					const helper = await getRolebook(w.auth).forRequest(w.headers("member"));
					expect(helper.tenant).toBe(TENANT);
					expect(
						await helper.can({ type: "document", id: "doc-1" } as never, "read" as never),
					).toBe(true);
					// Reconciliation: a first admission of a user who signed up after the DDL, then the
					// member's removal.
					const operator = boundOperator(w.kit);
					const late = new Agent(w.auth.handler);
					const signed = await late.json("/sign-up/email", {
						body: { name: "late", email: "late@example.test", password: PASSWORD },
					});
					const lateId = signed.body.user.id as string;
					await w.engine.query(
						`UPDATE ${w.engine.tables.user} SET incarnation = 'inc-late', active = TRUE WHERE id = ?`,
						[lateId],
					);
					if (mode === "membership-table")
						await w.engine.query(
							`INSERT INTO ${w.engine.tables.membership}(tenant_id, user_id, tenure, status) VALUES (?, ?, 'tenure-late', 'active')`,
							[TENANT, lateId],
						);
					expect(await operator.admitFirst({ tenantId: TENANT, subjectId: lateId })).toMatchObject({
						status: "admitted",
					});
					expect((await discover(late)).body).toMatchObject({
						status: "ready",
						scope: { actor: lateId, tenant: TENANT },
					});
					const remove: ReconciliationMandate = {
						tenantId: TENANT,
						subjectId: w.ids.member,
						operationId: "ddl-remove",
						expectedGeneration: w.generations.get(`member:${TENANT}`) as bigint,
						intent: "remove",
						nextM: null,
						nextU: null,
						actor: w.ids.owner,
						actorGeneration: w.generations.get(`owner:${TENANT}`) as bigint,
						oldM: mode === "single" ? null : `tenure-member-${TENANT}`,
						oldU: mode === "single" ? "inc-member" : null,
						permanent: true,
						proof: "event",
						sessionsInvalidated: true,
					};
					expect(await operator.reconcile("start", remove)).toEqual({ status: "blocked" });
					let stepped = await operator.reconcile("step", remove);
					while (stepped.status === "progress") stepped = await operator.reconcile("step", remove);
					expect(stepped).toEqual({ status: "blocked" });
					expect(await operator.reconcile("finish", remove)).toEqual({ status: "retired" });
					expect((await discover(w.agents.member)).body).toEqual({
						status: "no_active_organization",
					});
					// The owner is unaffected.
					expect((await permissions(w.agents.owner)).status).toBe(200);
					expect(w.reports).toEqual([]);
				}));

			test("C/D: discovery and the ten operations over real cookies", () =>
				world(async (w) => {
					const owner = w.agents.owner;
					const scope = await discover(owner);
					expect(scope.status).toBe(200);
					expectFixedHeaders(scope.response);
					const decoded = decodeServerScopeBody(scope.body);
					expect(decoded?.kind).toBe("ready");
					const ready = scope.body as { scope: { actor: string; tenant: string; policy: string } };
					expect(Object.keys(scope.body as object).sort()).toEqual(["scope", "status"]);
					expect(Object.keys(ready.scope).sort()).toEqual(["actor", "policy", "tenant"]);
					expect(ready.scope.actor).toBe(w.ids.owner);
					expect(ready.scope.tenant).toBe(TENANT);
					expect(isBoundPolicyLabel(ready.scope.policy)).toBe(true);
					// Label parity: the frozen bridge's own label for the same admission, and the frozen
					// derivation over SHA-256.
					const admission = await admit(
						w.kit,
						{ actor: w.ids.owner },
						mode === "single" ? { kind: "session" } : { kind: "route", tenantId: TENANT },
					);
					if (admission.status !== "ready") throw new Error("not admitted");
					expect(ready.scope.policy).toBe(scopePolicy(w.kit, admission.ticket));
					for (const vector of BOUND_LABEL_CASES) {
						const digest = createHash("sha256")
							.update(boundPolicyLabelInput(vector.parts))
							.digest();
						expect(formatBoundPolicyLabel(new Uint8Array(digest))).toBe(vector.label);
					}
					// Discovery ignores stale and garbage expectations.
					const stale = await discover(owner, {
						"x-rolebook-actor": "someone-else",
						"x-rolebook-tenant": "",
					});
					expect(stale.body).toEqual(scope.body);
					// No cookie, cross-site.
					await expectRefusal(await discover(new Agent(w.auth.handler)), "noSession");
					await expectRefusal(
						await owner.json("/rolebook/scope", { origin: "https://evil.test" }),
						"csrf",
					);
					// The outsider: no tenant.
					const outsider = await w.agents.outsider.request("/rolebook/scope");
					expect(outsider.status).toBe(200);
					expect(await outsider.text()).toBe(JSON.stringify({ status: "no_active_organization" }));
					// Every direct operation is admitted and answered by the core.
					await w.createDocument("doc-1");
					for (const operation of DIRECT_OPERATIONS) {
						const response = await owner.request(operationPath(operation), {
							method: "POST",
							body: {},
						});
						// The core answered: a refusal from the core carries its own error code, never
						// the router's 404 or a session or readiness refusal.
						const text = await response.text();
						expect([401, 503]).not.toContain(response.status);
						if (response.status === 404) expect(text).toContain("NOT_FOUND_OR_DENIED");
						// GET on an operation path never reaches the handler.
						expect((await owner.request(operationPath(operation), { method: "GET" })).status).toBe(
							404,
						);
					}
					const allowed = await owner.sharing("sharing.authorize", {
						resource: { type: "document", id: "doc-1" },
						action: "read",
					});
					expect(allowed.status).toBe(200);
					expect(allowed.body).toEqual({ allowed: true, code: "ALLOWED" });
					// A body naming another tenant or actor is not a selector.
					const named = await owner.sharing("sharing.authorize", {
						resource: { type: "document", id: "doc-1" },
						action: "read",
						tenantId: OTHER_TENANT,
						actor: { type: "user", id: w.ids.member },
					});
					expect([200, 400]).toContain(named.status);
					// No delegated route on a bound kit; the server-only session is not routed.
					expect(
						(await owner.request("/rolebook/v1/sharing.delegated.check", { body: {} })).status,
					).toBe(404);
					expect((await owner.request("/rolebook/session")).status).toBe(404);
					// The inspection rate-limit rule still matches only sharing.explain.
					const [explain, all] = w.plugin.rateLimit;
					expect(explain?.pathMatcher("/rolebook/v1/sharing.explain")).toBe(true);
					expect(explain?.pathMatcher("/rolebook/v1/sharing.authorize")).toBe(false);
					expect(all?.pathMatcher("/rolebook/v1/sharing.authorize")).toBe(true);
					// Cheap refusals: 400 through auth.api without a request, 403, 415.
					const api = w.auth.api as unknown as Record<string, (input: object) => Promise<Response>>;
					const noRequest = await api.rolebookPermissions?.({ headers: w.headers("owner") });
					expect(noRequest?.status).toBe(400);
					const noRequestScope = await api.rolebookScope?.({ headers: w.headers("owner") });
					expect(noRequestScope?.status).toBe(400);
					await expectRefusal(
						await owner
							.sharing("sharing.permissions", { resource: { type: "document", id: "doc-1" } }, {})
							.then(async () =>
								owner.json("/rolebook/v1/sharing.permissions", {
									method: "POST",
									body: {},
									origin: "https://evil.test",
								}),
							),
						"csrf",
					);
					await expectRefusal(
						await owner.json("/rolebook/v1/sharing.permissions", {
							method: "POST",
							rawBody: "{}",
							headers: { "content-type": "text/plain" },
						}),
						"unsupportedMediaType",
					);
					await expectRefusal(await permissions(new Agent(w.auth.handler)), "noTenantContext");
					await expectRefusal(await permissions(w.agents.outsider), "noTenantContext");
					expect(w.reports).toEqual([]);
				}));

			test("E: expected-scope headers on operations, byte for byte", () =>
				world(
					async (w) => {
						const owner = w.agents.owner;
						// The vectors' current scope: the owner `user_01` in `org_01` (single: the fixed
						// tenant stands in for `org_01`).
						w.resolver.impl = () => READY_SCOPE.tenant;
						const tenant = (value: string) =>
							mode === "single" ? value.replaceAll(READY_SCOPE.tenant, TENANT) : value;
						await w.createDocument("doc-1", "owner", tenantOf(mode));
						for (const vector of EXPECTED_SCOPE_CASES) {
							const headers: Record<string, string> = {};
							if (vector.expected.actor !== null)
								headers["x-rolebook-actor"] = vector.expected.actor;
							if (vector.expected.tenant !== null)
								headers["x-rolebook-tenant"] = tenant(vector.expected.tenant);
							const response = await permissions(owner, headers);
							if (vector.admits) expect(response.status).toBe(200);
							else await expectRefusal(response, "scopeChanged");
						}
						// Two appended actor headers arrive combined and refuse.
						const repeated = new Headers({ "content-type": "application/json", origin: ORIGIN });
						repeated.append("x-rolebook-actor", READY_SCOPE.actor);
						repeated.append("x-rolebook-actor", READY_SCOPE.actor);
						repeated.set("cookie", owner.cookieHeader());
						const combined = await w.auth.handler(
							new Request(`${BASE}/rolebook/v1/sharing.permissions`, {
								method: "POST",
								headers: repeated,
								body: JSON.stringify({ resource: { type: "document", id: "doc-1" } }),
							}),
						);
						expect(combined.status).toBe(401);
						expect(await combined.json()).toEqual({
							error: { code: "UNAUTHENTICATED", message: "Session scope changed" },
						});
						for (const vector of RAW_HEADER_COMPARISON_CASES)
							expect(expectedScopeAdmits(vector.expected, vector.current)).toBe(vector.admits);
						expect(ERROR_ENVELOPE_CASES.map(({ name }) => name).sort()).toEqual(
							Object.keys(WIRE_REFUSALS).sort(),
						);
						// The tenant header naming another tenant the actor also belongs to is refused,
						// never adopted.
						if (mode === "membership-table") {
							const other = await permissions(owner, {
								"x-rolebook-actor": READY_SCOPE.actor,
								"x-rolebook-tenant": OTHER_TENANT,
							});
							await expectRefusal(other, "scopeChanged");
						}
					},
					mode === "membership-table"
						? { ownerId: READY_SCOPE.actor, extraTenant: READY_SCOPE.tenant }
						: { ownerId: READY_SCOPE.actor },
				).then(() => undefined));

			test("F: the authoritative session decides, and a session fault is an internal error", async () => {
				const fault = new Error("session lookup failed");
				const state = { failing: false };
				await world(
					async (w) => {
						const owner = w.agents.owner;
						expect((await discover(owner)).status).toBe(200);
						// Revocation through the store is effective on the very next request.
						const second = new Agent(w.auth.handler);
						const signed = await second.json("/sign-in/email", {
							body: { email: "member@example.test", password: PASSWORD },
						});
						expect(signed.status).toBe(200);
						expect((await discover(second)).status).toBe(200);
						const revoked = await second.json("/revoke-sessions", { method: "POST", body: {} });
						expect(revoked.status).toBe(200);
						await expectRefusal(await discover(second), "noSession");
						await expectRefusal(await permissions(second), "noTenantContext");
						expect(
							await rejection(
								getRolebook(w.auth).forRequest(new Headers({ cookie: second.cookieHeader() })),
							),
						).toBeInstanceOf(RolebookUnauthenticatedError);
						// A session lookup that throws: 500, reported once, after the cheap refusals.
						state.failing = true;
						const reports = w.reports.length;
						const resolved = w.resolver.calls.length;
						await expectRefusal(
							await owner.json("/rolebook/v1/sharing.permissions", {
								method: "POST",
								body: {},
								origin: "https://evil.test",
							}),
							"csrf",
						);
						expect(w.resolver.calls.length).toBe(resolved);
						await expectRefusal(await permissions(owner), "internal");
						await expectRefusal(await discover(owner), "internal");
						expect(w.reports.slice(reports)).toEqual([fault, fault]);
						expect(await rejection(getRolebook(w.auth).forRequest(w.headers("owner")))).toBe(fault);
						// Still 500 after close (the session is read first); 503 with the fault off.
						await w.kit.close();
						await expectRefusal(await permissions(owner), "internal");
						state.failing = false;
						await expectRefusal(await permissions(owner), "schemaUnavailable");
						await expectRefusal(await discover(owner), "schemaUnavailable");
						expect((await rejection(getRolebook(w.auth).forRequest(w.headers("owner")))).code).toBe(
							"KIT_CLOSED",
						);
						expect(
							w.reports.some(
								(error) =>
									(error as Error).message ===
									"Rolebook kit is closed; Sharing operations are refused",
							),
						).toBe(true);
						expect(w.resolver.calls.length).toBe(resolved);
					},
					{ plugins: [sessionFault(state, fault)] },
				);
			});

			test("I: the server helper", () =>
				world(async (w) => {
					const helper = getRolebookTenancy(w.auth);
					const scope = await helper.forRequest(w.headers("owner"));
					expect(Object.isFrozen(scope)).toBe(true);
					expect(Object.keys(scope).sort()).toEqual(["actor", "can", "forTenant", "tenant"]);
					expect(scope.actor).toBe(w.ids.owner);
					expect(scope.tenant).toBe(TENANT);
					const doc = await w.createDocument("doc-1");
					expect(await scope.can(doc as never, "read" as never)).toBe(true);
					expect(
						await scope.can({ type: "document", id: "absent" } as never, "read" as never),
					).toBe(false);
					expect(typeof scope.forTenant().authorize).toBe("function");
					// No cookie: unauthenticated, no resolver call.
					expect(await rejection(helper.forRequest(new Headers()))).toBeInstanceOf(
						RolebookUnauthenticatedError,
					);
					// Expected headers present in the helper's headers must admit the selected scope.
					expect((await helper.forRequest(w.headers("owner", readScope(w, "owner")))).tenant).toBe(
						TENANT,
					);
					for (const extra of [
						{ "x-rolebook-actor": w.ids.member },
						{ "x-rolebook-tenant": OTHER_TENANT },
						{ "x-rolebook-tenant": "" },
					])
						expect(await rejection(helper.forRequest(w.headers("owner", extra)))).toBeInstanceOf(
							RolebookUnauthenticatedError,
						);
					// Headers that look like selectors select nothing.
					const look = await helper.forRequest(
						w.headers("owner", {
							"x-tenant-id": OTHER_TENANT,
							"x-forwarded-host": "globex.example.test",
							referer: `${ORIGIN}/workspaces/${OTHER_TENANT}`,
						}),
					);
					expect(look.tenant).toBe(TENANT);
					// Arity and mode: a TypeError before any I/O.
					const reads: unknown[] = [];
					const spied = {
						options: w.auth.options,
						api: {
							rolebookSession: (input: unknown) => {
								reads.push(input);
								return (
									w.auth.api as unknown as { rolebookSession(i: unknown): unknown }
								).rolebookSession(input);
							},
						},
					};
					const loose = getRolebook(spied) as unknown as {
						forRequest(...args: unknown[]): Promise<unknown>;
					};
					expect(await rejection(loose.forRequest(w.headers("owner"), {}, {}))).toBeInstanceOf(
						TypeError,
					);
					expect(await rejection(loose.forRequest({ cookie: "x" }))).toBeInstanceOf(TypeError);
					if (mode === "single")
						for (const route of [undefined, {}, { tenantId: TENANT }])
							expect(await rejection(loose.forRequest(w.headers("owner"), route))).toBeInstanceOf(
								TypeError,
							);
					expect(reads).toEqual([]);
					// The session endpoint receives exactly { headers }.
					await loose.forRequest(w.headers("owner"));
					expect(reads.length).toBe(1);
					expect(Object.keys(reads[0] as object)).toEqual(["headers"]);
					// A closed kit.
					await w.kit.close();
					expect((await rejection(helper.forRequest(w.headers("owner")))).code).toBe("KIT_CLOSED");
				}));

			test("F9/F10/G4: forged, replayed and mixed session results are unauthenticated", () =>
				world(async (w) => {
					const api = w.auth.api as unknown as {
						rolebookSession(input: unknown): Promise<unknown>;
					};
					const direct = await api.rolebookSession({ headers: w.headers("owner") });
					expect(direct).toEqual({ actor: w.ids.owner });
					expect(Object.isFrozen(direct)).toBe(true);
					expect(await api.rolebookSession({ headers: new Headers() })).toBeNull();
					const replaying = (value: unknown) => ({
						options: w.auth.options,
						api: { rolebookSession: async () => value },
					});
					// A genuine result opens for the call that minted it. A replay, a clone, a forgery and
					// the answer of a direct `auth.api` call do not.
					let sealed: unknown;
					const minting = getRolebook({
						options: w.auth.options,
						api: {
							rolebookSession: async (input: unknown) => {
								sealed = await api.rolebookSession(input);
								return sealed;
							},
						},
					});
					expect((await minting.forRequest(w.headers("owner"))).actor).toBe(w.ids.owner);
					expect(sealed).toEqual({ actor: w.ids.owner });
					for (const forged of [
						sealed,
						direct,
						{ ...(sealed as object) },
						{ actor: w.ids.owner },
						null,
						"x",
					])
						expect(
							await rejection(getRolebook(replaying(forged)).forRequest(new Headers())),
						).toBeInstanceOf(RolebookUnauthenticatedError);
					// A sealed result of another plugin instance on the same kit is refused (G4).
					const other = w.makeAuth([rolebook(w.kit)]);
					const foreignSeal = await (
						other.api as unknown as { rolebookSession(input: unknown): Promise<unknown> }
					).rolebookSession({ headers: w.headers("owner") });
					expect(
						await rejection(getRolebook(replaying(foreignSeal)).forRequest(new Headers())),
					).toBeInstanceOf(RolebookUnauthenticatedError);
					const mixed = { options: w.auth.options, api: other.api };
					expect(await rejection(getRolebook(mixed).forRequest(w.headers("owner")))).toBeInstanceOf(
						RolebookUnauthenticatedError,
					);
					// An after-hook replacing the session result is unauthenticated.
					const forger = {
						id: "test-forger",
						hooks: {
							after: [
								{
									matcher: (ctx: { readonly path?: string }) => ctx.path === "/rolebook/session",
									handler: createAuthMiddleware(async (ctx) => ctx.json({ actor: w.ids.owner })),
								},
							],
						},
					};
					const forged = w.makeAuth([rolebook(w.kit), forger]);
					expect(
						await rejection(getRolebook(forged).forRequest(w.headers("owner"))),
					).toBeInstanceOf(RolebookUnauthenticatedError);
					expect(
						await rejection(
							getRolebook({ options: w.auth.options, api: {} }).forRequest(w.headers("owner")),
						),
					).toBeInstanceOf(TypeError);
				}));

			test("F11: a genuine session result admits only the call that minted it", async () => {
				// `park` keeps the genuine result and answers a plain copy; `swap` answers the parked one.
				const state: { step: "off" | "park" | "swap"; parked: unknown; swaps: number } = {
					step: "off",
					parked: undefined,
					swaps: 0,
				};
				const parker = {
					id: "test-parker",
					hooks: {
						after: [
							{
								matcher: (ctx: { readonly path?: string }) =>
									state.step !== "off" && ctx.path === "/rolebook/session",
								handler: createAuthMiddleware(async (ctx) => {
									if (state.step === "swap") {
										state.swaps++;
										return state.parked;
									}
									state.parked = ctx.context.returned;
									return { ...(state.parked as object) };
								}),
							},
						],
					},
				};
				await world(
					async (w) => {
						const helper = getRolebook(w.auth);
						const refused = async (headers: Headers) =>
							expect(await rejection(helper.forRequest(headers))).toBeInstanceOf(
								RolebookUnauthenticatedError,
							);
						state.step = "park";
						await refused(w.headers("owner"));
						expect(state.parked).toEqual({ actor: w.ids.owner });
						state.step = "swap";
						await refused(w.headers("member"));
						await refused(new Headers());
						await refused(w.headers("owner"));
						await w.engine.query(
							`DELETE FROM ${w.dialect === "sqlite" ? "session" : "rolebook.session"} WHERE ${w.dialect === "sqlite" ? "userId" : '"userId"'} = ?`,
							[w.ids.owner],
						);
						await refused(w.headers("owner"));
						expect(state.swaps).toBe(4);
						state.step = "off";
						expect((await helper.forRequest(w.headers("member"))).actor).toBe(w.ids.member);
					},
					{ plugins: [parker] },
				);
			});

			test("F12: a hook that memoizes the session result across callers fails closed", async () => {
				let armed = false;
				let memo: unknown;
				const minted = Promise.withResolvers<true>();
				const gate = Promise.withResolvers<true>();
				const onSession = (handler: (returned: unknown) => Promise<unknown>) => ({
					matcher: (ctx: { readonly path?: string }) => armed && ctx.path === "/rolebook/session",
					handler: createAuthMiddleware((ctx) => handler(ctx.context.returned)),
				});
				const memoizer = {
					id: "test-memoizer",
					hooks: {
						after: [
							onSession(async (returned) => {
								if (memo !== undefined) return memo;
								memo = returned;
								minted.resolve(true);
								await gate.promise;
								return undefined;
							}),
						],
					},
				};
				await world(
					async (w) => {
						const helper = getRolebook(w.auth);
						armed = true;
						const owner = helper.forRequest(w.headers("owner"));
						await minted.promise;
						// The member is handed the owner's unopened result: refused, and it stays the owner's.
						const member = await rejection(helper.forRequest(w.headers("member")));
						gate.resolve(true);
						expect(member).toBeInstanceOf(RolebookUnauthenticatedError);
						expect((await owner).actor).toBe(w.ids.owner);
						armed = false;
						// Interleaved callers each get their own actor.
						const names = Array.from({ length: 20 }, (_, i) => (i % 2 ? "member" : "owner"));
						const scopes = await Promise.all(
							names.map((name) => helper.forRequest(w.headers(name as Name))),
						);
						expect(scopes.map((scope) => scope.actor)).toEqual(
							names.map((name) => w.ids[name as Name]),
						);
					},
					{ plugins: [memoizer] },
				);
			});

			test("closure, readiness and admission failures are unavailable or internal, never no scope", () =>
				world(async (w) => {
					const { useReadyProbeHook } = await import("../src/factory.js");
					const owner = w.agents.owner;
					await w.createDocument("doc-1");
					// A readiness probe that rejects: 503, the rejection and the reason reported.
					const probeFailure = new Error("probe failed");
					useReadyProbeHook(async () => {
						throw probeFailure;
					});
					try {
						await expectRefusal(await permissions(owner), "schemaUnavailable");
						await expectRefusal(await discover(owner), "schemaUnavailable");
					} finally {
						useReadyProbeHook(undefined);
					}
					expect(w.reports.filter((error) => error === probeFailure).length).toBe(2);
					// Suspension committed between admission and dispatch: never success.
					useAdmissionHook(async () => {
						useAdmissionHook(undefined);
						await w.suspend("owner");
					});
					const raced = await w.agents.owner.sharing("sharing.authorize", {
						resource: { type: "document", id: "doc-1" },
						action: "read",
					});
					expect(JSON.stringify(raced.body)).not.toContain('"allowed":true');
					await w.reinstate("owner");
					// A close between admission and the expected-scope check: 503.
					useAdmissionHook(async () => {
						useAdmissionHook(undefined);
						await w.kit.close();
					});
					await expectRefusal(await permissions(owner), "schemaUnavailable");
				}));

			if (mode === "membership-table") {
				test("H: the resolver is called once per authenticated request with exactly { actor }", () =>
					world(async (w) => {
						const owner = w.agents.owner;
						await discover(owner);
						expect(w.resolver.calls.length).toBe(1);
						const [call] = w.resolver.calls;
						expect(call?.self).toBeUndefined();
						expect(call?.argc).toBe(1);
						expect(call?.input).toEqual({ actor: w.ids.owner });
						expect(Object.isFrozen(call?.input)).toBe(true);
						expect(Reflect.ownKeys(call?.input as object)).toEqual(["actor"]);
						// Never before authentication.
						await discover(new Agent(w.auth.handler));
						await permissions(new Agent(w.auth.handler));
						await owner.json("/rolebook/scope", { origin: "https://evil.test" });
						expect(w.resolver.calls.length).toBe(1);
						// Sync and async answers, and an explicit other tenant.
						w.resolver.impl = async () => OTHER_TENANT;
						expect(
							((await discover(owner)).body as { scope: { tenant: string } }).scope.tenant,
						).toBe(OTHER_TENANT);
						w.resolver.impl = () => null;
						expect((await discover(owner)).body).toEqual({ status: "no_active_organization" });
						w.resolver.impl = () => undefined;
						await expectRefusal(await permissions(owner), "noTenantContext");
						// Invalid answers: no scope plus one sanitized report each.
						const invalid = [1, {}, "", "t".repeat(129), " t", "café", new String("t"), true];
						for (const value of invalid) {
							w.resolver.impl = () => value;
							const reports = w.reports.length;
							expect((await discover(owner)).body).toEqual({ status: "no_active_organization" });
							await expectRefusal(await permissions(owner), "noTenantContext");
							const added = w.reports.slice(reports) as Error[];
							expect(added.length).toBe(2);
							for (const error of added) {
								expect(error).toBeInstanceOf(TypeError);
								expect(error.message).toBe("resolveTenant returned an invalid tenant id");
							}
							// The helper reports nothing: the caller owns the refusal.
							expect(
								await rejection(getRolebook(w.auth).forRequest(w.headers("owner"))),
							).toBeInstanceOf(RolebookUnauthenticatedError);
							expect(w.reports.length).toBe(reports + 2);
						}
						// A tenant the actor does not belong to grants nothing.
						w.resolver.impl = () => "initech";
						expect((await discover(owner)).body).toEqual({ status: "no_active_organization" });
						w.resolver.impl = () => TENANT;
						expect((await discover(w.agents.outsider)).body).toEqual({
							status: "no_active_organization",
						});
						// A throw or rejection is internal, reported once with the resolver's own error.
						// A configuration code on it is about some other kit, not this open and ready one.
						const plain = new Error("resolver failed");
						for (const [failure, impl] of [
							plain,
							new RolebookConfigurationError("KIT_CLOSED", "another kit"),
							new RolebookConfigurationError("MIGRATIONS_PENDING", "another kit"),
						].flatMap((failure) => [
							[
								failure,
								() => {
									throw failure;
								},
							] as const,
							[
								failure,
								async () => {
									throw failure;
								},
							] as const,
						])) {
							w.resolver.impl = impl;
							const reports = w.reports.length;
							await expectRefusal(await discover(owner), "internal");
							await expectRefusal(await permissions(owner), "internal");
							expect(w.reports.slice(reports)).toEqual([failure, failure]);
							expect(await rejection(getRolebook(w.auth).forRequest(w.headers("owner")))).toBe(
								failure,
							);
						}
						// A resolver that closes the kit: unavailable.
						w.resolver.impl = async () => {
							await w.kit.close();
							return TENANT;
						};
						await expectRefusal(await discover(owner), "schemaUnavailable");
					}));

				test("I: explicit routes in membership-table mode", () =>
					world(async (w) => {
						const helper = tableHelper(w.auth);
						const routed = await helper.forRequest(w.headers("owner"), { tenantId: OTHER_TENANT });
						expect(routed.tenant).toBe(OTHER_TENANT);
						expect(w.resolver.calls).toEqual([]);
						expect((await helper.forRequest(w.headers("owner"))).tenant).toBe(TENANT);
						expect(w.resolver.calls.length).toBe(1);
						// A route to a tenant the actor is not bound in.
						expect(
							await rejection(helper.forRequest(w.headers("member"), { tenantId: OTHER_TENANT })),
						).toBeInstanceOf(RolebookUnauthenticatedError);
						// Eager capture: mutating the route after the call changes nothing.
						const route = { tenantId: OTHER_TENANT };
						const pending = helper.forRequest(w.headers("owner"), route);
						route.tenantId = TENANT;
						expect((await pending).tenant).toBe(OTHER_TENANT);
						// Shapes: TypeError, strings: unauthenticated; zero session reads, no fallback.
						const reads: unknown[] = [];
						const spied = getRolebook({
							options: w.auth.options,
							api: {
								rolebookSession: (input: unknown) => {
									reads.push(input);
									return (
										w.auth.api as unknown as { rolebookSession(i: unknown): unknown }
									).rolebookSession(input);
								},
							},
						}) as unknown as { forRequest(...args: unknown[]): Promise<unknown> };
						const getterCalls: string[] = [];
						const shapes: unknown[] = [
							Object.defineProperty({}, "tenantId", {
								enumerable: true,
								get: () => {
									getterCalls.push("get");
									return TENANT;
								},
							}),
							new Proxy(
								{ tenantId: TENANT },
								{
									get: () => {
										getterCalls.push("proxy");
										return TENANT;
									},
								},
							),
							{ tenantId: TENANT, actor: w.ids.owner },
							{ tenantId: TENANT, [Symbol("x")]: 1 },
							Object.create({ tenantId: TENANT }),
							Object.defineProperty({}, "tenantId", { enumerable: false, value: TENANT }),
							[TENANT],
							null,
							undefined,
							{},
							{ tenantId: 1 },
							{ tenantId: new String(TENANT) },
							new (class Route {
								tenantId = TENANT;
							})(),
						];
						for (const shape of shapes)
							expect(await rejection(spied.forRequest(w.headers("owner"), shape))).toBeInstanceOf(
								TypeError,
							);
						for (const tenantId of ["", "t".repeat(129), ` ${TENANT}`, "café"])
							expect(
								await rejection(spied.forRequest(w.headers("owner"), { tenantId })),
							).toBeInstanceOf(RolebookUnauthenticatedError);
						expect(getterCalls).toEqual([]);
						expect(reads).toEqual([]);
						expect(w.resolver.calls.length).toBe(1);
						// The route never reaches the session endpoint.
						await spied.forRequest(
							w.headers("owner"),
							Object.assign(Object.create(null), { tenantId: TENANT }),
						);
						expect(reads.length).toBe(1);
						expect(Object.keys(reads[0] as object)).toEqual(["headers"]);
						expect([...(reads[0] as { headers: Headers }).headers.keys()]).toEqual(["cookie"]);
						// Suspension after forRequest returned: the next facade use refuses.
						const scope = await helper.forRequest(w.headers("owner"), { tenantId: TENANT });
						await w.createDocument("doc-1");
						expect(
							await scope.can({ type: "document", id: "doc-1" } as never, "read" as never),
						).toBe(true);
						await w.suspend("owner");
						const after = await scope
							.can({ type: "document", id: "doc-1" } as never, "read" as never)
							.catch((error: unknown) => error);
						expect(after).not.toBe(true);
					}));

				test("I3: a route-only plugin has no candidate over HTTP", () =>
					world(
						async (w) => {
							await w.createDocument("doc-1");
							expect((await discover(w.agents.owner)).body).toEqual({
								status: "no_active_organization",
							});
							await expectRefusal(await permissions(w.agents.owner), "noTenantContext");
							const helper = tableHelper(w.auth);
							expect(await rejection(helper.forRequest(w.headers("owner")))).toBeInstanceOf(
								RolebookUnauthenticatedError,
							);
							expect(
								(await helper.forRequest(w.headers("owner"), { tenantId: TENANT })).tenant,
							).toBe(TENANT);
							expect(w.reports).toEqual([]);
						},
						{ resolver: false },
					));

				test("G: two plugin instances on one kit keep their own resolvers", () =>
					world(async (w) => {
						const callsB: string[] = [];
						const pluginB = rolebook(w.kit, {
							resolveTenant: ({ actor }: { actor: string }) => {
								callsB.push(actor);
								return OTHER_TENANT;
							},
						} as never);
						const authB = w.makeAuth([pluginB]);
						const agentB = new Agent(authB.handler);
						for (const [name, value] of w.agents.owner.cookies) agentB.cookies.set(name, value);
						await w.createDocument("doc-a", "owner", TENANT);
						await w.createDocument("doc-b", "owner", OTHER_TENANT);
						const [a, b] = await Promise.all([discover(w.agents.owner), discover(agentB)]);
						expect((a.body as { scope: { tenant: string } }).scope.tenant).toBe(TENANT);
						expect((b.body as { scope: { tenant: string } }).scope.tenant).toBe(OTHER_TENANT);
						const results = await Promise.all(
							Array.from({ length: 6 }, (_, index) =>
								index % 2 === 0
									? w.agents.owner.sharing("sharing.authorize", {
											resource: { type: "document", id: "doc-a" },
											action: "read",
										})
									: agentB.sharing("sharing.authorize", {
											resource: { type: "document", id: "doc-b" },
											action: "read",
										}),
							),
						);
						for (const result of results)
							expect(result.body).toEqual({ allowed: true, code: "ALLOWED" });
						expect(w.resolver.calls.length).toBe(4);
						expect(callsB.length).toBe(4);
						expect((await getRolebook(w.auth).forRequest(w.headers("owner"))).tenant).toBe(TENANT);
						expect((await getRolebook(authB).forRequest(w.headers("owner"))).tenant).toBe(
							OTHER_TENANT,
						);
						// A third instance with no resolver, created last, changes neither.
						const authC = w.makeAuth([rolebook(w.kit)]);
						expect(
							(await getRolebook(authC)
								.forRequest(w.headers("owner"))
								.catch((e) => e)) instanceof RolebookUnauthenticatedError,
						).toBe(true);
						expect((await getRolebook(w.auth).forRequest(w.headers("owner"))).tenant).toBe(TENANT);
						// One plugin object in two Better Auth instances: one configuration.
						const authB2 = w.makeAuth([pluginB]);
						expect((await getRolebook(authB2).forRequest(w.headers("owner"))).tenant).toBe(
							OTHER_TENANT,
						);
					}));

				test("K: the 2B transport round trip", () =>
					world(async (w) => {
						const owner = w.agents.owner;
						const $fetch = async (
							path: string,
							init: {
								method: string;
								headers: Record<string, string>;
								onRequest?: (c: { url: string }) => void;
							},
						) => {
							const url = `${BASE}${path}`;
							init.onRequest?.({ url });
							const response = await owner.request(path, {
								method: init.method,
								headers: init.headers,
							});
							const text = await response.text();
							const body = text ? JSON.parse(text) : null;
							return response.ok
								? { data: body, error: null }
								: { data: null, error: { status: response.status, ...body?.error } };
						};
						const ready = await fetchScope($fetch as never);
						expect(ready.kind).toBe("ready");
						if (ready.kind !== "ready") throw new Error("not ready");
						expect(ready.sharingBase.endsWith("/rolebook")).toBe(true);
						expect(decodeServerScopeBody({ status: "ready", scope: ready.scope })?.kind).toBe(
							"ready",
						);
						await w.createDocument("doc-1");
						let unauthenticated = 0;
						const sent: Headers[] = [];
						const client = sharingClientFor(
							ready.scope,
							ready.sharingBase,
							() => {
								unauthenticated += 1;
							},
							async (input, init) => {
								const headers = new Headers(init.headers);
								headers.set("cookie", owner.cookieHeader());
								headers.set("origin", ORIGIN);
								sent.push(headers);
								return w.auth.handler(new Request(input, { ...init, headers }));
							},
						) as unknown as {
							authorize(input: object): Promise<{ allowed: boolean }>;
						};
						expect(
							(
								await client.authorize({
									resource: { type: "document", id: "doc-1" },
									action: "read",
								})
							).allowed,
						).toBe(true);
						expect(sent[0]?.get("x-rolebook-actor")).toBe(ready.scope.actor);
						expect(sent[0]?.get("x-rolebook-tenant")).toBe(ready.scope.tenant);
						// A server-side switch: the old scope is refused once, the next read is fresh.
						w.resolver.impl = () => OTHER_TENANT;
						const stale = await client
							.authorize({ resource: { type: "document", id: "doc-1" }, action: "read" })
							.catch((error: unknown) => error);
						expect((stale as { status?: number }).status).toBe(401);
						expect(unauthenticated).toBe(1);
						const fresh = await fetchScope($fetch as never);
						expect(fresh.kind === "ready" && fresh.scope.tenant).toBe(OTHER_TENANT);
						// The label follows the deployment and the actor's generation, not the tenant.
						expect(fresh.kind === "ready" && isBoundPolicyLabel(fresh.scope.policy)).toBe(true);
						w.resolver.impl = () => null;
						expect((await fetchScope($fetch as never)).kind).toBe("no_active_organization");
						w.resolver.impl = () => {
							throw new Error("boom");
						};
						expect(await fetchScope($fetch as never)).toEqual({
							kind: "unavailable",
							code: "INTERNAL",
						});
						w.resolver.impl = () => TENANT;
						owner.cookies.clear();
						expect((await fetchScope($fetch as never)).kind).toBe("signed_out");
						for (const [name, value] of w.agents.member.cookies) owner.cookies.set(name, value);
						await w.kit.close();
						expect(await fetchScope($fetch as never)).toEqual({
							kind: "unavailable",
							code: "SHARING_SCHEMA_UNAVAILABLE",
						});
					}));
			}

			test("J: status precedence", async () => {
				const fault = new Error("session lookup failed");
				const state = { failing: false };
				await world(
					async (w) => {
						const owner = w.agents.owner;
						await w.createDocument("doc-1");
						const stale = { "x-rolebook-actor": "stale" };
						// cross-site + wrong content type + no session: 403.
						await expectRefusal(
							await new Agent(w.auth.handler).json("/rolebook/v1/sharing.permissions", {
								method: "POST",
								rawBody: "x",
								headers: { "content-type": "text/plain" },
								origin: "https://evil.test",
							}),
							"csrf",
						);
						// wrong content type + no session: 415.
						await expectRefusal(
							await new Agent(w.auth.handler).json("/rolebook/v1/sharing.permissions", {
								method: "POST",
								rawBody: "x",
								headers: { "content-type": "text/plain" },
							}),
							"unsupportedMediaType",
						);
						// no session + stale headers: 401 no tenant.
						await expectRefusal(
							await permissions(new Agent(w.auth.handler), stale),
							"noTenantContext",
						);
						// session ok + no tenant + stale headers: 401 no tenant.
						await expectRefusal(await permissions(w.agents.outsider, stale), "noTenantContext");
						// session ok + tenant ok + stale headers: scope changed.
						await expectRefusal(await permissions(owner, stale), "scopeChanged");
						// all ok + malformed body: the core's 400.
						const malformed = await owner.json("/rolebook/v1/sharing.permissions", {
							method: "POST",
							rawBody: "{",
							headers: { "content-type": "application/json" },
						});
						expect(malformed.status).toBe(400);
						// session fault + closed kit: 500 (the session read comes first).
						state.failing = true;
						await w.kit.close();
						await expectRefusal(await permissions(owner, stale), "internal");
						state.failing = false;
						// session ok + closed kit + stale headers: 503.
						await expectRefusal(await permissions(owner, stale), "schemaUnavailable");
						// no session + closed kit: 401.
						await expectRefusal(await permissions(new Agent(w.auth.handler)), "noTenantContext");
					},
					{ plugins: [sessionFault(state, fault)] },
				);
			});
		});

function tenantOf(mode: WorldMode): string {
	return mode === "single" ? TENANT : READY_SCOPE.tenant;
}

/* ------------------------------------------------------------------------------ organization */

describe("organization kits keep their behavior", () => {
	test("D7: rolebook(kit) refuses the bound-only keys; the helper refuses a route", async () => {
		const setup = await sqliteSetup();
		try {
			await migrateSqlite(setup);
			for (const options of [
				{ resolveTenant: () => "t" },
				{ resolveTenant: undefined },
				{ authorizeReconciliation: () => false },
				{ authorizeReconciliation: undefined },
			])
				expect(thrown(() => rolebook(setup.kit, options as never))).toBeInstanceOf(TypeError);
			expect(rolebook(setup.kit, { memberRemoval: "retain" }).hooks.after).toEqual([]);
			expect(rolebook(setup.kit).hooks.after.length).toBe(1);
			expect(code(() => rolebook({} as never))).toBe("FOREIGN_KIT");
			const helper = getRolebook(setup.auth) as unknown as {
				forRequest(...args: unknown[]): Promise<unknown>;
			};
			for (const route of [undefined, {}, { tenantId: "t" }])
				expect(await rejection(helper.forRequest(new Headers(), route))).toBeInstanceOf(TypeError);
			expect(await rejection(helper.forRequest(new Headers()))).toBeInstanceOf(
				RolebookUnauthenticatedError,
			);
		} finally {
			const { cleanupAll } = await import("./harness.js");
			await cleanupAll();
		}
	});
});

describe("organization kits keep their behavior: L3", () => {
	test("L3: discovery, an operation, the helper, member removal and a closed kit, with no ledger", async () => {
		const sinkFailures: unknown[] = [];
		const setup = await sqliteSetup({
			// A rejecting sink: the rejection is swallowed, never unhandled, and the answer stands.
			onInternalError: (error: unknown) => {
				sinkFailures.push(error);
				return Promise.reject(new Error("sink down"));
			},
		} as never);
		try {
			await migrateSqlite(setup);
			const owner = new Agent(setup.auth.handler);
			const member = new Agent(setup.auth.handler);
			await signUp(owner, "owner", "owner@example.test");
			const joined = await signUp(member, "member", "member@example.test");
			const org = await createOrganization(owner, "Acme", "acme");
			await setActive(owner, org.id);
			await inviteAndAccept(owner, member, org.id, "member@example.test");
			const scope = await owner.json("/rolebook/scope");
			expect(scope.status).toBe(200);
			expect(scope.body).toMatchObject({ status: "ready", scope: { tenant: org.id } });
			const project = { type: "project", id: "p-1" } as const;
			expect(
				(await owner.sharing("sharing.authorize", { resource: project, action: "read" })).body,
			).toMatchObject({ allowed: false });
			const helper = await getRolebook(setup.auth).forRequest(
				new Headers({ cookie: owner.cookieHeader() }),
			);
			expect(helper.tenant).toBe(org.id);
			expect(await helper.can(project as never, "read" as never)).toBe(false);
			expect(typeof helper.forTenant().authorize).toBe("function");
			// The member-removal hook runs after the organization plugin's own removal.
			const removed = await owner.json("/organization/remove-member", {
				body: { memberIdOrEmail: joined.email, organizationId: org.id },
			});
			expect(removed.status).toBe(200);
			// No ledger table exists, and none was needed.
			expect(
				setup.database
					.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'rb_%' OR name LIKE 'rblm_%'")
					.all(),
			).toEqual([]);
			// One plugin object in two Better Auth instances with the same removal handlers.
			const plugin = rolebook(setup.kit);
			const { createAuth } = await import("./harness.js");
			for (let index = 0; index < 2; index++)
				await createAuth(setup.kit, setup.database, { plugins: [organization(), plugin] }).$context;
			// Init refusals on the organization path: stateless sessions and an adapter.
			const stateless = betterAuth({
				baseURL: BASE,
				secret: SECRET,
				logger: { disabled: true },
				plugins: [organization(), rolebook(setup.kit)],
			});
			expect(((await rejection(stateless.$context)) as { code?: string }).code).toBe(
				"STATELESS_SESSIONS_UNSUPPORTED",
			);
			const { memoryAdapter } = await import("better-auth/adapters/memory");
			const adapted = createAuth(setup.kit, setup.database, { database: memoryAdapter({}) });
			expect(((await rejection(adapted.$context)) as { code?: string }).code).toBe(
				"ADAPTER_UNSUPPORTED",
			);
			// A closed kit: operations are unavailable, reported to the rejecting sink.
			await setup.kit.close();
			await expectRefusal(
				await owner.sharing("sharing.authorize", { resource: project, action: "read" }),
				"schemaUnavailable",
			);
			await new Promise((resolve) => setImmediate(resolve));
			expect(sinkFailures.length).toBeGreaterThanOrEqual(1);
		} finally {
			const { cleanupAll } = await import("./harness.js");
			await cleanupAll();
		}
	});
});

/* ------------------------------------------------------------------------------ module surface */

describe("module surface", () => {
	test("L1: tenancy-server.ts imports neither the plugin, the helpers, the root nor a browser module", () => {
		const source = readFileSync(join(import.meta.dir, "../src/tenancy-server.ts"), "utf8");
		const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
		for (const forbidden of ["./plugin.js", "./helpers.js", "./index.js"])
			expect(imports).not.toContain(forbidden);
		for (const specifier of imports) {
			expect(specifier?.startsWith("./client")).toBe(false);
			expect(specifier?.startsWith("./react")).toBe(false);
			expect(specifier?.startsWith("./membership-")).toBe(false);
			expect(specifier?.includes("drizzle") || specifier?.includes("prisma")).toBe(false);
		}
	});

	test("L2: the root entry's runtime exports grow by getRolebookMembership only", async () => {
		const root = await import("../src/index.js");
		expect(Object.keys(root).sort()).toEqual([
			"BetterAuthCoreConfigurationError",
			"RolebookConfigurationError",
			"RolebookUnauthenticatedError",
			"buildBetterAuthBindInput",
			"createBetterAuthCoreBinding",
			"createBetterAuthSharing",
			"getRolebook",
			"getRolebookMembership",
			"getRolebookMigrations",
			"parseBetterAuthMemberRoles",
			"removeMemberAccess",
			"rolebook",
		]);
		expect("rolebookTenancy" in root).toBe(false);
		expect("getRolebookTenancy" in root).toBe(false);
		expect(RolebookConfigurationError).toBe(root.RolebookConfigurationError);
	});
});
