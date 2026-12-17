/**
 * Track 2A on SQLite: the bound server plugin over a canonical temporary WAL file, with an
 * independent writer connection. Engine-specific cells: the runtime version, a database before
 * Rolebook's migration, close races around readiness and admission, the shared in-flight readiness
 * probe, a suspension and a new tenure committed between admission and dispatch (for a read and a
 * mutation), a writer holding the write lock during dispatch, a ledger table dropped after startup,
 * a migrated but unenrolled deployment, and Better Auth's session refresh cookie beside the fixed
 * headers.
 *
 * World order: application tables, kit, `rolebook(kit)`, Better Auth's own unmodified migrations
 * (`session` and `account` keep their cascading foreign keys to `"user"`), Rolebook's migrations,
 * the ledger, offline enrollment and arming, then sign-ups and the operator's first admissions.
 */
import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { RolebookUnauthenticatedError } from "../src/errors.js";
import { getRolebookMigrations, getRolebookTenancy } from "../src/helpers.js";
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
	SETTINGS,
	sqliteOptions,
	TENANT,
	type WorldMode,
} from "./tenancy-fixture.js";

setDefaultTimeout(60_000);

const MODES: readonly WorldMode[] = ["single", "membership-table"];
const PASSWORD = "correct-horse-battery-staple";
/** Where a Sharing mutation on a document leaves its effects. */
const EFFECT_TABLES = [
	"document_rolebook_member",
	"document_rolebook_audit",
	"document_rolebook_idempotency",
] as const;
const TABLES_MISSING =
	"Rolebook sharing tables are missing; run getRolebookMigrations(auth).apply()";

const DDL = {
	user: `CREATE TABLE "user"(id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL, image TEXT, createdAt DATE NOT NULL, updatedAt DATE NOT NULL, incarnation TEXT, active INTEGER)`,
	membership:
		"CREATE TABLE membership(tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, tenure TEXT, status TEXT, UNIQUE(user_id, tenant_id))",
	documents:
		"CREATE TABLE documents(tenant_id TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(tenant_id, id))",
};

interface World {
	readonly mode: WorldMode;
	readonly file: string;
	readonly db: Database;
	readonly kit: BoundKit;
	readonly auth: ReturnType<typeof makeAuth>;
	readonly owner: Agent;
	readonly ownerId: string;
	/** A second admitted user, who owns nothing. */
	readonly member: Agent;
	readonly memberId: string;
	readonly operator: BoundOperator;
	/** The generation each first admission answered, by user ID. */
	readonly generations: ReadonlyMap<string, bigint>;
	readonly reports: unknown[];
	/** A second connection to the same file: the independent writer. */
	readonly writer: Database;
	all(sql: string, values?: readonly unknown[]): Row[];
	/** The owner's cookie, for the server helper. */
	headers(): Headers;
	/** Writer: suspend (or reinstate) the owner in `acme`. */
	suspend(active?: boolean): void;
	/** Writer: a new tenure (membership-table) or account incarnation (single) for `user`. */
	retenure(user: string, value: string): void;
	createDocument(id: string): Promise<void>;
	/** Rows in the document's grant, audit and idempotency tables. */
	effects(): number;
}

function makeAuth(db: Database, plugin: unknown, overrides: Record<string, unknown> = {}) {
	return betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: db,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		user: {
			additionalFields: {
				incarnation: { type: "string", required: false, input: false },
				active: { type: "boolean", required: false, input: false },
			},
		},
		plugins: [plugin] as never,
		...overrides,
	});
}

/**
 * One bound world on a fresh WAL file. With `migrate: false` Rolebook's migration, enrollment and
 * arming are skipped: only the application's tables and Better Auth's exist.
 */
async function withWorld(
	mode: WorldMode,
	run: (world: World) => Promise<void>,
	input: {
		readonly migrate?: boolean;
		/** With `migrate`, enroll and arm (default true). */
		readonly enroll?: boolean;
		readonly auth?: Record<string, unknown>;
	} = {},
): Promise<void> {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "rb-2a-sqlite-")));
	const file = join(dir, "main.db");
	const db = new Database(file);
	db.exec(SETTINGS);
	const writer = new Database(file);
	writer.exec(SETTINGS);
	const all = (sql: string, values: readonly unknown[] = []) => {
		const statement = db.prepare(sql);
		try {
			return statement.all(...(values as never[])) as Row[];
		} finally {
			statement.finalize();
		}
	};
	let kit: BoundKit | undefined;
	try {
		db.exec(
			[DDL.user, ...(mode === "membership-table" ? [DDL.membership] : []), DDL.documents].join(";"),
		);
		const reports: unknown[] = [];
		const options = sqliteOptions(db, mode, {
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
		const auth = makeAuth(db, plugin, input.auth);
		const operator = boundOperator(built);
		// Better Auth's own unmodified migrations first: its tables keep their foreign keys to "user".
		await (await getMigrations(auth.options as never)).runMigrations();
		if (input.migrate !== false) {
			await getRolebookMigrations(auth).apply();
			await createMembershipLedgerMigrator({ dialect: "sqlite", ledger: LEDGER }).apply(db);
		}
		if (input.migrate !== false && input.enroll !== false) {
			const enrolled = await operator.enroll();
			if (!enrolled.enrolled) throw new Error(`enrollment refused: ${enrolled.reason}`);
			const captured = captureTenancyOptions(options);
			if (captured.mode === "organization") throw new Error("expected a bound arm");
			const binding = captureBinding(captured.verifier.options, captured.verifier.context);
			const rows = all(
				`SELECT tenant_id, subject_id, membership_incarnation AS tenure, user_incarnation AS account FROM ${LEDGER.bindings}`,
			);
			all("BEGIN IMMEDIATE");
			let seal: Awaited<ReturnType<ReturnType<typeof planReconciliation>["arm"]>>;
			try {
				seal = await planReconciliation(binding, EPOCH, { bareUser: false }).arm(
					async (sql, values) => all(sql, values),
					enrollmentWitness(binding, rows),
				);
				all("COMMIT");
			} catch (error) {
				all("ROLLBACK");
				throw error;
			}
			operator.arm({ ...seal });
		}
		const generations = new Map<string, bigint>();
		const signUp = async (name: string) => {
			const agent = new Agent(auth.handler);
			const signed = await agent.json("/sign-up/email", {
				body: { name, email: `${name}@example.test`, password: PASSWORD },
			});
			if (signed.status !== 200) throw new Error(`sign-up ${signed.status}`);
			const id = signed.body.user.id as string;
			all(`UPDATE "user" SET incarnation = ?, active = 1 WHERE id = ?`, [`inc-${name}`, id]);
			if (mode === "membership-table")
				all(
					"INSERT INTO membership(tenant_id, user_id, tenure, status) VALUES (?, ?, ?, 'active')",
					[TENANT, id, `tenure-${name}`],
				);
			if (input.migrate !== false && input.enroll !== false) {
				const admitted = await operator.admitFirst({ tenantId: TENANT, subjectId: id });
				if (admitted.status !== "admitted") throw new Error(`first admission: ${admitted.status}`);
				generations.set(id, admitted.generation);
			}
			return { agent, id };
		};
		const { agent: owner, id: ownerId } = await signUp("owner");
		const { agent: member, id: memberId } = await signUp("member");
		const write = (sql: string, values: readonly unknown[]) => {
			const statement = writer.prepare(sql);
			try {
				statement.run(...(values as never[]));
			} finally {
				statement.finalize();
			}
		};
		await run({
			mode,
			file,
			db,
			kit: built,
			auth,
			owner,
			ownerId,
			member,
			memberId,
			operator,
			generations,
			reports,
			writer,
			all,
			headers: () => new Headers({ cookie: owner.cookieHeader() }),
			suspend(active = false) {
				if (mode === "single")
					write(`UPDATE "user" SET active = ? WHERE id = ?`, [active ? 1 : 0, ownerId]);
				else
					write("UPDATE membership SET status = ? WHERE user_id = ? AND tenant_id = ?", [
						active ? "active" : "suspended",
						ownerId,
						TENANT,
					]);
			},
			retenure(user, value) {
				if (mode === "single")
					write(`UPDATE "user" SET incarnation = ? WHERE id = ?`, [value, user]);
				else
					write("UPDATE membership SET tenure = ? WHERE user_id = ? AND tenant_id = ?", [
						value,
						user,
						TENANT,
					]);
			},
			effects: () =>
				EFFECT_TABLES.reduce(
					(total, table) =>
						total + Number(all(`SELECT COUNT(*) AS n FROM ${table}`)[0]?.n ?? Number.NaN),
					0,
				),
			async createDocument(id) {
				all("INSERT INTO documents(tenant_id, id, version) VALUES (?, ?, 1)", [TENANT, id]);
				const adapter = built.adapters.document as unknown as {
					initializeResource(input: object): Promise<string>;
				};
				const result = await adapter.initializeResource({
					tenantId: TENANT,
					resourceId: id,
					actor: { type: "user", id: ownerId },
					owner: { type: "user", id: ownerId },
					occurredAt: new Date(),
				});
				if (result !== "applied") throw new Error(`initialize: ${result}`);
			},
		});
	} finally {
		useAdmissionHook(undefined);
		await kit?.close();
		writer.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected a rejection");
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
const authorize = (agent: Agent) =>
	agent.sharing("sharing.authorize", {
		resource: { type: "document", id: "doc-1" },
		action: "read",
	});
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
const idempotencyKeys = (w: World) =>
	w
		.all(`SELECT idempotency_key AS k FROM document_rolebook_idempotency ORDER BY 1`)
		.map((row) => row.k);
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
		oldM: single ? null : "tenure-member",
		oldU: single ? "inc-member" : null,
		permanent: true,
		proof: "event",
		// Replacing the account invalidates its sessions.
		sessionsInvalidated: single,
	};
}
const schema = (w: World) => w.all("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name");

describe("tenancy server on SQLite: runtime", () => {
	test("Q0: a 3.x runtime on a real WAL file", () =>
		withWorld("single", async (w) => {
			const [row] = w.all("SELECT sqlite_version() AS version");
			// Recorded, never pinned to one release.
			expect(String(row?.version)).toMatch(/^3\.\d+\.\d+$/);
			expect(w.all("PRAGMA journal_mode")[0]?.journal_mode).toBe("wal");
			expect(statSync(w.file).isFile()).toBe(true);
			expect(statSync(`${w.file}-wal`).isFile()).toBe(true);
		}));
});

for (const mode of MODES)
	describe(`tenancy server on SQLite: ${mode}`, () => {
		test("Q1: before Rolebook's migration discovery and operations are unavailable, and nothing runs DDL", () =>
			withWorld(
				mode,
				async (w) => {
					const before = schema(w);
					await expectRefusal(await discover(w.owner), "schemaUnavailable");
					await expectRefusal(await authorize(w.owner), "schemaUnavailable");
					expect(
						w.reports.filter((error) => error instanceof Error && error.message === TABLES_MISSING)
							.length,
					).toBeGreaterThanOrEqual(2);
					// The helper propagates the driver's own rejection for the absent ledger, unchanged.
					const error = await rejection(
						getRolebookTenancy(w.auth).forRequest(new Headers({ cookie: w.owner.cookieHeader() })),
					);
					expect(error).toBeInstanceOf(Error);
					expect(String((error as Error).message)).toContain("no such table");
					expect(schema(w)).toEqual(before);
				},
				{ migrate: false },
			));

		test("Q2/Q12: a close while the readiness probe is awaited is unavailable, never a dispatch", () =>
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
				// Discovery for the closed kit.
				await expectRefusal(await discover(w.owner), "schemaUnavailable");
			}));

		test("Q3: a close between admission and the expected-scope check is unavailable", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				useAdmissionHook(async () => {
					useAdmissionHook(undefined);
					await w.kit.close();
				});
				await expectRefusal(await authorize(w.owner), "schemaUnavailable");
			}));

		test("Q5: a rejected probe is unavailable, with the rejection reported", () =>
			withWorld(mode, async (w) => {
				const { useReadyProbeHook } = await import("../src/factory.js");
				const failure = new Error("probe failed");
				useReadyProbeHook(async () => {
					throw failure;
				});
				try {
					await expectRefusal(await authorize(w.owner), "schemaUnavailable");
				} finally {
					useReadyProbeHook(undefined);
				}
				expect(w.reports).toContain(failure);
			}));

		test("Q6: concurrent requests share one in-flight probe; a later request probes again", () =>
			withWorld(mode, async (w) => {
				const { useReadyProbeHook } = await import("../src/factory.js");
				await w.createDocument("doc-1");
				let probes = 0;
				let release!: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				let entered!: () => void;
				const inside = new Promise<void>((resolve) => {
					entered = resolve;
				});
				useReadyProbeHook(async () => {
					probes++;
					entered();
					await gate;
				});
				try {
					const first = authorize(w.owner);
					await inside;
					// The second request's admission completes while the first holds the probe; one
					// macrotask later it has asked for readiness and joined the in-flight probe.
					useAdmissionHook(async () => {
						useAdmissionHook(undefined);
						setImmediate(release);
					});
					const second = authorize(w.owner);
					const results = await Promise.all([first, second]);
					for (const result of results) expect(result.status).toBe(200);
					expect(probes).toBe(1);
					// No answer outlives its probe.
					expect((await authorize(w.owner)).status).toBe(200);
					expect(probes).toBe(2);
				} finally {
					useReadyProbeHook(undefined);
				}
			}));

		test("Q7: a suspension committed by another connection between admission and dispatch never succeeds", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				await w.createDocument("doc-2");
				// Unraced, the same mutation succeeds and leaves its effects.
				expect((await grant(w.owner, w.memberId, "q7-baseline", "doc-2")).body).toEqual({
					ok: true,
					code: "APPLIED",
					sharingRevision: "1",
				});
				const before = w.effects();
				// A read: refused under the stale admission, reported once.
				const suspendAfterAdmission = () =>
					useAdmissionHook(async () => {
						useAdmissionHook(undefined);
						w.suspend();
					});
				suspendAfterAdmission();
				expectRefusal(await authorize(w.owner), "internal");
				expect(w.reports.map(codeOf)).toEqual(["EVIDENCE_MISSING"]);
				w.suspend(true);
				// A mutation: the same typed failure, and nothing written.
				suspendAfterAdmission();
				expectRefusal(await grant(w.owner, w.memberId, "q7-raced"), "internal");
				expect(w.reports.map(codeOf)).toEqual(["EVIDENCE_MISSING", "EVIDENCE_MISSING"]);
				expect(w.effects()).toBe(before);
				expect(idempotencyKeys(w)).toEqual(["q7-baseline"]);
				// The next request no longer has the tenant.
				expect((await discover(w.owner)).body).toEqual({ status: "no_active_organization" });
			}));

		test("Q8: a new tenure with the same IDs committed between admission and dispatch never succeeds", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				expect((await grant(w.owner, w.memberId, "q8-grant")).status).toBe(200);
				const first = (await discover(w.member)).body as ReadyBody;
				const phases: unknown[] = [];
				let reconciled = Number.NaN;
				// The writer gives the member a new tenure (or account incarnation) under the same
				// actor and tenant IDs, and the operator rebinds it at the next generation.
				useAdmissionHook(async () => {
					useAdmissionHook(undefined);
					w.retenure(w.memberId, NEXT[mode]);
					const replace = replaceMandate(w);
					for (const phase of ["start", "step", "finish"] as const)
						phases.push(await w.operator.reconcile(phase, replace));
					reconciled = w.effects();
				});
				expectRefusal(await leave(w.member, "q8-raced"), "internal");
				expect(phases).toEqual([
					{ status: "blocked" },
					{ status: "progress" },
					{ status: "rebound" },
				]);
				expect(w.reports.map(codeOf)).toEqual(["EVIDENCE_MISSING"]);
				// The raced mutation wrote nothing beyond the reconciliation's own cleanup.
				expect(w.effects()).toBe(reconciled);
				// Only the reconciliation's own cleanup key: never the raced mutation's.
				expect(idempotencyKeys(w).filter((key) => !String(key).startsWith("rec_"))).toEqual([
					"q8-grant",
				]);
				// The next discovery: the same actor and tenant under a new policy.
				const next = (await discover(w.member)).body as ReadyBody;
				expect(next.status).toBe("ready");
				expect(next.scope.actor).toBe(first.scope.actor);
				expect(next.scope.tenant).toBe(first.scope.tenant);
				expect(next.scope.policy).not.toBe(first.scope.policy);
			}));

		test("Q10: a ledger table dropped after startup is unavailable, and restoring it recovers without a restart", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				expect((await authorize(w.owner)).status).toBe(200);
				const ddl = w.all(
					"SELECT type, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type = 'table' DESC",
					[LEDGER.bindings],
				);
				const rows = w.all(`SELECT * FROM ${LEDGER.bindings}`);
				expect(rows.length).toBe(2);
				w.all(`DROP TABLE ${LEDGER.bindings}`);
				// Admission throws (the driver's own error), and readiness is false: 503.
				const helper = await rejection(getRolebookTenancy(w.auth).forRequest(w.headers()));
				expect(String((helper as Error).message)).toContain("no such table");
				expect(await w.kit.ready()).toBe(false);
				expectRefusal(await discover(w.owner), "schemaUnavailable");
				expectRefusal(await authorize(w.owner), "schemaUnavailable");
				// Restored exactly: the same DDL and rows.
				for (const { sql } of ddl) w.all(String(sql));
				for (const row of rows) {
					const columns = Object.keys(row);
					w.all(
						`INSERT INTO ${LEDGER.bindings}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
						columns.map((column) => row[column]),
					);
				}
				expect(await w.kit.ready()).toBe(true);
				expect((await discover(w.owner)).body).toMatchObject({ status: "ready" });
				expect((await authorize(w.owner)).body).toEqual({ allowed: true, code: "ALLOWED" });
				expect((await getRolebookTenancy(w.auth).forRequest(w.headers())).tenant).toBe(TENANT);
			}));

		test("Q10: migrated but not enrolled: no scope, never a ready one", () =>
			withWorld(
				mode,
				async (w) => {
					// The tables exist, so the schema is ready; nothing is enrolled, so nobody is admitted.
					expect(await w.kit.ready()).toBe(true);
					expect((await discover(w.owner)).body).toEqual({ status: "no_active_organization" });
					expectRefusal(await authorize(w.owner), "noTenantContext");
					expect(
						await rejection(getRolebookTenancy(w.auth).forRequest(w.headers())),
					).toBeInstanceOf(RolebookUnauthenticatedError);
					expect(w.reports).toEqual([]);
					// The operator cannot admit before arming.
					expect(
						codeOf(
							await rejection(w.operator.admitFirst({ tenantId: TENANT, subjectId: w.ownerId })),
						),
					).toBe("INVALID_OPTIONS");
				},
				{ enroll: false },
			));

		test("Q9: a writer holding the write lock during dispatch is a typed core outcome, not a session refusal", () =>
			withWorld(mode, async (w) => {
				await w.createDocument("doc-1");
				w.writer.exec("BEGIN IMMEDIATE");
				let released = false;
				try {
					useAdmissionHook(async () => {
						useAdmissionHook(undefined);
						w.writer.exec("COMMIT");
						released = true;
					});
					const response = await w.owner.sharing("sharing.execute", {
						command: {
							kind: "grantRole",
							resource: { type: "document", id: "doc-1" },
							subject: { type: "user", id: w.ownerId },
							role: "viewer",
							idempotencyKey: "q9-grant",
						},
					});
					expect(released).toBe(true);
					expect(response.status).not.toBe(401);
					expect(response.body).not.toEqual({ status: "no_active_organization" });
					expect(response.response.headers.get("cache-control")).toBe("no-store");
				} finally {
					if (!released) w.writer.exec("ROLLBACK");
				}
			}));

		test("Q13: a session refresh cookie reaches the client beside the fixed headers", () =>
			withWorld(
				mode,
				async (w) => {
					const response = await w.owner.request("/rolebook/scope");
					expect(response.status).toBe(200);
					expect(response.headers.get("set-cookie")).toContain("better-auth.session_token=");
					expect(response.headers.get("cache-control")).toBe("no-store");
					expect(response.headers.get("x-content-type-options")).toBe("nosniff");
					expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
				},
				{ auth: { session: { updateAge: 0 } } },
			));
	});
