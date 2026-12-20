/**
 * Publish 1 end to end, through the public entries only: `single` and `membership-table` kits on
 * SQLite (a canonical temporary WAL file) and PostgreSQL (a scratch database, gated on
 * `ROLEBOOK_POSTGRES_TEST_URL`), each starting from empty tables.
 *
 * Order, as an application deploys: application tables, the kit (`createSqliteBetterAuthSharing`,
 * `createPostgresBetterAuthSharing` or `createBetterAuthSharing`), `rolebook(kit)`, Better Auth's own
 * migrations, a user who signs up before enrollment, `getRolebookMigrations(auth).apply()`,
 * `getRolebookMembership(auth).enroll()`, then scope discovery over HTTP and
 * `getRolebook(auth).forRequest`.
 *
 * Arming the kit with its reconciliation seal has no public command yet. The cells pin that every
 * effect and `admitFirst()` refuse on an unarmed kit, then arm through the internal operator
 * (`armInternally`, the only non-public step) to show the rest of the path: a later sign-up admitted
 * with `admitFirst()`, a resource initialized and read. On PostgreSQL a separate least-privileged
 * runtime role (no DDL, no ownership) then serves the same requests through its own kit.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";
import {
	type AnyBetterAuthSharingKit,
	createBetterAuthSharing,
	getRolebook,
	getRolebookMembership,
	getRolebookMigrations,
	RolebookConfigurationError,
	RolebookUnauthenticatedError,
	rolebook,
} from "../src/index.js";
import { createPostgresBetterAuthSharing } from "../src/postgres.js";
import { createSqliteBetterAuthSharing } from "../src/sqlite.js";
import { Agent, BASE, ORIGIN, SECRET } from "./harness.js";
import { POSTGRES_URL } from "./pg.js";
import {
	invitationTokens,
	listingKey,
	rawPolicy,
	resourceConfiguration,
	SETTINGS,
	sqliteDescriptor,
} from "./tenancy-fixture.js";

setDefaultTimeout(120_000);

const REQUIRED = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (REQUIRED && POSTGRES_URL === undefined)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");

type Mode = "single" | "membership-table";
type Dialect = "sqlite" | "postgres";
type Row = Record<string, unknown>;

const TENANT = "acme";
const OTHER = "globex";
const PASSWORD = "correct-horse-battery-staple";
const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };
const SEARCH_PATH = "-c search_path=auth,pg_catalog";

/** Better Auth's user fields the kits read: the account incarnation and the eligibility flag. */
const USER_FIELDS = {
	additionalFields: {
		incarnation: { type: "string", required: false, input: false },
		active: { type: "boolean", required: false, input: false },
	},
} as const;

const singleTenancy = {
	mode: "single",
	tenantId: TENANT,
	user: { incarnation: "incarnation", eligibility: { column: "active", equals: true } },
} as const;

const MEMBERSHIP = {
	table: "membership",
	tenant: "tenant_id",
	subject: "user_id",
	tenure: "tenure",
	eligibility: { column: "status", equals: "active" },
} as const;

/** SQLite's membership relation is always in `main`; PostgreSQL's names its schema. */
const sqliteMembershipTenancy = { mode: "membership-table", membership: MEMBERSHIP } as const;
const postgresMembershipTenancy = {
	mode: "membership-table",
	membership: { ...MEMBERSHIP, schema: "org" },
} as const;

const common = (seed: number) => ({
	definition: { policy: rawPolicy() as never, resources: { document: resourceConfiguration() } },
	invitationTokens,
	listingCursorKey: listingKey(seed),
	sharingOptions: { mutationRetries: 2, mutationBackoffMs: () => 0 },
	deploymentId: "deployment-p1",
});

/** One engine: an empty database, its query function, the kit and the internal arming step. */
interface Engine {
	readonly dialect: Dialect;
	readonly database: unknown;
	query(sql: string, values?: readonly unknown[]): Promise<Row[]>;
	kit(mode: Mode, database?: unknown): Promise<AnyBetterAuthSharingKit>;
	/** The non-public arming step (see the module comment). */
	armInternally(kit: AnyBetterAuthSharingKit): Promise<object>;
	close(): Promise<void>;
}

function makeAuth(database: unknown, plugin: unknown) {
	return betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: database as never,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		user: USER_FIELDS,
		plugins: [plugin] as never,
	});
}

/** Arm `kit` offline through the internal plan and operator, as a later public command would. */
async function armWith(
	kit: AnyBetterAuthSharingKit,
	options: unknown,
	bindings: string,
	run: <T>(
		work: (q: (sql: string, values: readonly unknown[]) => Promise<Row[]>) => Promise<T>,
	) => Promise<T>,
	bareUser: boolean,
	read: (sql: string) => Promise<Row[]>,
): Promise<object> {
	const { captureTenancyOptions } = await import("../src/tenancy-options.js");
	const { captureBinding } = await import("../src/membership-binding-config.js");
	const { planReconciliation } = await import("../src/membership-reconciliation-plan.js");
	const { enrollmentWitness } = await import("../src/membership-reconciliation.js");
	const { boundOperator } = await import("../src/tenancy-kit.js");
	const captured = captureTenancyOptions(options);
	if (captured.mode === "organization") throw new Error("expected a bound kit");
	const binding = captureBinding(captured.verifier.options, captured.verifier.context);
	// The witness is read before the arming transaction: arming locks exactly its own relations.
	const rows = await read(
		`SELECT tenant_id, subject_id, membership_incarnation AS tenure, user_incarnation AS account FROM ${bindings}`,
	);
	const seal = await run((q) =>
		planReconciliation(binding, "epoch-p1", { bareUser }).arm(
			q as never,
			enrollmentWitness(binding, rows as never),
		),
	);
	boundOperator(kit).arm({ ...seal });
	return { ...seal };
}

async function sqliteEngine(): Promise<Engine> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rb-p1-")));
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
	const optionsOf = (mode: Mode) => ({
		...common(3),
		storage: { dialect: "sqlite" as const, database: db, maxConnections: 2 },
		descriptors: { document: sqliteDescriptor() },
		ledger: { ...LEDGER },
		catalog: {},
		tenancy: mode === "single" ? singleTenancy : sqliteMembershipTenancy,
	});
	const options = new WeakMap<object, unknown>();
	return {
		dialect: "sqlite",
		database: db,
		query: all,
		async kit(mode) {
			const given = optionsOf(mode);
			// The dialect entry for `single`, the root entry for `membership-table`.
			const kit =
				mode === "single"
					? await createSqliteBetterAuthSharing({ ...given, tenancy: singleTenancy })
					: await createBetterAuthSharing({ ...given, tenancy: sqliteMembershipTenancy });
			options.set(kit, given);
			return kit as AnyBetterAuthSharingKit;
		},
		armInternally: (kit) =>
			armWith(
				kit,
				options.get(kit),
				LEDGER.bindings,
				async (work) => {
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
				false,
				all,
			),
		async close() {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

async function postgresEngine(): Promise<Engine & { readonly url: string }> {
	const { createScratchDatabase } = await import("./pg-setup.js");
	const scratch = await createScratchDatabase(`p1e2e_${crypto.randomUUID().replaceAll("-", "")}`);
	const pool = new pg.Pool({ connectionString: scratch.url, max: 6, options: SEARCH_PATH });
	const observer = new pg.Pool({ connectionString: scratch.url, max: 2 });
	const pools = [pool, observer];
	const query = async (text: string, values: readonly unknown[] = []) => {
		let index = 0;
		return (
			await observer.query(
				text.replaceAll("?", () => `$${++index}`),
				[...values],
			)
		).rows as Row[];
	};
	const optionsOf = (mode: Mode, database: pg.Pool) => ({
		...common(1),
		storage: { dialect: "postgres" as const, pool: database, executor: createPgExecutor(database) },
		betterAuthTables: { schema: "auth", user: "user" },
		descriptors: {
			document: {
				...sqliteDescriptor(),
				table: ["app", "documents"] as const,
				resourceColumns: ["id", "tenant_id", "version"],
			},
		},
		ledger: { ...LEDGER, schema: "ledger" },
		catalog: { sharingSchema: "auth" },
		tenancy: mode === "single" ? singleTenancy : postgresMembershipTenancy,
	});
	const options = new WeakMap<object, unknown>();
	return {
		dialect: "postgres",
		url: scratch.url,
		database: pool,
		query,
		async kit(mode, database = pool) {
			const given = optionsOf(mode, database as pg.Pool);
			const kit =
				mode === "single"
					? await createPostgresBetterAuthSharing({ ...given, tenancy: singleTenancy })
					: await createPostgresBetterAuthSharing({ ...given, tenancy: postgresMembershipTenancy });
			options.set(kit, given);
			return kit as AnyBetterAuthSharingKit;
		},
		armInternally: (kit) =>
			armWith(
				kit,
				options.get(kit),
				`ledger.${LEDGER.bindings}`,
				async (work) => {
					const client = await pool.connect();
					const q = async (sql: string, values: readonly unknown[]) =>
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
				true,
				query,
			),
		async close() {
			for (const each of pools) await each.end();
			await scratch.drop();
		},
	};
}

/** The application's own tables, created before the kit, on an empty database. */
async function applicationTables(engine: Engine): Promise<void> {
	if (engine.dialect === "sqlite") {
		await engine.query(
			"CREATE TABLE membership(tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, status TEXT, UNIQUE(user_id, tenant_id))",
		);
		await engine.query(
			"CREATE TABLE documents(tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(tenant_id, id))",
		);
		return;
	}
	for (const statement of [
		"CREATE SCHEMA auth",
		"CREATE SCHEMA app",
		"CREATE SCHEMA org",
		"CREATE SCHEMA ledger",
		"CREATE SCHEMA rolebook_membership",
		"CREATE TABLE org.membership(tenant_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE(user_id, tenant_id))",
		"CREATE TABLE app.documents(tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY(tenant_id, id))",
	])
		await engine.query(statement);
}

const membershipTable = (engine: Engine) =>
	engine.dialect === "sqlite" ? "membership" : "org.membership";
const userTable = (engine: Engine) => (engine.dialect === "sqlite" ? `"user"` : `auth."user"`);
const truthy = (engine: Engine) => (engine.dialect === "sqlite" ? 1 : true);

/** Sign up through Better Auth, then record the application's own evidence for the user. */
async function signUp(
	engine: Engine,
	handler: (request: Request) => Promise<Response>,
	mode: Mode,
	name: string,
	tenants: readonly string[] = [TENANT],
): Promise<{ agent: Agent; id: string }> {
	const agent = new Agent(handler);
	const signed = await agent.json("/sign-up/email", {
		body: { name, email: `${name}@example.test`, password: PASSWORD },
	});
	expect(signed.status).toBe(200);
	const id = signed.body.user.id as string;
	await engine.query(`UPDATE ${userTable(engine)} SET incarnation = ?, active = ? WHERE id = ?`, [
		`inc-${name}`,
		truthy(engine),
		id,
	]);
	if (mode === "membership-table")
		for (const tenant of tenants)
			await engine.query(
				`INSERT INTO ${membershipTable(engine)}(tenant_id, user_id, tenure, status) VALUES (?, ?, ?, 'active')`,
				[tenant, id, `tenure-${name}-${tenant}`],
			);
	return { agent, id };
}

const refusalCode = async (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => "resolved",
		(error: unknown) =>
			error instanceof RolebookConfigurationError ? error.code : (error as Error).constructor.name,
	);

/** Per-call bound before arming: far above the few milliseconds each call takes. */
const SETTLE_MS = 5_000;

/** Settle `promise` within {@link SETTLE_MS}, failing the test if it does not. */
async function settled<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const bound = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), SETTLE_MS);
	});
	try {
		const outcome = await Promise.race([
			promise.then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			),
			bound,
		]);
		if (outcome === "timeout") throw new Error(`did not settle within ${SETTLE_MS} ms`);
		return outcome;
	} finally {
		clearTimeout(timer);
	}
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | undefined)?.code;

const ENGINES: readonly [Dialect, () => Promise<Engine>, boolean][] = [
	["sqlite", sqliteEngine, false],
	["postgres", postgresEngine, POSTGRES_URL === undefined],
];

for (const [dialect, open, skip] of ENGINES)
	for (const mode of ["single", "membership-table"] as const)
		describe.skipIf(skip)(`Publish 1 public path: ${dialect} ${mode}`, () => {
			test("empty tables → kit → Better Auth → apply → enroll → scope, request helper and first admission", async () => {
				const engine = await open();
				let kit: AnyBetterAuthSharingKit | undefined;
				try {
					await applicationTables(engine);
					kit = await engine.kit(mode);
					const plugin =
						mode === "single"
							? rolebook(kit as never)
							: rolebook(kit as never, { resolveTenant: () => TENANT });
					const auth = makeAuth(engine.database, plugin);
					await (await getMigrations(auth.options as never)).runMigrations();
					// A user who exists before enrollment is enrolled with it.
					const owner = await signUp(engine, auth.handler, mode, "owner", [TENANT, OTHER]);
					await getRolebookMigrations(auth).apply();

					// Migrated, not enrolled: discovery and the helper refuse; no binding exists yet.
					const before = await owner.agent.json("/rolebook/scope");
					expect(before.status).toBe(503);
					expect(JSON.stringify(before.body)).toContain("SHARING_SCHEMA_UNAVAILABLE");
					const headers = () => new Headers({ cookie: owner.agent.cookieHeader() });
					expect(await refusalCode(getRolebook(auth).forRequest(headers()))).not.toBe("resolved");

					// Publish 1 enrolls empty resource tables only; a refusal writes nothing.
					const docs = engine.dialect === "sqlite" ? "documents" : "app.documents";
					await engine.query(`INSERT INTO ${docs}(tenant_id, id, version) VALUES (?, 'd0', '1')`, [
						TENANT,
					]);
					const membership = getRolebookMembership(auth);
					expect(await membership.enroll()).toEqual({ enrolled: false, reason: "state_nonempty" });
					await engine.query(`DELETE FROM ${docs}`);
					expect(await membership.enroll()).toEqual({ enrolled: true, status: "created" });
					expect(await membership.enroll()).toEqual({
						enrolled: true,
						status: "already_enrolled",
					});

					// The enrolled user: ready over HTTP and through the server helper.
					const scope = await owner.agent.json("/rolebook/scope");
					expect(scope.status).toBe(200);
					expect(scope.body).toMatchObject({
						status: "ready",
						scope: { actor: owner.id, tenant: TENANT },
					});
					const helper = getRolebook(auth) as unknown as {
						forRequest(
							headers: Headers,
							route?: { tenantId: string },
						): Promise<{
							actor: string;
							tenant: string;
							can(resource: object, action: string): Promise<boolean>;
						}>;
					};
					// Before arming the contract reads but refuses every effect, each settling well
					// inside the bound (no lock, lease or worker reply is left waiting).
					const request = (await settled(helper.forRequest(headers()))).value as Awaited<
						ReturnType<typeof helper.forRequest>
					>;
					expect([request.actor, request.tenant]).toEqual([owner.id, TENANT]);
					expect((await settled(request.can({ type: "document", id: "d1" }, "read"))).value).toBe(
						false,
					);
					if (mode === "membership-table") {
						// The route candidate selects the other tenant for that call only.
						const routed = await settled(helper.forRequest(headers(), { tenantId: OTHER }));
						expect((routed.value as { tenant: string }).tenant).toBe(OTHER);
						expect(
							((await settled(helper.forRequest(headers()))).value as { tenant: string }).tenant,
						).toBe(TENANT);
						// A tenant the actor is not bound in: refused as unauthenticated.
						expect(
							(await settled(helper.forRequest(headers(), { tenantId: "initech" }))).error,
						).toBeInstanceOf(RolebookUnauthenticatedError);
					} else
						// `single` accepts no route at all, for its own tenant or any other.
						for (const tenantId of [TENANT, OTHER])
							expect(
								(await settled(helper.forRequest(headers(), { tenantId }))).error,
							).toBeInstanceOf(TypeError);

					// Unarmed: first admission and every effect are refused, nothing is written.
					expect(
						codeOf(
							(await settled(membership.admitFirst({ tenantId: TENANT, subjectId: owner.id })))
								.error,
						),
					).toBe("INVALID_OPTIONS");
					await engine.query(`INSERT INTO ${docs}(tenant_id, id, version) VALUES (?, 'd1', '1')`, [
						TENANT,
					]);
					const adapter = kit.adapters.document as unknown as {
						initializeResource(input: object): Promise<string>;
					};
					const initialize = (tenantId = TENANT) =>
						adapter.initializeResource({
							tenantId,
							resourceId: "d1",
							actor: { type: "user", id: owner.id },
							owner: { type: "user", id: owner.id },
							occurredAt: new Date(),
						});
					for (const tenantId of [TENANT, OTHER]) {
						const effect = (await settled(initialize(tenantId))).error as Error;
						expect(codeOf(effect)).toBe("EVIDENCE_MISSING");
						expect(effect.message).toContain(
							mode === "single" && tenantId === OTHER ? "foreign_tenant" : "unarmed",
						);
					}
					await engine.query(`DELETE FROM ${docs}`);

					// The non-public step: arm offline, right after enrollment, before any new eligible
					// user exists. Everything after it is public API again.
					const seal = await engine.armInternally(kit);

					// A user who signs up after arming has no binding until admitted.
					const later = await signUp(engine, auth.handler, mode, "later");
					expect((await later.agent.json("/rolebook/scope")).body.status).toBe(
						"no_active_organization",
					);
					expect(
						(await settled(helper.forRequest(new Headers({ cookie: later.agent.cookieHeader() }))))
							.error,
					).toBeInstanceOf(RolebookUnauthenticatedError);
					expect(await membership.admitFirst({ tenantId: TENANT, subjectId: later.id })).toEqual({
						status: "admitted",
					});
					expect(await membership.admitFirst({ tenantId: TENANT, subjectId: later.id })).toEqual({
						status: "already_admitted",
					});
					expect(await membership.admitFirst({ tenantId: TENANT, subjectId: "nobody" })).toEqual({
						status: "refused",
						reason: "not_found",
					});
					expect(await refusalCode(membership.admitFirst({ tenantId: TENANT } as never))).toBe(
						"TypeError",
					);
					expect((await later.agent.json("/rolebook/scope")).body).toMatchObject({
						status: "ready",
						scope: { actor: later.id, tenant: TENANT },
					});
					await engine.query(`INSERT INTO ${docs}(tenant_id, id, version) VALUES (?, 'd1', '1')`, [
						TENANT,
					]);
					expect(await initialize()).toBe("applied");
					expect(
						await (await helper.forRequest(headers())).can({ type: "document", id: "d1" }, "read"),
					).toBe(true);

					if (engine.dialect === "postgres")
						await leastPrivilegedRuntime(engine as Engine & { url: string }, mode, owner, seal);
				} finally {
					await kit?.close();
					await engine.close();
				}
			});
		});

for (const [dialect, open, skip] of ENGINES)
	for (const mode of ["single", "membership-table"] as const)
		describe.skipIf(skip)(`Publish 1 arming after a late sign-up: ${dialect} ${mode}`, () => {
			test("refused while an unbound user is eligible; recovered by suspending, arming, reinstating and admitting", async () => {
				const engine = await open();
				let kit: AnyBetterAuthSharingKit | undefined;
				try {
					await applicationTables(engine);
					kit = await engine.kit(mode);
					const auth = makeAuth(
						engine.database,
						mode === "single"
							? rolebook(kit as never)
							: rolebook(kit as never, { resolveTenant: () => TENANT }),
					);
					await (await getMigrations(auth.options as never)).runMigrations();
					const owner = await signUp(engine, auth.handler, mode, "owner");
					await getRolebookMigrations(auth).apply();
					const membership = getRolebookMembership(auth);
					expect(await membership.enroll()).toEqual({ enrolled: true, status: "created" });

					// An eligible user appears between enrollment and arming: arming refuses, writes nothing.
					const late = await signUp(engine, auth.handler, mode, "late");
					const refused = await engine.armInternally(kit).then(
						() => undefined,
						(error: { reason?: unknown }) => error.reason,
					);
					expect(refused).toBe("unproven");
					expect(
						await refusalCode(membership.admitFirst({ tenantId: TENANT, subjectId: late.id })),
					).toBe("INVALID_OPTIONS");
					// The enrolled owner keeps a ready scope; the late user has none.
					expect((await owner.agent.json("/rolebook/scope")).body.status).toBe("ready");
					expect((await late.agent.json("/rolebook/scope")).body.status).toBe(
						"no_active_organization",
					);

					// Recovery: make the late user ineligible, arm, reinstate, admit.
					const eligibility = async (eligible: boolean) =>
						mode === "single"
							? engine.query(`UPDATE ${userTable(engine)} SET active = ? WHERE id = ?`, [
									engine.dialect === "sqlite" ? Number(eligible) : eligible,
									late.id,
								])
							: engine.query(`UPDATE ${membershipTable(engine)} SET status = ? WHERE user_id = ?`, [
									eligible ? "active" : "suspended",
									late.id,
								]);
					await eligibility(false);
					await engine.armInternally(kit);
					await eligibility(true);
					expect(await membership.admitFirst({ tenantId: TENANT, subjectId: late.id })).toEqual({
						status: "admitted",
					});

					// Both users now make working requests.
					const docs = engine.dialect === "sqlite" ? "documents" : "app.documents";
					await engine.query(`INSERT INTO ${docs}(tenant_id, id, version) VALUES (?, 'd1', '1')`, [
						TENANT,
					]);
					const adapter = kit.adapters.document as unknown as {
						initializeResource(input: object): Promise<string>;
					};
					expect(
						await adapter.initializeResource({
							tenantId: TENANT,
							resourceId: "d1",
							actor: { type: "user", id: late.id },
							owner: { type: "user", id: late.id },
							occurredAt: new Date(),
						}),
					).toBe("applied");
					const helper = getRolebook(auth) as unknown as {
						forRequest(headers: Headers): Promise<{
							actor: string;
							tenant: string;
							can(resource: object, action: string): Promise<boolean>;
						}>;
					};
					for (const [user, reads] of [
						[owner, false],
						[late, true],
					] as const) {
						expect((await user.agent.json("/rolebook/scope")).body).toMatchObject({
							status: "ready",
							scope: { actor: user.id, tenant: TENANT },
						});
						const scope = await helper.forRequest(
							new Headers({ cookie: user.agent.cookieHeader() }),
						);
						expect([scope.actor, scope.tenant]).toEqual([user.id, TENANT]);
						expect(await scope.can({ type: "document", id: "d1" }, "read")).toBe(reads);
					}
				} finally {
					await kit?.close();
					await engine.close();
				}
			});
		});

/**
 * A separate runtime role: membership of no owner, no CREATE anywhere, only the privileges a
 * request needs. Its own kit (armed with the same pinned seal) and Better Auth instance serve
 * discovery, the helper and a Sharing read; DDL and enrollment stay with the migration role.
 */
async function leastPrivilegedRuntime(
	engine: Engine & { readonly url: string },
	mode: Mode,
	owner: { agent: Agent; id: string },
	seal: object,
): Promise<void> {
	const { createScratchRole } = await import("./pg-setup.js");
	const name = `p1rt_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
	const role = await createScratchRole(name, "auth");
	const owners = new pg.Pool({ connectionString: engine.url, max: 1 });
	const runtime = new pg.Pool({
		connectionString: engine.url,
		max: 4,
		options: `${SEARCH_PATH} -c role=${name}`,
	});
	let kit: AnyBetterAuthSharingKit | undefined;
	try {
		const schemas = ["auth", "app", "org", "ledger", "rolebook_membership"];
		const reconciliation = (
			await owners.query(
				"SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'rolebook_reconciliation'",
			)
		).rowCount;
		if (reconciliation) schemas.push("rolebook_reconciliation");
		await owners.query(
			[
				`GRANT USAGE ON SCHEMA ${schemas.join(", ")} TO ${name}`,
				// Better Auth's session and account rows, and Sharing's tables beside them in `auth`.
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth TO ${name}`,
				// Rolebook reads the ledger and the application's membership evidence.
				`GRANT SELECT ON ALL TABLES IN SCHEMA ledger, org, rolebook_membership TO ${name}`,
				// The descriptor's control tables (in `app`) and the reconciliation journal take writes.
				`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app${reconciliation ? ", rolebook_reconciliation" : ""} TO ${name}`,
			].join(";"),
		);
		const own = await runtime.query(
			"SELECT current_user AS who, has_database_privilege(current_user, current_database(), 'CREATE') AS can_create, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS elevated",
		);
		expect(own.rows[0]).toEqual({ who: name, can_create: false, elevated: false });
		kit = await engine.kit(mode, runtime);
		const plugin =
			mode === "single"
				? rolebook(kit as never)
				: rolebook(kit as never, { resolveTenant: () => TENANT });
		const auth = makeAuth(runtime, plugin);
		// The runtime role cannot create Rolebook's tables: the migration role did.
		const ddl = await runtime.query("CREATE TABLE app.p1_probe(id int)").then(
			() => "created",
			(error: { code?: string }) => error.code,
		);
		expect(ddl).toBe("42501");
		// Every process pins the seal arming produced; only the migration role arms.
		const { boundOperator } = await import("../src/tenancy-kit.js");
		boundOperator(kit).arm({ ...(seal as Record<string, string>) } as never);
		// The owner's existing session cookie is valid on this instance: same database and secret.
		const agent = new Agent(auth.handler);
		for (const [key, value] of owner.agent.cookies) agent.cookies.set(key, value);
		const scope = await agent.json("/rolebook/scope");
		expect(scope.status).toBe(200);
		expect(scope.body).toMatchObject({
			status: "ready",
			scope: { actor: owner.id, tenant: TENANT },
		});
		const request = await (
			getRolebook(auth) as unknown as {
				forRequest(
					headers: Headers,
				): Promise<{ can(resource: object, action: string): Promise<boolean> }>;
			}
		).forRequest(new Headers({ cookie: agent.cookieHeader() }));
		expect(await request.can({ type: "document", id: "d1" }, "read")).toBe(true);
	} finally {
		await kit?.close();
		await runtime.end();
		const granted = ["ledger", "org", "app", "rolebook_membership", "rolebook_reconciliation"];
		for (const schema of granted)
			await owners
				.query(
					`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${name}; REVOKE ALL ON SCHEMA ${schema} FROM ${name}`,
				)
				.catch(() => {});
		await role.drop(owners);
		await owners.end();
	}
}
