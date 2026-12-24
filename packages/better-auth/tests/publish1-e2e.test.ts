/**
 * Publish 1 end to end, through the public entries only: `single` and `membership-table` kits on
 * SQLite (a canonical temporary WAL file) and PostgreSQL (a scratch database, gated on
 * `ROLEBOOK_POSTGRES_TEST_URL`), each starting from empty tables.
 *
 * The bootstrap and runtime instances communicate only through the public activation marker.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import pg from "pg";
import {
	type AnyBetterAuthSharingKit,
	type RolebookLifecycleHooks,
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
const runtimeUrl = process.env.ROLEBOOK_POSTGRES_LEGACY_ROLE_URL;
const runtimeName = "rolebook_legacy_writer";
const SEARCH_PATH = "-c search_path=auth,pg_catalog";
/** Inspection that admits every caller and keeps no record. */
const INSPECTION = {
	audit: { async append() {} },
	limiter: {
		async acquire() {
			return { allowed: true as const, release() {} };
		},
	},
};
/** The whole body of a Sharing request that lost to concurrent writers on every attempt. */
const CONTENDED = {
	error: {
		code: "HIERARCHY_UNAVAILABLE",
		message: "Hierarchy unavailable",
		reason: "serialization_conflict",
	},
};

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
	onInternalError: () => {},
	definition: { policy: rawPolicy() as never, resources: { document: resourceConfiguration() } },
	invitationTokens,
	listingCursorKey: listingKey(seed),
	sharingOptions: { mutationRetries: 2, mutationBackoffMs: () => 0 },
	deploymentId: "deployment-p1",
});

interface Client {
	query(...args: unknown[]): unknown;
}

interface Deployment {
	readonly engine: Engine;
	readonly handler: (request: Request) => Promise<Response>;
	readonly ownerId: string;
	readonly memberId: string;
	readonly owner: Agent;
	readonly members: ReturnType<typeof getRolebookMembership>;
	/** The same deployment on a pool of its own, as in another process. */
	replica(): Promise<ReturnType<typeof getRolebookMembership>>;
	/** Create a document the owner owns. */
	document(id: string): Promise<void>;
}

/** One engine: an empty database, its query function, the kit. */
interface Engine {
	readonly dialect: Dialect;
	readonly database: unknown;
	query(sql: string, values?: readonly unknown[]): Promise<Row[]>;
	kit(
		mode: Mode,
		activation?: string,
		database?: unknown,
		lifecycle?: RolebookLifecycleHooks,
		inspection?: boolean,
	): Promise<AnyBetterAuthSharingKit>;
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

async function sqliteEngine(withIncarnation = true): Promise<Engine> {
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

	return {
		dialect: "sqlite",
		database: db,
		query: all,
		async kit(mode, activation, _database, lifecycle) {
			const pin = {
				...(activation === undefined ? {} : { activation }),
				...(lifecycle ? { lifecycle } : {}),
			};
			const given = optionsOf(mode);
			const user = withIncarnation
				? singleTenancy.user
				: { eligibility: singleTenancy.user.eligibility };
			// The dialect entry for `single`, the root entry for `membership-table`.
			const kit =
				mode === "single"
					? await createSqliteBetterAuthSharing({
							...given,
							tenancy: { ...singleTenancy, user, ...pin },
						})
					: await createBetterAuthSharing({
							...given,
							tenancy: { ...sqliteMembershipTenancy, ...pin },
						});

			return kit as AnyBetterAuthSharingKit;
		},
		async close() {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

async function postgresEngine(
	resourceSqlType: "text" | "uuid" = "text",
): Promise<Engine & { readonly url: string }> {
	const { createScratchDatabase } = await import("./pg-setup.js");
	const scratch = await createScratchDatabase(`p1e2e_${crypto.randomUUID().replaceAll("-", "")}`);
	// Better Auth shares this single checkout with admission, reads, pages and writes.
	// Bound queue waits so a nested checkout fails the test instead of hanging teardown.
	const pool = new pg.Pool({
		connectionString: scratch.url,
		max: 1,
		connectionTimeoutMillis: 2000,
		options: SEARCH_PATH,
	});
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
				resourceSqlType,
			},
		},
		ledger: { ...LEDGER, schema: "ledger" },
		catalog: { sharingSchema: "auth" },
		tenancy: mode === "single" ? singleTenancy : postgresMembershipTenancy,
	});

	return {
		dialect: "postgres",
		url: scratch.url,
		database: pool,
		query,
		async kit(mode, activation, database = pool, lifecycle, inspection = false) {
			const pin = {
				...(lifecycle ? { lifecycle } : {}),
				...(runtimeUrl ? { runtimeRole: runtimeName } : {}),
				...(activation === undefined ? {} : { activation }),
			};
			const given = {
				...optionsOf(mode, database as pg.Pool),
				...(inspection ? { inspection: INSPECTION } : {}),
			};
			const kit =
				mode === "single"
					? await createPostgresBetterAuthSharing({
							...given,
							tenancy: { ...singleTenancy, ...pin },
						})
					: await createPostgresBetterAuthSharing({
							...given,
							tenancy: { ...postgresMembershipTenancy, ...pin },
						});

			return kit as AnyBetterAuthSharingKit;
		},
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

const ENGINES: readonly [Dialect, () => Promise<Engine>, boolean][] = [
	["sqlite", sqliteEngine, false],
	["postgres", () => postgresEngine(), POSTGRES_URL === undefined],
];

function start(
	engine: Engine,
	kit: AnyBetterAuthSharingKit,
	mode: Mode,
	database = engine.database,
	resolveTenant: () => string | Promise<string> = () => TENANT,
) {
	return makeAuth(
		database,
		mode === "single" ? rolebook(kit as never) : rolebook(kit as never, { resolveTenant }),
	);
}

function reconnect(handler: (request: Request) => Promise<Response>, original: Agent) {
	const agent = new Agent(handler);
	for (const [key, value] of original.cookies) agent.cookies.set(key, value);
	return agent;
}

async function grantRuntimeAccess(engine: Engine) {
	if (engine.dialect === "postgres" && runtimeUrl) {
		for (const grant of [
			"USAGE ON SCHEMA auth, app, org, ledger",
			"SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth,app",
			"SELECT, UPDATE ON ALL TABLES IN SCHEMA org",
		])
			await engine.query(`GRANT ${grant} TO ${runtimeName}`);
	}
}

for (const [dialect, open, skip] of ENGINES)
	for (const mode of ["single", "membership-table"] as const)
		describe.skipIf(skip)(`Public activation: ${dialect} ${mode}`, () => {
			test("retirement requires an independent departure decision and preserves holds until clearance", async () => {
				const engine = await open();
				const kits: AnyBetterAuthSharingKit[] = [];
				try {
					await applicationTables(engine);
					const bootstrap = await engine.kit(mode);
					kits.push(bootstrap);
					const admin = start(engine, bootstrap, mode);
					await (await getMigrations(admin.options as never)).runMigrations();
					const peer = await signUp(engine, admin.handler, mode, "peer");
					const target = await signUp(engine, admin.handler, mode, "target");
					await getRolebookMigrations(admin).apply();
					await grantRuntimeAccess(engine);
					const result = await getRolebookMembership(admin).activate({ operationId: "activate" });
					if (result.status === "refused") throw new Error(result.reason);
					const runtime = await engine.kit(mode, result.activation);
					kits.push(runtime);
					const serving = start(engine, runtime, mode);
					const members = getRolebookMembership(serving);
					const pin = await members.pinPeer(new Headers({ cookie: peer.agent.cookieHeader() }), {
						tenantId: TENANT,
					});
					let permanent = false;
					let invalidated = false;
					let failInvalidation = true;
					const offline = await engine.kit(mode, result.activation, undefined, {
						async verify(ctx) {
							if (
								ctx.tenantId !== pin.tenantId ||
								ctx.subjectId !== target.id ||
								ctx.deploymentId !== pin.deploymentId ||
								ctx.restoreEpoch !== pin.restoreEpoch
							)
								return null;
							return {
								actor: pin.actor,
								actorGeneration: pin.actorGeneration,
								proof: "holdId" in ctx ? ctx.holdId : ctx.operationId,
								verified: true,
								independentIdentity: true,
								authorityComplete: true,
								targetAliases: [],
								authoritySources: [],
								ownershipResolved: true,
								...("reason" in ctx ? { approvedReason: ctx.reason } : {}),
								...(ctx.action === "retire" && permanent
									? { permanentDeparture: true as const }
									: {}),
								...(ctx.action === "readmit" ? { freshAuthorization: true as const } : {}),
								...(invalidated ? { sessionsInvalidated: true as const } : {}),
							};
						},
						async invalidateSessions(ctx) {
							if (ctx.action === "retire" && failInvalidation) throw new Error("unavailable");
							await engine.query(
								`DELETE FROM ${dialect === "sqlite" ? "session" : "auth.session"} WHERE "userId"=?`,
								[ctx.subjectId],
							);
							invalidated = true;
						},
					});
					kits.push(offline);
					const op = getRolebookMembership(start(engine, offline, mode));
					const subject = { tenantId: TENANT, subjectId: target.id };
					const departure = { ...subject, operationId: "depart" };
					expect(
						await refusalCode(op.retire({ ...departure, permanentDeparture: true } as never)),
					).toBe("TypeError");
					permanent = true;
					expect((await op.retire({ ...departure, operationId: "still-active" })).status).toBe(
						"refused",
					);
					permanent = false;
					const hold = { ...subject, holdId: "review", reason: "review", operationId: "suspend" };
					expect(await op.suspend(hold)).toEqual({ status: "suspended" });
					invalidated = false;
					if (mode === "single")
						await engine.query(`UPDATE ${userTable(engine)} SET active=? WHERE id=?`, [
							dialect === "sqlite" ? 0 : false,
							target.id,
						]);
					else
						await engine.query(
							`UPDATE ${membershipTable(engine)} SET status='ended' WHERE tenant_id=? AND user_id=?`,
							[TENANT, target.id],
						);
					expect(await op.retire(departure)).toEqual({
						status: "refused",
						reason: "authorization_required",
					});
					permanent = true;
					expect(await op.retire(departure)).toEqual({ status: "invalidation_pending" });
					failInvalidation = false;
					const retired = await op.retire(departure);
					expect(retired.status === "progress" ? await op.retire(departure) : retired).toEqual({
						status: "retired",
					});
					expect(await op.retire(departure)).toEqual({ status: "already_applied" });
					if (mode === "single")
						await engine.query(
							`UPDATE ${userTable(engine)} SET active=?, incarnation='new-account' WHERE id=?`,
							[truthy(engine), target.id],
						);
					else
						await engine.query(
							`UPDATE ${membershipTable(engine)} SET status='active', tenure='new-tenure' WHERE tenant_id=? AND user_id=?`,
							[TENANT, target.id],
						);
					expect((await members.admitFirst(subject)).status).toBe("refused");
					expect((await op.readmit({ ...subject, operationId: "held" })).status).toBe("refused");
					expect(await op.clearHold({ ...hold, operationId: "clear" })).toEqual({
						status: "cleared",
					});
					expect((await op.resume({ ...subject, operationId: "no-resume" })).status).toBe(
						"refused",
					);
					const rejoin = { ...subject, operationId: "rejoin" };
					invalidated = false;
					const admitted = await op.readmit(rejoin);
					expect(admitted.status === "progress" ? await op.readmit(rejoin) : admitted).toEqual({
						status: "rebound",
					});
				} finally {
					for (const kit of kits) await kit.close();
					await engine.close();
				}
			});

			test("offline activation, retry, fresh runtime, late sign-up, read, write and stale pin", async () => {
				const engine = await open();
				const kits: AnyBetterAuthSharingKit[] = [];
				const build = async (activation?: string, database?: unknown) => {
					const kit = await engine.kit(mode, activation, database);
					kits.push(kit);
					return kit;
				};
				try {
					await applicationTables(engine);
					for (const malformed of ["", "v0", "rb-activation.v1.bogus", {}, null])
						expect(await refusalCode(build(malformed as string))).toBe("INVALID_OPTIONS");
					const bootstrap = await build();
					const admin = start(engine, bootstrap, mode);
					await (await getMigrations(admin.options as never)).runMigrations();
					const owner = await signUp(engine, admin.handler, mode, "owner", [TENANT, OTHER]);
					await getRolebookMigrations(admin).apply();
					await grantRuntimeAccess(engine);
					const operator = getRolebookMembership(admin);
					expect("enroll" in operator).toBe(false);
					const args = { operationId: "deploy" };
					const docs = dialect === "postgres" ? "app.documents" : "documents";
					const insert = () =>
						engine.query(`INSERT INTO ${docs}(tenant_id,id,version) VALUES (?, 'd1','1')`, [
							TENANT,
						]);
					await insert();
					expect(await operator.activate(args)).toEqual({
						status: "refused",
						reason: "state_nonempty",
					});
					await engine.query(`DELETE FROM ${docs}`);
					expect(await refusalCode(operator.activate({ ...args, extra: 1 } as never))).toBe(
						"TypeError",
					);
					const first = await operator.activate(args);
					if (first.status === "refused") throw new Error(first.reason);
					expect(first.status).toBe("activated");
					const { activation } = first;
					expect(await operator.activate(args)).toEqual({
						status: "already_activated",
						activation,
					});
					expect((await operator.activate({ operationId: "other" })).status).toBe("refused");
					const headers = () => new Headers({ cookie: owner.agent.cookieHeader() });
					const admission = { tenantId: TENANT, subjectId: owner.id };
					const initialize = (
						kit: AnyBetterAuthSharingKit,
						resourceId = "d1",
						ownerType = "user",
					) =>
						(
							kit.adapters.document as unknown as {
								initializeResource(input: object): Promise<string>;
							}
						).initializeResource({
							tenantId: TENANT,
							resourceId,
							actor: { type: "user", id: owner.id },
							owner: { type: ownerType, id: owner.id },
							occurredAt: new Date(),
						});
					await insert();
					const wrong = activation.slice(0, -1) + (activation.endsWith("0") ? "1" : "0");
					const foreign = await build(wrong);
					for (const kit of [bootstrap, foreign]) {
						const auth = kit === bootstrap ? admin : start(engine, kit, mode);
						expect(await kit.ready()).toBe(false);
						expect(
							(await reconnect(auth.handler, owner.agent).json("/rolebook/scope")).status,
						).toBe(503);
						expect(await refusalCode(getRolebook(auth).forRequest(headers()))).not.toBe("resolved");
						for (const [id, type] of [
							["missing", "user"],
							["d1", "team"],
							["d1", "user"],
						] as const)
							expect((await settled(initialize(kit, id, type))).error).toMatchObject({
								code: "EVIDENCE_MISSING",
								message:
									kit === bootstrap
										? "membership bridge: unarmed"
										: "membership bridge: activation",
							});
						expect(
							(await settled(getRolebookMembership(auth).pinPeer(headers(), { tenantId: TENANT })))
								.error,
						).toBeDefined();
						const admitted = await settled(getRolebookMembership(auth).admitFirst(admission));
						expect(admitted.error !== undefined || admitted.value?.status === "refused").toBe(true);
					}
					const kit = await build(activation);
					let duringSelection: (() => Promise<void>) | undefined;
					const auth = start(engine, kit, mode, engine.database, async () => {
						const work = duringSelection;
						duringSelection = undefined;
						await work?.();
						return TENANT;
					});
					const membership = getRolebookMembership(auth);
					expect(await kit.ready()).toBe(true);
					expect(await initialize(kit, "missing")).toBe("not_found");
					expect(await initialize(kit, "d1", "team")).toBe("group_owner");
					expect(
						(await reconnect(auth.handler, owner.agent).json("/rolebook/scope")).body,
					).toMatchObject({ status: "ready", scope: { actor: owner.id, tenant: TENANT } });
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
					const route = { tenantId: TENANT };
					const credentials = headers();
					const pendingPeer = membership.pinPeer(credentials, route);
					credentials.delete("cookie");
					const peer = await pendingPeer;
					const mismatch = headers();
					mismatch.set("x-rolebook-actor", "someone-else");
					expect((await settled(membership.pinPeer(mismatch, route))).error).toBeInstanceOf(
						RolebookUnauthenticatedError,
					);
					expect(Object.isFrozen(peer)).toBe(true);
					expect(peer).toEqual({
						actor: owner.id,
						tenantId: TENANT,
						actorGeneration: 1n,
						deploymentId: "deployment-p1",
						restoreEpoch: expect.any(String),
					});
					expect((await settled(membership.pinPeer(new Headers(), route))).error).toBeInstanceOf(
						RolebookUnauthenticatedError,
					);
					expect(
						(await settled(membership.pinPeer(headers(), { tenantId: "initech" }))).error,
					).toBeInstanceOf(RolebookUnauthenticatedError);
					expect(
						(await settled(membership.pinPeer(headers(), { ...route, actor: owner.id } as never)))
							.error,
					).toBeInstanceOf(TypeError);
					const request = await helper.forRequest(headers());
					expect([request.actor, request.tenant]).toEqual([owner.id, TENANT]);
					if (mode === "membership-table") {
						expect((await helper.forRequest(headers(), { tenantId: OTHER })).tenant).toBe(OTHER);
						expect(
							(await settled(helper.forRequest(headers(), { tenantId: "initech" }))).error,
						).toBeInstanceOf(RolebookUnauthenticatedError);
					} else
						expect(
							(await settled(helper.forRequest(headers(), { tenantId: TENANT }))).error,
						).toBeInstanceOf(TypeError);
					const later = await signUp(engine, auth.handler, mode, "later");
					expect((await later.agent.json("/rolebook/scope")).body.status).toBe(
						"no_active_organization",
					);
					const input = { tenantId: TENANT, subjectId: later.id };
					expect(await membership.admitFirst(input)).toEqual({ status: "admitted" });
					expect(await membership.admitFirst(input)).toEqual({ status: "already_admitted" });
					expect(await membership.admitFirst({ ...input, subjectId: "nobody" })).toEqual({
						status: "refused",
						reason: "not_found",
					});
					expect(await refusalCode(membership.admitFirst({ tenantId: TENANT } as never))).toBe(
						"TypeError",
					);
					expect((await later.agent.json("/rolebook/scope")).body.status).toBe("ready");
					const can = () => request.can({ type: "document", id: "d1" }, "read");
					expect(await can()).toBe(false);
					expect(await initialize(kit)).toBe("applied");
					expect(await can()).toBe(true);
					if (dialect === "postgres") {
						const concurrentRead = async () =>
							(await helper.forRequest(headers())).can({ type: "document", id: "d1" }, "read");
						expect(await Promise.all(Array.from({ length: 4 }, concurrentRead))).toEqual([
							true,
							true,
							true,
							true,
						]);
					}
					if (engine.dialect === "postgres" && runtimeUrl)
						await leastPrivilegedRuntime(
							engine as Engine & { url: string },
							mode,
							owner,
							activation,
						);
					await engine.query(`INSERT INTO ${docs}(tenant_id,id,version) VALUES (?, 'd2','1')`, [
						TENANT,
					]);
					expect(await initialize(kit, "d2")).toBe("applied");
					const tenant = (
						request as unknown as {
							forTenant(): {
								execute(input: object): Promise<{ code: string }>;
								listAccessible(input: object): Promise<{ nextCursor?: string }>;
							};
						}
					).forTenant();
					const resource = { type: "document", id: "d1" };
					expect(
						(
							await tenant.execute({
								kind: "grantRole",
								resource,
								subject: { type: "user", id: later.id },
								role: "viewer",
								idempotencyKey: "prior-grant",
							})
						).code,
					).toBe("APPLIED");
					const laterCan = async (agent: Agent) =>
						(await helper.forRequest(new Headers({ cookie: agent.cookieHeader() }))).can(
							resource,
							"read",
						);
					expect(await laterCan(later.agent)).toBe(true);
					const held = await helper.forRequest(new Headers({ cookie: later.agent.cookieHeader() }));
					const listing = { type: "document", action: "read", limit: 1 };
					const { nextCursor: cursor } = await tenant.listAccessible(listing);
					expect(cursor).toBeString();
					await tenant.listAccessible({ ...listing, cursor });
					const priorPeer = await membership.pinPeer(
						new Headers({ cookie: later.agent.cookieHeader() }),
						route,
					);
					let approver = peer;
					const offline = await engine.kit(mode, activation, undefined, {
						async verify(ctx) {
							return {
								actor: approver.actor,
								actorGeneration: approver.actorGeneration,
								proof: "approval",
								verified: true,
								independentIdentity: true,
								authorityComplete: true,
								continuous: true,
								sessionsInvalidated: true,
								freshAuthorization: true,
								ownershipResolved: true,
								targetAliases: [],
								authoritySources: [],
								...("reason" in ctx ? { approvedReason: ctx.reason } : {}),
							};
						},
						async invalidateSessions(ctx) {
							await engine.query(
								`DELETE FROM ${dialect === "sqlite" ? "session" : "auth.session"} WHERE "userId"=?`,
								[ctx.subjectId],
							);
						},
					});
					kits.push(offline);
					const lifecycle = getRolebookMembership(start(engine, offline, mode));
					const hold = { ...input, operationId: "suspend", holdId: "review", reason: "review" };
					expect(await lifecycle.suspend(hold)).toEqual({ status: "suspended" });
					expect((await later.agent.json("/rolebook/scope")).status).toBe(401);
					expect((await settled(held.can(resource, "read"))).value).not.toBe(true);
					expect(
						(await settled(tenant.listAccessible({ ...listing, cursor }))).error,
					).toMatchObject({ code: "INVALID_CURSOR" });
					const login = async () => {
						const agent = new Agent(auth.handler);
						expect(
							(
								await agent.json("/sign-in/email", {
									body: { email: "later@example.test", password: PASSWORD },
								})
							).status,
						).toBe(200);
						return agent;
					};
					const continuous = await login();
					expect((await continuous.json("/rolebook/scope")).body.status).toBe(
						"no_active_organization",
					);
					expect(await lifecycle.clearHold({ ...hold, operationId: "clear" })).toEqual({
						status: "cleared",
					});
					expect(await lifecycle.resume({ ...input, operationId: "resume" })).toEqual({
						status: "resumed",
					});
					expect(await laterCan(continuous)).toBe(true);
					expect((await settled(held.can(resource, "read"))).value).not.toBe(true);
					// Revoking just the session must retire a held scope even at an unchanged epoch.
					const revoked = await login();
					const revokedHeaders = new Headers({ cookie: revoked.cookieHeader() });
					const revokedScope = await helper.forRequest(
						new Headers({ cookie: revoked.cookieHeader() }),
					);
					expect(await revokedScope.can(resource, "read")).toBe(true);
					expect((await revoked.json("/sign-out", { body: {} })).status).toBe(200);
					expect((await settled(membership.pinPeer(revokedHeaders, route))).error).toBeInstanceOf(
						RolebookUnauthenticatedError,
					);
					expect((await settled(revokedScope.can(resource, "read"))).value).not.toBe(true);
					expect(await laterCan(continuous)).toBe(true);
					const beforeReplacement = await helper.forRequest(
						new Headers({ cookie: continuous.cookieHeader() }),
					);
					expect(await beforeReplacement.can(resource, "read")).toBe(true);
					const returning = { ...input, operationId: "readmit" };
					expect((await lifecycle.readmit(returning)).status).toBe("refused");
					const replace = async () => {
						await engine.query(
							mode === "single"
								? `UPDATE ${userTable(engine)} SET incarnation='replacement' WHERE id=?`
								: `UPDATE ${membershipTable(engine)} SET tenure='replacement' WHERE user_id=?`,
							[later.id],
						);
						expect((await continuous.json("/rolebook/scope")).body.status).toBe(
							"no_active_organization",
						);
						expect(await membership.admitFirst(input)).toEqual({
							status: "refused",
							reason: "bound",
						});
						const next = await lifecycle.readmit(returning);
						expect(next).toEqual({ status: "progress" });
						expect(await lifecycle.readmit(returning)).toEqual({ status: "rebound" });
					};
					if (mode === "membership-table") {
						duringSelection = replace;
						expect(
							(await settled(helper.forRequest(new Headers({ cookie: continuous.cookieHeader() }))))
								.error,
						).toBeInstanceOf(RolebookUnauthenticatedError);
						expect(duringSelection).toBeUndefined();
					} else await replace();
					expect((await continuous.json("/rolebook/scope")).status).toBe(401);
					expect((await settled(beforeReplacement.can(resource, "read"))).value).not.toBe(true);
					const fresh = await login();
					expect((await fresh.json("/rolebook/scope")).body.status).toBe("ready");
					expect(await laterCan(fresh)).toBe(false);
					const successor = await membership.pinPeer(
						new Headers({ cookie: fresh.cookieHeader() }),
						route,
					);
					expect(successor).toEqual({ ...priorPeer, actorGeneration: 3n });
					approver = priorPeer;
					expect(
						(
							await lifecycle.suspend({
								...hold,
								subjectId: owner.id,
								operationId: "stale-peer",
								holdId: "stale-review",
							})
						).status,
					).toBe("refused");
					const arming =
						dialect === "sqlite" ? "rblm_rec_arming" : "rolebook_reconciliation.rblm_rec_arming";
					const removeMarker = async () => {
						await engine.query(`ALTER TABLE ${arming} RENAME TO missing_marker`);
					};
					if (mode === "membership-table") {
						duringSelection = removeMarker;
						expect((await settled(helper.forRequest(headers()))).error).toBeDefined();
						expect(duringSelection).toBeUndefined();
					} else await removeMarker();
					expect(await kit.ready()).toBe(false);
					expect((await settled(can())).value).not.toBe(true);
					expect(await refusalCode(helper.forRequest(headers()))).not.toBe("resolved");
				} finally {
					for (const kit of kits) await kit.close();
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
	activation: string,
): Promise<void> {
	const name = runtimeName;
	const connection = new URL(runtimeUrl as string);
	connection.pathname = new URL(engine.url).pathname;
	const runtime = new pg.Pool({
		connectionString: connection.toString(),
		max: 1,
		connectionTimeoutMillis: 2000,
		options: SEARCH_PATH,
	});
	let kit: AnyBetterAuthSharingKit | undefined;
	try {
		const own = await runtime.query(
			"SELECT current_user AS who, has_database_privilege(current_user, current_database(), 'CREATE') AS can_create, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS elevated",
		);
		expect(own.rows[0]).toEqual({ who: name, can_create: false, elevated: false });
		kit = await engine.kit(mode, activation, runtime, {
			async verify() {
				throw Error("runtime must be refused before approval");
			},
			async invalidateSessions() {
				throw Error("runtime cannot invalidate sessions");
			},
		});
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
		const resource = { type: "document", id: "d1" };
		expect(await request.can(resource, "read")).toBe(true);
		const recipient = await signUp(engine, auth.handler, mode, "runtime");
		const operator = getRolebookMembership(auth);
		expect((await operator.activate({ operationId: "deploy" })).status).toBe("refused");
		expect(await operator.admitFirst({ tenantId: TENANT, subjectId: recipient.id })).toEqual({
			status: "admitted",
		});
		const target = { tenantId: TENANT, subjectId: recipient.id, operationId: "runtime" };
		const hold = { ...target, holdId: "runtime", reason: "review" };
		for (const result of [
			await operator.suspend(hold),
			await operator.clearHold(hold),
			await operator.resume(target),
			await operator.retire(target),
			await operator.readmit(target),
		])
			expect(result).toEqual({ status: "refused", reason: "authorization_required" });
		const tenant = (
			request as unknown as {
				forTenant(): {
					execute(input: object): Promise<{ code: string; invitation?: { id: string } }>;
				};
			}
		).forTenant();
		const issued = await tenant.execute({
			kind: "issueInvitation",
			resource,
			recipient: { type: "subject", subject: { type: "user", id: recipient.id } },
			role: "viewer",
			expiresAt: new Date(Date.now() + 3600000),
			idempotencyKey: "runtime-issue",
		});
		expect(issued.code).toBe("APPLIED");
		expect(
			(
				await tenant.execute({
					kind: "revokeInvitation",
					resource,
					invitationId: issued.invitation?.id,
					idempotencyKey: "runtime-revoke",
				})
			).code,
		).toBe("APPLIED");
	} finally {
		await kit?.close();
		await runtime.end();
	}
}

test("single without a configured account incarnation cannot prove a replacement", async () => {
	const engine = await sqliteEngine(false);
	const kits: AnyBetterAuthSharingKit[] = [];
	try {
		await applicationTables(engine);
		const kit = await engine.kit("single");
		kits.push(kit);
		const admin = start(engine, kit, "single");
		await (await getMigrations(admin.options as never)).runMigrations();
		const peer = await signUp(engine, admin.handler, "single", "peer");
		const subject = await signUp(engine, admin.handler, "single", "subject");
		await getRolebookMigrations(admin).apply();
		const result = await getRolebookMembership(admin).activate({ operationId: "activate" });
		if (result.status === "refused") throw new Error(result.reason);
		const offline = await engine.kit("single", result.activation, undefined, {
			async verify() {
				return {
					actor: peer.id,
					actorGeneration: 1n,
					proof: "approval",
					verified: true,
					independentIdentity: true,
					authorityComplete: true,
					targetAliases: [],
					authoritySources: [],
					freshAuthorization: true,
					ownershipResolved: true,
				};
			},
			async invalidateSessions() {
				throw new Error("unexpected invalidation");
			},
		});
		kits.push(offline);
		await engine.query('UPDATE "user" SET incarnation=? WHERE id=?', ["changed", subject.id]);
		const op = getRolebookMembership(start(engine, offline, "single"));
		expect(
			await op.readmit({ tenantId: TENANT, subjectId: subject.id, operationId: "replace" }),
		).toEqual({ status: "refused", reason: "conflict" });
	} finally {
		for (const kit of kits) await kit.close();
		await engine.close();
	}
});

for (const mode of ["single", "membership-table"] as const)
	describe.skipIf(POSTGRES_URL === undefined)(`Activated kit under contention: ${mode}`, () => {
		/** An activated kit and its Better Auth instance on their own pool of 24 connections. */
		async function deployment(
			run: (d: Deployment) => Promise<void>,
			on?: (client: Client) => void,
			resourceSqlType: "text" | "uuid" = "text",
			inspection = false,
		) {
			const engine = await postgresEngine(resourceSqlType);
			const kits: AnyBetterAuthSharingKit[] = [];
			const pools: pg.Pool[] = [];
			const poolOf = (max: number) => {
				const pool = new pg.Pool({ connectionString: engine.url, max, options: SEARCH_PATH });
				// Dropping the database ends idle connections (57P01), which is no failure of a test.
				pool.on("error", () => {});
				pools.push(pool);
				return pool;
			};
			const pool = poolOf(24);
			if (on) pool.on("connect", (client) => on(client as unknown as Client));
			try {
				await applicationTables(engine);
				if (resourceSqlType === "uuid")
					await engine.query("ALTER TABLE app.documents ALTER COLUMN id TYPE uuid USING id::uuid");
				const bootstrap = await engine.kit(mode);
				kits.push(bootstrap);
				const admin = start(engine, bootstrap, mode);
				await (await getMigrations(admin.options as never)).runMigrations();
				const owner = await signUp(engine, admin.handler, mode, "owner");
				const member = await signUp(engine, admin.handler, mode, "member");
				await getRolebookMigrations(admin).apply();
				await grantRuntimeAccess(engine);
				const activated = await getRolebookMembership(admin).activate({ operationId: "activate" });
				if (activated.status === "refused") throw new Error(activated.reason);
				const lifecycle: RolebookLifecycleHooks = {
					async verify(ctx) {
						return {
							actor: owner.id,
							actorGeneration: 1n,
							proof: "holdId" in ctx ? ctx.holdId : ctx.operationId,
							verified: true,
							independentIdentity: true,
							authorityComplete: true,
							targetAliases: [],
							authoritySources: [],
							ownershipResolved: true,
							sessionsInvalidated: true,
							...("reason" in ctx ? { approvedReason: ctx.reason } : {}),
						};
					},
					async invalidateSessions() {},
				};
				const deploy = async (own: pg.Pool) => {
					const kit = await engine.kit(mode, activated.activation, own, lifecycle, inspection);
					kits.push(kit);
					return { kit, auth: start(engine, kit, mode, own) };
				};
				const { kit, auth } = await deploy(pool);
				await run({
					handler: auth.handler,
					engine,
					ownerId: owner.id,
					memberId: member.id,
					owner: reconnect(auth.handler, owner.agent),
					members: getRolebookMembership(auth),
					replica: async () => getRolebookMembership((await deploy(poolOf(6))).auth),
					async document(id) {
						await engine.query(
							"INSERT INTO app.documents(tenant_id, id, version) VALUES (?, ?, '1')",
							[TENANT, id],
						);
						const actor = { type: "user", id: owner.id };
						const { document } = kit.adapters as Record<
							string,
							{ initializeResource(input: object): Promise<string> }
						>;
						expect(
							await document?.initializeResource({
								tenantId: TENANT,
								resourceId: id,
								actor,
								owner: actor,
								occurredAt: new Date(),
							}),
						).toBe("applied");
					},
				});
			} finally {
				for (const kit of kits) await kit.close();
				for (const each of pools) await each.end();
				await engine.close();
			}
		}

		test("24 first admissions started together in one tenant all succeed", () =>
			deployment(async (d) => {
				const ids: string[] = [];
				for (let i = 0; i < 24; i += 1)
					ids.push((await signUp(d.engine, d.handler, mode, `new${i}`)).id);
				const answers = await Promise.all(
					ids.map((subjectId) =>
						d.members.admitFirst({ tenantId: TENANT, subjectId }).catch((error: unknown) => error),
					),
				);
				expect(answers).toEqual(ids.map(() => ({ status: "admitted" })));
			}));

		test("24 first admissions in one tenant from four separate pools all succeed", () =>
			deployment(async (d) => {
				const ids: string[] = [];
				for (let i = 0; i < 24; i += 1)
					ids.push((await signUp(d.engine, d.handler, mode, `far${i}`)).id);
				const replicas = [d.members];
				while (replicas.length < 4) replicas.push(await d.replica());
				const answers = await Promise.all(
					ids.map((subjectId, i) =>
						replicas[i % 4]
							?.admitFirst({ tenantId: TENANT, subjectId })
							.catch((error: unknown) => error),
					),
				);
				expect(answers).toEqual(ids.map(() => ({ status: "admitted" })));
			}));

		test("20 suspensions apply while four loops provision the same tenant", () =>
			deployment(async (d) => {
				let done = false;
				const provisioned = new Set<unknown>();
				const loops = Array.from({ length: 4 }, async () => {
					while (!done) {
						const answer: unknown = await d.members
							.admitFirst({ tenantId: TENANT, subjectId: d.ownerId })
							.catch((error: unknown) => error);
						provisioned.add((answer as { readonly status?: unknown }).status ?? answer);
					}
				});
				const answers: unknown[] = [];
				try {
					for (let i = 0; i < 20; i += 1)
						answers.push(
							await d.members
								.suspend({
									tenantId: TENANT,
									subjectId: d.memberId,
									operationId: `suspend-${i}`,
									holdId: `hold-${i}`,
									reason: "review",
								})
								.catch((error: unknown) => error),
						);
				} finally {
					done = true;
					await Promise.all(loops);
				}
				expect(answers).toEqual(Array.from({ length: 20 }, () => ({ status: "suspended" })));
				expect([...provisioned]).toEqual(["already_admitted"]);
			}));

		test("grants on different UUID documents of one tenant apply 4 and 6 at a time, resending on the typed 503", () =>
			deployment(
				async (d) => {
					for (const parallel of [4, 6]) {
						const ids = Array.from({ length: 18 }, () => crypto.randomUUID());
						for (const id of ids) await d.document(id);
						/** Every answer of one grant, sent again with its key after the typed 503. */
						const grant = async (id: string) => {
							const answers: unknown[] = [];
							for (let sent = 0; sent <= 3; sent += 1) {
								const { status, body } = await d.owner.sharing("sharing.execute", {
									command: {
										kind: "grantRole",
										resource: { type: "document", id },
										subject: { type: "user", id: d.memberId },
										role: "viewer",
										idempotencyKey: `grant-${id}`,
									},
								});
								answers.push(status === 200 ? [status, body.code] : [status, body]);
								if (!Bun.deepEquals([status, body], [503, CONTENDED], true)) break;
							}
							return answers;
						};
						const queue = [...ids];
						const grants: unknown[][] = [];
						await Promise.all(
							Array.from({ length: parallel }, async () => {
								for (let id = queue.shift(); id !== undefined; id = queue.shift())
									grants.push(await grant(id));
							}),
						);
						// Contention may outlast a grant's attempts. Any other answer fails here in full.
						const applied = [200, "APPLIED"];
						expect(grants).toEqual(
							grants.map((answers) => [...answers.slice(1).map(() => [503, CONTENDED]), applied]),
						);
						// Each grant applied once, whether or not it was sent again.
						const once = ids.map((id) => ({ id, n: "1" })).sort((a, b) => (a.id < b.id ? -1 : 1));
						for (const from of [
							"auth.document_rolebook_member WHERE subject_id = ?",
							"auth.document_rolebook_audit WHERE action = 'member.granted' AND subject_id = ?",
						])
							expect(
								await d.engine.query(
									`SELECT resource_id::text AS id, count(*)::text AS n FROM ${from} AND resource_id::text = ANY(?::text[]) GROUP BY resource_id ORDER BY resource_id`,
									[d.memberId, ids],
								),
							).toEqual(once);
					}
				},
				undefined,
				"uuid",
			));

		test("a check or grant that a first admission overtakes fails closed and succeeds when sent again", () => {
			const outside = AsyncLocalStorage.snapshot();
			let overtake: "off" | "armed" | "next" = "off";
			let admit = async (): Promise<unknown> => undefined;
			return deployment(
				async (d) => {
					await d.document("d1");
					const document = { type: "document", id: "d1" };
					const requests = {
						"sharing.authorize": { resource: document, action: "read" },
						"sharing.execute": {
							command: {
								kind: "grantRole",
								resource: document,
								subject: { type: "user", id: d.memberId },
								role: "viewer",
								idempotencyKey: "overtaken",
							},
						},
					};
					for (const [operation, body] of Object.entries(requests)) {
						const { id } = await signUp(d.engine, d.handler, mode, operation.replace(".", "-"));
						let admission: unknown;
						admit = async () => {
							admission = await d.members.admitFirst({ tenantId: TENANT, subjectId: id });
						};
						overtake = "armed";
						const first = await d.owner.sharing(operation, body);
						expect([operation, overtake]).toEqual([operation, "off"]);
						expect(admission).toEqual({ status: "admitted" });
						expect([operation, first.status, first.body]).toEqual([
							operation,
							500,
							{ error: { code: "INTERNAL", message: "Internal error" } },
						]);
						const again = await d.owner.sharing(operation, body);
						expect([again.status, (again.body as { readonly code?: unknown }).code]).toEqual([
							200,
							operation === "sharing.authorize" ? "ALLOWED" : "APPLIED",
						]);
					}
				},
				(client) => {
					const original = client.query;
					client.query = (...args) => {
						const first = args[0] as string | { readonly text?: unknown } | undefined;
						const text = String(typeof first === "string" ? first : first?.text);
						// The request has pinned the tenant's counter once its first snapshot commits.
						if (overtake === "next" && text !== "COMMIT") {
							overtake = "off";
							return outside(admit).then(() => original.apply(client, args));
						}
						if (overtake === "armed" && text.includes("rblm_rec_tenant_counter")) overtake = "next";
						return original.apply(client, args);
					};
				},
			);
		});

		describe("an admission a concurrent writer aborts", () => {
			let aborts = 0;
			const abort = (client: Client) => {
				const original = client.query;
				client.query = (...args) => {
					const first = args[0] as string | { readonly text?: unknown } | undefined;
					const text = typeof first === "string" ? first : first?.text;
					if (aborts > 0 && typeof text === "string" && text.includes(LEDGER.bindings)) {
						aborts -= 1;
						return Promise.reject(Object.assign(new Error("aborted"), { code: "40001" }));
					}
					return original.apply(client, args);
				};
			};
			/** The answer of `send` when every attempt loses. */
			const losing = async <T>(send: () => Promise<T>): Promise<T> => {
				aborts = Number.POSITIVE_INFINITY;
				try {
					return await send();
				} finally {
					aborts = 0;
				}
			};

			test("is read again; when every attempt loses, an operation and the scope answer a typed 503", () =>
				deployment(async (d) => {
					await d.document("d1");
					const authorize = () =>
						d.owner.sharing("sharing.authorize", {
							resource: { type: "document", id: "d1" },
							action: "read",
						});
					const scope = () => d.owner.json("/rolebook/scope");
					aborts = 2;
					expect((await authorize()).body).toEqual({ allowed: true, code: "ALLOWED" });
					expect(aborts).toBe(0);
					aborts = 2;
					expect((await scope()).body).toMatchObject({ status: "ready" });
					expect(aborts).toBe(0);
					for (const send of [authorize, scope]) {
						const { status, body } = await losing(send);
						expect([status, body]).toEqual([503, CONTENDED]);
					}
				}, abort));

			for (const enabled of [false, true])
				test(`keeps the fixed answers of sharing.explain (inspection ${enabled ? "enabled" : "disabled"})`, () =>
					deployment(
						async (d) => {
							await d.document("d1");
							const explain = async () => {
								const { status, body } = await d.owner.sharing("sharing.explain", {
									resource: { type: "document", id: "d1" },
									action: "read",
								});
								return [status, body];
							};
							const disabled = [
								404,
								{ error: { code: "NOT_FOUND_OR_DENIED", message: "Not found or denied" } },
							];
							const failed = [
								503,
								{ error: { code: "INSPECTION_UNAVAILABLE", message: "Inspection unavailable" } },
							];
							expect(await losing(explain)).toEqual(enabled ? failed : disabled);
							// Without contention the same request reaches the inspection itself.
							const [status, body] = await explain();
							expect([status, body.code ?? body.error.code]).toEqual(
								enabled ? [200, "EXPLAINED"] : [404, "NOT_FOUND_OR_DENIED"],
							);
						},
						abort,
						"text",
						enabled,
					));
		});
	});
