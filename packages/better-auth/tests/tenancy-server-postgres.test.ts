/**
 * Track 2A on PostgreSQL: the bound server plugin over a scratch database on
 * `ROLEBOOK_POSTGRES_TEST_URL` (skipped without it; with `ROLEBOOK_REQUIRE_POSTGRES` and no URL
 * this file fails at load). Engine-specific cells: the server version, a database before Rolebook's
 * migration, a one-slot pool, a close during the readiness probe, a suspension and a new tenure
 * committed between admission and dispatch, a ledger table dropped after startup, a migrated but
 * unenrolled deployment, how pools reach Better Auth's bare tables (`?options=`, a role-level
 * `search_path`, a plain `public` pool, a TEMP shadow, a decoy schema with the same IDs), a backend
 * terminated during admission, and two Better Auth instances on one kit under interleaved load.
 *
 * World order: application tables, kit, `rolebook(kit)`, Better Auth's own unmodified migrations
 * (`session` and `account` keep their cascading foreign keys to `"user"`), Rolebook's migrations,
 * the ledger, offline enrollment and arming, then sign-ups and the operator's first admissions.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createPgExecutor } from "@rolebook/sharing-postgres";
import { betterAuth } from "better-auth";
import pg from "pg";
import { RolebookUnauthenticatedError } from "../src/errors.js";
import { getRolebook, getRolebookMigrations, getRolebookTenancy } from "../src/helpers.js";
import { captureBinding } from "../src/membership-binding-config.js";
import type { Row } from "../src/membership-evidence.js";
import { createMembershipLedgerMigrator } from "../src/membership-ledger-migration.js";
import { planReconciliation } from "../src/membership-reconciliation-plan.js";
import { enrollmentWitness } from "../src/membership-reconciliation.js";
import { rolebookTenancy } from "../src/plugin.js";
import type { BoundOperator, ReconciliationMandate } from "../src/tenancy-contract.js";
import { boundOperator } from "../src/tenancy-kit.js";
import { captureTenancyOptions } from "../src/tenancy-options.js";
import { type BoundKit, buildTenancyKit } from "../src/tenancy-runtime.js";
import { useAdmissionHook } from "../src/tenancy-server.js";
import { WIRE_REFUSALS, type WireRefusalName } from "../src/tenancy-wire.js";
import { Agent, BASE, ORIGIN, SECRET } from "./harness.js";
import {
	EPOCH,
	LEDGER,
	OTHER_TENANT,
	pgOptions,
	TENANT,
	type WorldMode,
} from "./tenancy-fixture.js";

setDefaultTimeout(120_000);

const POSTGRES_URL = process.env.ROLEBOOK_POSTGRES_TEST_URL?.trim() || undefined;
const REQUIRED = /^(1|true|yes|on)$/i.test(process.env.ROLEBOOK_REQUIRE_POSTGRES?.trim() ?? "");
if (REQUIRED && POSTGRES_URL === undefined)
	throw new Error("ROLEBOOK_REQUIRE_POSTGRES is set but ROLEBOOK_POSTGRES_TEST_URL is empty");

const MODES: readonly WorldMode[] = ["single", "membership-table"];
const PASSWORD = "correct-horse-battery-staple";
const PATH = "rolebook,pg_catalog";
const SEARCH_PATH = `-c search_path=${PATH}`;

interface Scratch {
	readonly url: string;
	/** The pool the kit and Better Auth share. */
	readonly pool: pg.Pool;
	/** An independent connection: the writer and the observer, never on the kit's pool. */
	readonly observer: pg.Pool;
	query(sql: string, values?: readonly unknown[]): Promise<Row[]>;
	close(): Promise<void>;
}

/** `?` placeholders on a pool. */
const queryOn =
	(pool: pg.Pool) =>
	async (text: string, values: readonly unknown[] = []): Promise<Row[]> => {
		let index = 0;
		return (
			await pool.query(
				text.replaceAll("?", () => `$${++index}`),
				[...values],
			)
		).rows as Row[];
	};

/** The default pool: Better Auth's unqualified tables resolve to `rolebook` through `options`. */
const searchPathPool =
	(max = 6, path = SEARCH_PATH) =>
	(url: string) =>
		new pg.Pool({ connectionString: url, max, options: path });

/** A scratch database, then `setup` on its URL, then the kit's pool and an observer. */
async function scratch(
	pool: (url: string) => pg.Pool = searchPathPool(),
	setup?: (url: string) => Promise<void>,
): Promise<Scratch> {
	const { createScratchDatabase } = await import("./pg-setup.js");
	const { dropScratchDatabase } = await import("./membership-reconciliation-fixtures.js");
	const database = await createScratchDatabase(`tsrvpg_${crypto.randomUUID().replaceAll("-", "")}`);
	await setup?.(database.url);
	const kitPool = pool(database.url);
	const observer = new pg.Pool({ connectionString: database.url, max: 2 });
	return {
		url: database.url,
		pool: kitPool,
		observer,
		query: queryOn(observer),
		async close() {
			await kitPool.end();
			await observer.end();
			await dropScratchDatabase(database);
		},
	};
}

/** The application's tables: Better Auth's user table in `auth`, membership in its own schema. */
async function schemaFor(s: Scratch, mode: WorldMode, auth = "rolebook") {
	await s.query(
		[
			"CREATE SCHEMA app",
			"CREATE SCHEMA org",
			"CREATE SCHEMA ledger",
			...(auth === "public" ? [] : [`CREATE SCHEMA ${auth}`]),
			"CREATE SCHEMA rolebook_membership",
			`CREATE TABLE ${auth}."user"(id text PRIMARY KEY, name text NOT NULL, email text NOT NULL UNIQUE, "emailVerified" boolean NOT NULL, image text, "createdAt" timestamptz NOT NULL, "updatedAt" timestamptz NOT NULL, incarnation text, active boolean)`,
			...(mode === "membership-table"
				? [
						"CREATE TABLE org.membership(tenant_id text NOT NULL, user_id text NOT NULL, tenure text, status text, UNIQUE(user_id, tenant_id))",
					]
				: []),
			"CREATE TABLE app.documents(tenant_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY(tenant_id, id))",
		].join(";"),
	);
}

function makeAuth(pool: pg.Pool, plugins: readonly unknown[]) {
	return betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: pool,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		user: {
			additionalFields: {
				incarnation: { type: "string", required: false, input: false },
				active: { type: "boolean", required: false, input: false },
			},
		},
		plugins: [...plugins] as never,
	});
}

/** Better Auth's own unmodified migrations: `session` and `account` reference `"user"`. */
async function authTables(auth: { options: unknown }) {
	const { getMigrations } = await import("better-auth/db/migration");
	const migrations = await getMigrations(auth.options as never);
	expect((await migrations.compileMigrations()).toLowerCase()).toContain(
		'references "user" ("id") on delete cascade',
	);
	await migrations.runMigrations();
}

interface WorldInput {
	/** Rolebook's migrations and the ledger (default true). */
	readonly migrate?: boolean;
	/** With `migrate`, enrollment, arming and first admissions (default true). */
	readonly enroll?: boolean;
	/** The kit's pool over the scratch URL (default: `search_path` in `options`). */
	readonly pool?: (url: string) => pg.Pool;
	/** Runs on the scratch URL before the kit's pool exists. */
	readonly setup?: (url: string) => Promise<void>;
	/** The schema of Better Auth's tables and Sharing's (default `rolebook`). */
	readonly authSchema?: string;
}

interface World {
	readonly mode: WorldMode;
	readonly s: Scratch;
	readonly kit: BoundKit;
	readonly auth: ReturnType<typeof makeAuth>;
	readonly operator: BoundOperator;
	readonly owner: Agent;
	readonly ownerId: string;
	/** Admitted, owns nothing. */
	readonly member: Agent;
	readonly memberId: string;
	/** Signed up, never eligible: inactive (single) or without a membership. */
	readonly outsider: Agent;
	readonly outsiderId: string;
	/** The generation each first admission in `acme` answered, by user ID. */
	readonly generations: ReadonlyMap<string, bigint>;
	readonly reports: unknown[];
	/** Better Auth's and Sharing's schema. */
	readonly schema: string;
	makeAuth(plugins: readonly unknown[]): ReturnType<typeof makeAuth>;
	headers(agent?: Agent): Headers;
	/** Writer: suspend (or reinstate) `user` in `acme`. */
	suspend(user?: string, active?: boolean): Promise<void>;
	/** Writer: a new tenure (membership-table) or account incarnation (single) for `user`. */
	retenure(user: string, value: string): Promise<void>;
	createDocument(id: string, tenant?: string): Promise<void>;
	/** Rows in the document's grant, audit and idempotency tables. */
	effects(): Promise<number>;
	idempotencyKeys(): Promise<unknown[]>;
}

async function withWorld(
	mode: WorldMode,
	run: (world: World) => Promise<void>,
	input: WorldInput & { readonly max?: number } = {},
): Promise<void> {
	const schema = input.authSchema ?? "rolebook";
	const s = await scratch(input.pool ?? searchPathPool(input.max), input.setup);
	let kit: BoundKit | undefined;
	try {
		await schemaFor(s, mode, schema);
		const reports: unknown[] = [];
		const options = pgOptions(s.pool, createPgExecutor(s.pool), mode, {
			betterAuthTables: { schema, user: "user" },
			catalog: { sharingSchema: schema },
			onInternalError: (error: unknown) => {
				reports.push(error);
			},
		});
		kit = await buildTenancyKit(options);
		const built = kit;
		const plugin = rolebookTenancy(
			built,
			(mode === "membership-table" ? { resolveTenant: () => TENANT } : {}) as never,
		);
		const auth = makeAuth(s.pool, [plugin]);
		const operator = boundOperator(built);
		await authTables(auth);
		const enroll = input.migrate !== false && input.enroll !== false;
		if (input.migrate !== false) {
			await getRolebookMigrations(auth).apply();
			await createMembershipLedgerMigrator({
				dialect: "postgres",
				ledger: { ...LEDGER, schema: "ledger" },
			}).apply(s.pool as never);
		}
		if (enroll) {
			const enrolled = await operator.enroll();
			if (!enrolled.enrolled) throw new Error(`enrollment refused: ${enrolled.reason}`);
			const captured = captureTenancyOptions(options);
			if (captured.mode === "organization") throw new Error("expected a bound arm");
			const binding = captureBinding(captured.verifier.options, captured.verifier.context);
			const rows = await s.query(
				`SELECT tenant_id, subject_id, membership_incarnation AS tenure, user_incarnation AS account FROM ledger.${LEDGER.bindings}`,
			);
			const client = await s.pool.connect();
			let seal: Awaited<ReturnType<ReturnType<typeof planReconciliation>["arm"]>>;
			try {
				await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
				try {
					seal = await planReconciliation(binding, EPOCH, { bareUser: true }).arm(
						async (sql, values) => (await client.query(sql, [...values])).rows as Row[],
						enrollmentWitness(binding, rows),
					);
					await client.query("COMMIT");
				} catch (error) {
					await client.query("ROLLBACK");
					throw error;
				}
			} finally {
				client.release();
			}
			operator.arm({ ...seal });
		}
		const user = `${schema}."user"`;
		const generations = new Map<string, bigint>();
		const signUp = async (name: string, eligible: boolean) => {
			const agent = new Agent(auth.handler);
			const signed = await agent.json("/sign-up/email", {
				body: { name, email: `${name}@example.test`, password: PASSWORD },
			});
			if (signed.status !== 200) throw new Error(`sign-up ${signed.status}`);
			const id = signed.body.user.id as string;
			await s.query(`UPDATE ${user} SET incarnation = ?, active = ? WHERE id = ?`, [
				`inc-${name}`,
				eligible || mode === "membership-table",
				id,
			]);
			if (!eligible) return { agent, id };
			const tenants = mode === "single" || name !== "owner" ? [TENANT] : [TENANT, OTHER_TENANT];
			for (const tenant of tenants) {
				if (mode === "membership-table")
					await s.query(
						"INSERT INTO org.membership(tenant_id, user_id, tenure, status) VALUES (?, ?, ?, 'active')",
						[tenant, id, `tenure-${name}-${tenant}`],
					);
				if (enroll) {
					const admitted = await operator.admitFirst({ tenantId: tenant, subjectId: id });
					if (admitted.status !== "admitted")
						throw new Error(`first admission: ${admitted.status}`);
					if (tenant === TENANT) generations.set(id, admitted.generation);
				}
			}
			return { agent, id };
		};
		const { agent: owner, id: ownerId } = await signUp("owner", true);
		const { agent: member, id: memberId } = await signUp("member", true);
		const { agent: outsider, id: outsiderId } = await signUp("outsider", false);
		const effectTables = [
			"document_rolebook_member",
			"document_rolebook_audit",
			"document_rolebook_idempotency",
		].map((table) => `${schema}.${table}`);
		await run({
			mode,
			s,
			kit: built,
			auth,
			operator,
			owner,
			ownerId,
			member,
			memberId,
			outsider,
			outsiderId,
			generations,
			reports,
			schema,
			makeAuth: (plugins) => makeAuth(s.pool, plugins),
			headers: (agent = owner) => new Headers({ cookie: agent.cookieHeader() }),
			async suspend(target = ownerId, active = false) {
				await s.query(
					mode === "single"
						? `UPDATE ${user} SET active = ? WHERE id = ?`
						: "UPDATE org.membership SET status = ? WHERE user_id = ? AND tenant_id = ?",
					mode === "single" ? [active, target] : [active ? "active" : "suspended", target, TENANT],
				);
			},
			async retenure(target, value) {
				await s.query(
					mode === "single"
						? `UPDATE ${user} SET incarnation = ? WHERE id = ?`
						: "UPDATE org.membership SET tenure = ? WHERE user_id = ? AND tenant_id = ?",
					mode === "single" ? [value, target] : [value, target, TENANT],
				);
			},
			async createDocument(id, tenant = TENANT) {
				await s.query("INSERT INTO app.documents(tenant_id, id, version) VALUES (?, ?, '1')", [
					tenant,
					id,
				]);
				const adapter = built.adapters.document as unknown as {
					initializeResource(input: object): Promise<string>;
				};
				const result = await adapter.initializeResource({
					tenantId: tenant,
					resourceId: id,
					actor: { type: "user", id: ownerId },
					owner: { type: "user", id: ownerId },
					occurredAt: new Date(),
				});
				if (result !== "applied") throw new Error(`initialize: ${result}`);
			},
			async effects() {
				let total = 0;
				for (const table of effectTables)
					total += Number((await s.query(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]?.n);
				return total;
			},
			async idempotencyKeys() {
				return (
					await s.query(
						`SELECT idempotency_key AS k FROM ${schema}.document_rolebook_idempotency ORDER BY 1`,
					)
				).map((row) => row.k);
			},
		});
	} finally {
		useAdmissionHook(undefined);
		await kit?.close();
		await s.close();
	}
}

function expectRefusal(
	response: { status: number; body: unknown; response: Response },
	name: WireRefusalName,
) {
	const refusal = WIRE_REFUSALS[name];
	expect(response.status).toBe(refusal.status);
	expect(response.body).toEqual({ error: { code: refusal.code, message: refusal.message } });
	expect(response.response.headers.get("cache-control")).toBe("no-store");
}

const discover = (agent: Agent) => agent.json("/rolebook/scope");
const grant = (agent: Agent, subject: string, key: string, id = "doc-1") =>
	agent.sharing("sharing.execute", {
		command: {
			kind: "grantRole",
			resource: { type: "document", id },
			subject: { type: "user", id: subject },
			role: "viewer",
			idempotencyKey: key,
		},
	});
const leave = (agent: Agent, key: string) =>
	agent.sharing("sharing.execute", {
		command: { kind: "leave", resource: { type: "document", id: "doc-1" }, idempotencyKey: key },
	});
const codeOf = (error: unknown) => (error as { readonly code?: unknown }).code;
type ReadyBody = { status: string; scope: { actor: string; tenant: string; policy: string } };
/** The member's next tenure (membership-table) or account incarnation (single). */
const NEXT: Record<WorldMode, string> = { single: "inc-next", "membership-table": "tenure-next" };
/** The operator's replacement of the member at the next generation, the owner acting. */
function replaceMandate(w: World): ReconciliationMandate {
	const single = w.mode === "single";
	return {
		tenantId: TENANT,
		subjectId: w.memberId,
		operationId: "replace-member",
		expectedGeneration: w.generations.get(w.memberId) as bigint,
		intent: "replace",
		nextM: single ? null : NEXT[w.mode],
		nextU: single ? NEXT[w.mode] : null,
		actor: w.ownerId,
		actorGeneration: w.generations.get(w.ownerId) as bigint,
		oldM: single ? null : `tenure-member-${TENANT}`,
		oldU: single ? "inc-member" : null,
		permanent: true,
		proof: "event",
		// Replacing the account invalidates its sessions.
		sessionsInvalidated: single,
	};
}
/** The schema a bare relation name resolves to on one of `pool`'s connections. */
async function bareSchema(pool: pg.Pool, name: string): Promise<unknown> {
	return (
		await pool.query(
			"SELECT n.nspname AS schema FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass($1)",
			[name],
		)
	).rows[0]?.schema;
}

/**
 * The statements that recreate `table` exactly as the catalog defines it: columns, constraints
 * other than NOT NULL (recreated with the columns), indexes no constraint owns, then its own
 * triggers (their functions survive the drop). Nothing references it.
 */
async function tableDefinition(s: Scratch, table: string): Promise<string[]> {
	const columns = await s.query(
		"SELECT quote_ident(a.attname) AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS required, pg_get_expr(d.adbin, d.adrelid) AS fallback FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum WHERE a.attrelid = ?::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
		[table],
	);
	const constraints = await s.query(
		"SELECT quote_ident(conname) AS name, pg_get_constraintdef(oid) AS definition FROM pg_catalog.pg_constraint WHERE conrelid = ?::regclass AND contype <> 'n' ORDER BY contype = 'f', conname",
		[table],
	);
	const indexes = await s.query(
		"SELECT pg_get_indexdef(i.indexrelid) AS definition FROM pg_catalog.pg_index i WHERE i.indrelid = ?::regclass AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = i.indexrelid) ORDER BY 1",
		[table],
	);
	const triggers = await s.query(
		"SELECT pg_get_triggerdef(oid) AS definition FROM pg_catalog.pg_trigger WHERE tgrelid = ?::regclass AND NOT tgisinternal ORDER BY tgname",
		[table],
	);
	const referenced = await s.query(
		"SELECT COUNT(*)::int AS n FROM pg_catalog.pg_constraint WHERE confrelid = ?::regclass AND conrelid <> confrelid",
		[table],
	);
	expect(referenced[0]?.n).toBe(0);
	return [
		`CREATE TABLE ${table}(${columns
			.map(
				(column) =>
					`${column.name} ${column.type}${column.required ? " NOT NULL" : ""}${column.fallback === null ? "" : ` DEFAULT ${column.fallback}`}`,
			)
			.join(", ")})`,
		...constraints.map(
			(constraint) =>
				`ALTER TABLE ${table} ADD CONSTRAINT ${constraint.name} ${constraint.definition}`,
		),
		...indexes.map((index) => String(index.definition)),
		...triggers.map((trigger) => String(trigger.definition)),
	];
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
}
const authorize = (agent: Agent, id = "doc-1") =>
	agent.sharing("sharing.authorize", { resource: { type: "document", id }, action: "read" });

describe.skipIf(POSTGRES_URL === undefined)("tenancy server on PostgreSQL: runtime", () => {
	test("P1: PostgreSQL 18", async () => {
		const s = await scratch();
		try {
			const [row] = await s.query("SELECT current_setting('server_version_num') AS num");
			// Recorded, and pinned to the major version only.
			expect(String(row?.num)).toMatch(/^18\d{4}$/);
		} finally {
			await s.close();
		}
	});
});

for (const mode of MODES)
	describe.skipIf(POSTGRES_URL === undefined)(`tenancy server on PostgreSQL: ${mode}`, () => {
		test("P2/Q1: before Rolebook's migration discovery and operations are unavailable, and nothing runs DDL", () =>
			withWorld(
				mode,
				async (w) => {
					const tables = () =>
						w.s.query(
							"SELECT n.nspname AS schema, c.relname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('rolebook', 'rolebook_membership', 'ledger', 'app', 'org') ORDER BY 1, 2",
						);
					const before = await tables();
					await expectRefusal(await discover(w.owner), "schemaUnavailable");
					await expectRefusal(await authorize(w.owner), "schemaUnavailable");
					expect(await tables()).toEqual(before);
				},
				{ migrate: false },
			));

		test("P4: a one-slot pool serves discovery, operations and the helper without deadlock", () =>
			withWorld(
				mode,
				async (w) => {
					await w.createDocument("doc-1");
					const scope = await discover(w.owner);
					expect(scope.status).toBe(200);
					expect((scope.body as { scope: { tenant: string } }).scope.tenant).toBe(TENANT);
					const allowed = await authorize(w.owner);
					expect(allowed.body).toEqual({ allowed: true, code: "ALLOWED" });
					const helper = await getRolebook(w.auth).forRequest(
						new Headers({ cookie: w.owner.cookieHeader() }),
					);
					expect(helper.tenant).toBe(TENANT);
					expect(
						await helper.can({ type: "document", id: "doc-1" } as never, "read" as never),
					).toBe(true);
				},
				{ max: 1 },
			));

		test("P2/Q2: a close while the readiness probe is awaited is unavailable", () =>
			withWorld(mode, async (w) => {
				const { useReadyProbeHook } = await import("../src/factory.js");
				await w.createDocument("doc-1");
				useReadyProbeHook(async (kit) => {
					useReadyProbeHook(undefined);
					await (kit as BoundKit).close();
				});
				try {
					await expectRefusal(await authorize(w.owner), "schemaUnavailable");
				} finally {
					useReadyProbeHook(undefined);
				}
				await expectRefusal(await discover(w.owner), "schemaUnavailable");
			}));

		test("P2/P3/Q7: a suspension committed between admission and dispatch never succeeds", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				await w.createDocument("doc-2");
				// Unraced, the same mutation succeeds and leaves its effects.
				expect((await grant(w.owner, w.memberId, "q7-baseline", "doc-2")).body).toEqual({
					ok: true,
					code: "APPLIED",
					sharingRevision: "1",
				});
				const before = await w.effects();
				const suspendAfterAdmission = () =>
					useAdmissionHook(async () => {
						useAdmissionHook(undefined);
						await w.suspend();
					});
				// A read: refused under the stale admission, reported once.
				suspendAfterAdmission();
				expectRefusal(await authorize(w.owner), "internal");
				expect(w.reports.map(codeOf)).toEqual(["EVIDENCE_MISSING"]);
				await w.suspend(w.ownerId, true);
				// A mutation: the same typed failure, and nothing written (the suspension committed
				// first, so no retry of the attempt can succeed under the old generation).
				suspendAfterAdmission();
				expectRefusal(await grant(w.owner, w.memberId, "q7-raced"), "internal");
				expect(w.reports.map(codeOf)).toEqual(["EVIDENCE_MISSING", "EVIDENCE_MISSING"]);
				expect(await w.effects()).toBe(before);
				expect(await w.idempotencyKeys()).toEqual(["q7-baseline"]);
				expect((await discover(w.owner)).body).toEqual({ status: "no_active_organization" });
			}));

		test("P2/Q8: a new tenure with the same IDs committed between admission and dispatch never succeeds", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				expect((await grant(w.owner, w.memberId, "q8-grant")).status).toBe(200);
				const first = (await discover(w.member)).body as ReadyBody;
				const phases: unknown[] = [];
				let reconciled = Number.NaN;
				useAdmissionHook(async () => {
					useAdmissionHook(undefined);
					await w.retenure(w.memberId, NEXT[mode]);
					const replace = replaceMandate(w);
					for (const phase of ["start", "step", "finish"] as const)
						phases.push(await w.operator.reconcile(phase, replace));
					reconciled = await w.effects();
				});
				expectRefusal(await leave(w.member, "q8-raced"), "internal");
				expect(phases).toEqual([
					{ status: "blocked" },
					{ status: "progress" },
					{ status: "rebound" },
				]);
				expect(w.reports.map(codeOf)).toEqual(["EVIDENCE_MISSING"]);
				expect(await w.effects()).toBe(reconciled);
				expect(
					(await w.idempotencyKeys()).filter((key) => !String(key).startsWith("rec_")),
				).toEqual(["q8-grant"]);
				const next = (await discover(w.member)).body as ReadyBody;
				expect(next.status).toBe("ready");
				expect(next.scope.actor).toBe(first.scope.actor);
				expect(next.scope.tenant).toBe(first.scope.tenant);
				expect(next.scope.policy).not.toBe(first.scope.policy);
			}));

		test("P2/Q10: a ledger table dropped after startup is unavailable, and restoring it recovers without a restart", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				expect((await authorize(w.owner)).status).toBe(200);
				const bindings = `ledger.${LEDGER.bindings}`;
				const rows = await w.s.query(`SELECT * FROM ${bindings} ORDER BY subject_id, tenant_id`);
				expect(rows.length).toBe(mode === "single" ? 2 : 3);
				const ddl = await tableDefinition(w.s, bindings);
				await w.s.query(`DROP TABLE ${bindings}`);
				// Admission throws the driver's own error (undefined_table), and readiness is false: 503.
				const helper = await rejection(getRolebookTenancy(w.auth).forRequest(w.headers()));
				expect(codeOf(helper)).toBe("42P01");
				expect(await w.kit.ready()).toBe(false);
				expectRefusal(await discover(w.owner), "schemaUnavailable");
				expectRefusal(await authorize(w.owner), "schemaUnavailable");
				// Restored from its catalog definition, with the same rows.
				for (const statement of ddl) await w.s.query(statement);
				for (const row of rows) {
					const columns = Object.keys(row);
					await w.s.query(
						`INSERT INTO ${bindings}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
						columns.map((column) => row[column]),
					);
				}
				expect(await w.kit.ready()).toBe(true);
				expect((await discover(w.owner)).body).toMatchObject({ status: "ready" });
				expect((await authorize(w.owner)).body).toEqual({ allowed: true, code: "ALLOWED" });
				expect((await getRolebookTenancy(w.auth).forRequest(w.headers())).tenant).toBe(TENANT);
			}));

		test("P2/Q10: migrated but not enrolled: no scope, never a ready one", () =>
			withWorld(
				mode,
				async (w) => {
					expect(await w.kit.ready()).toBe(true);
					expect((await discover(w.owner)).body).toEqual({ status: "no_active_organization" });
					expectRefusal(await authorize(w.owner), "noTenantContext");
					expect(
						await rejection(getRolebookTenancy(w.auth).forRequest(w.headers())),
					).toBeInstanceOf(RolebookUnauthenticatedError);
					expect(w.reports).toEqual([]);
					expect(
						codeOf(
							await rejection(w.operator.admitFirst({ tenantId: TENANT, subjectId: w.ownerId })),
						),
					).toBe("INVALID_OPTIONS");
				},
				{ enroll: false },
			));

		test.each([
			[
				"the ?options= connection-string form",
				{
					pool: (url: string) =>
						new pg.Pool({
							connectionString: `${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${PATH}`)}`,
							max: 6,
						}),
				},
				PATH,
			],
			[
				"a role-level search_path in the database",
				{
					setup: async (url: string) => {
						const setup = new pg.Pool({ connectionString: url, max: 1 });
						try {
							await setup.query(
								`ALTER ROLE CURRENT_USER IN DATABASE "${new URL(url).pathname.slice(1)}" SET search_path = ${PATH}`,
							);
						} finally {
							await setup.end();
						}
					},
					pool: (url: string) => new pg.Pool({ connectionString: url, max: 6 }),
				},
				PATH,
			],
			[
				"a plain pool with Better Auth on public",
				{
					authSchema: "public",
					pool: (url: string) => new pg.Pool({ connectionString: url, max: 6 }),
				},
				'"$user", public',
			],
		] as const)(
			"P6: %s reaches Better Auth's tables; selection and admission follow",
			(_, input, path) =>
				withWorld(
					mode,
					async (w) => {
						expect(
							String((await w.s.pool.query("SHOW search_path")).rows[0]?.search_path).replaceAll(
								" ",
								"",
							),
						).toBe(path.replaceAll(" ", ""));
						// No static search_path the plugin could have read: the pool carries none.
						expect(
							(w.s.pool as unknown as { options: { options?: unknown } }).options.options,
						).toBe(undefined);
						await w.createDocument("doc-1");
						expect((await discover(w.owner)).body).toMatchObject({
							status: "ready",
							scope: { actor: w.ownerId, tenant: TENANT },
						});
						expect((await authorize(w.owner)).body).toEqual({ allowed: true, code: "ALLOWED" });
						expect((await getRolebookTenancy(w.auth).forRequest(w.headers())).tenant).toBe(TENANT);
						expect((await discover(w.outsider)).body).toEqual({ status: "no_active_organization" });
					},
					input,
				),
		);

		test('P6: a TEMP shadow of "user" is refused, even as an exact copy; dropping it recovers', () =>
			withWorld(
				mode,
				async (w) => {
					await w.createDocument("doc-1");
					expect((await authorize(w.owner)).status).toBe(200);
					// The pool's one connection: Better Auth now reads its session user from the shadow.
					await w.s.pool.query(
						`CREATE TEMP TABLE "user" (LIKE rolebook."user" INCLUDING ALL); INSERT INTO pg_temp."user" SELECT * FROM rolebook."user"`,
					);
					expect(await bareSchema(w.s.pool, '"user"')).toMatch(/^pg_temp_\d+$/);
					expect(await w.kit.ready()).toBe(false);
					expectRefusal(await discover(w.owner), "schemaUnavailable");
					expectRefusal(await authorize(w.owner), "schemaUnavailable");
					await w.s.pool.query(`DROP TABLE pg_temp."user"`);
					expect(await w.kit.ready()).toBe(true);
					expect((await authorize(w.owner)).body).toEqual({ allowed: true, code: "ALLOWED" });
				},
				{ max: 1 },
			));

		test("P6: a decoy user and membership schema with the same IDs never admits", () =>
			withWorld(
				mode,
				async (w) => {
					await w.createDocument("doc-1");
					// The decoy: every user active, every user a member of acme and globex, same IDs.
					await w.s.query(
						[
							"CREATE SCHEMA decoy",
							`CREATE TABLE decoy."user" AS SELECT * FROM rolebook."user"`,
							`UPDATE decoy."user" SET active = TRUE`,
							"CREATE TABLE decoy.membership(tenant_id text NOT NULL, user_id text NOT NULL, tenure text, status text)",
						].join(";"),
					);
					for (const id of [w.ownerId, w.memberId, w.outsiderId])
						for (const tenant of [TENANT, OTHER_TENANT])
							await w.s.query("INSERT INTO decoy.membership VALUES (?, ?, ?, 'active')", [
								tenant,
								id,
								`tenure-decoy`,
							]);
					// Bare names: "user" is Better Auth's bound table, but membership finds the decoy;
					// the bound membership table lives in its own schema, off the search path.
					expect(await bareSchema(w.s.pool, '"user"')).toBe("rolebook");
					expect(await bareSchema(w.s.pool, "membership")).toBe("decoy");
					await w.suspend(w.ownerId);
					// Neither the outsider nor the suspended owner is admitted through the decoy.
					for (const agent of [w.outsider, w.owner]) {
						expect((await discover(agent)).body).toEqual({ status: "no_active_organization" });
						expectRefusal(await authorize(agent), "noTenantContext");
						expect(
							await rejection(getRolebookTenancy(w.auth).forRequest(w.headers(agent))),
						).toBeInstanceOf(RolebookUnauthenticatedError);
					}
					// The member, eligible in the bound tables, is admitted to acme alone.
					expect((await discover(w.member)).body).toMatchObject({
						status: "ready",
						scope: { actor: w.memberId, tenant: TENANT },
					});
					expect(w.reports).toEqual([]);
				},
				{ pool: searchPathPool(6, "-c search_path=rolebook,decoy,pg_catalog") },
			));

		test("P8: a backend terminated during admission is an internal error once, the next request succeeds, and no transaction is left open", () => {
			const state: { observer?: pg.Pool | undefined; terminated?: number; poolErrors: unknown[] } =
				{
					poolErrors: [],
				};
			return withWorld(
				mode,
				async (w) => {
					await w.createDocument("doc-1");
					expect((await authorize(w.owner)).status).toBe(200);
					state.observer = w.s.observer;
					// The admission seam runs only after admission returns: it never runs here.
					let admitted = false;
					useAdmissionHook(async () => {
						admitted = true;
					});
					const killed = await authorize(w.owner);
					useAdmissionHook(undefined);
					expect(admitted).toBe(false);
					expectRefusal(killed, "internal");
					expect(String((w.reports[0] as Error).message)).toContain("connection");
					// The seam fired exactly once.
					expect(state.observer === undefined).toBe(true);
					expect(w.reports.length).toBe(1);
					expect((await authorize(w.owner)).body).toEqual({ allowed: true, code: "ALLOWED" });
					expect(w.reports.length).toBe(1);
					const sessions = await w.s.query(
						"SELECT pid, state FROM pg_catalog.pg_stat_activity WHERE datname = current_database()",
					);
					expect(sessions.map((row) => row.pid)).not.toContain(state.terminated);
					expect(
						sessions.filter((row) => String(row.state).startsWith("idle in transaction")),
					).toEqual([]);
				},
				{
					pool: (url) => {
						const pool = new pg.Pool({ connectionString: url, max: 6, options: SEARCH_PATH });
						pool.on("error", (error) => state.poolErrors.push(error));
						pool.on("connect", (client) => {
							const original = client.query;
							client.query = function (this: unknown, ...args: unknown[]) {
								const text =
									typeof args[0] === "string" ? args[0] : (args[0] as { text?: unknown })?.text;
								const observer = state.observer;
								if (
									observer !== undefined &&
									typeof text === "string" &&
									text.includes(LEDGER.bindings) &&
									typeof args.at(-1) !== "function"
								) {
									state.observer = undefined;
									const pid = (client as unknown as { processID: number }).processID;
									state.terminated = pid;
									return observer
										.query("SELECT pg_terminate_backend($1, 10000) AS done", [pid])
										.then(() => (original as (...a: unknown[]) => unknown).apply(client, args));
								}
								return (original as (...a: unknown[]) => unknown).apply(client, args);
							} as typeof client.query;
						});
						return pool;
					},
				},
			);
		});

		if (mode === "membership-table")
			test("P7: two Better Auth instances on one kit keep their own resolvers under 50 interleaved requests", () =>
				withWorld(mode, async (w) => {
					await w.createDocument("doc-a", TENANT);
					await w.createDocument("doc-b", OTHER_TENANT);
					const authB = w.makeAuth([
						rolebookTenancy(w.kit, { resolveTenant: () => OTHER_TENANT } as never),
					]);
					const agentB = new Agent(authB.handler);
					for (const [name, value] of w.owner.cookies) agentB.cookies.set(name, value);
					const results = await Promise.all(
						Array.from({ length: 50 }, async (_, index) => {
							const agent = index % 2 === 0 ? w.owner : agentB;
							const tenant = index % 2 === 0 ? TENANT : OTHER_TENANT;
							const scope = await discover(agent);
							const allowed = await authorize(agent, index % 2 === 0 ? "doc-a" : "doc-b");
							return { tenant, scope: scope.body, allowed: allowed.body };
						}),
					);
					for (const result of results) {
						expect((result.scope as { scope: { tenant: string } }).scope.tenant).toBe(
							result.tenant,
						);
						expect(result.allowed).toEqual({ allowed: true, code: "ALLOWED" });
					}
				}));
	});
