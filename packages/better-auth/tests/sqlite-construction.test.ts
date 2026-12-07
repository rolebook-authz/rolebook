/**
 * The six real-file proof groups of SQLite two-connection construction:
 * Better Auth keeps its raw `bun:sqlite`
 * connection; the kit owns separate Rolebook worker connections to the same canonical file.
 * Every database here is a canonical temporary file; nothing is in memory.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createResponseHeaders } from "@rolebook/server/core";
import { createBunSqliteQueryExecutor } from "@rolebook/sharing-sqlite/bun-query";
import { useReadyProbeHook } from "../src/factory.js";
import { createBetterAuthSharing, getRolebook, RolebookConfigurationError } from "../src/index.js";
import {
	Agent,
	cleanupAll,
	configure,
	createAuth,
	createOrganization,
	fileDatabase,
	inviteAndAccept,
	migrateSqlite,
	onCleanup,
	setActive,
	signUp,
	sqliteKitOptions,
	sqliteSetup,
} from "./harness.js";

afterAll(cleanupAll);

/** Contention outcomes, printed for the review record (`RB17_EVIDENCE=1`). */
function evidence(label: string, value: unknown): void {
	if (process.env.RB17_EVIDENCE) console.log(`EVIDENCE ${label} ${JSON.stringify(value)}`);
}

const PROJECT = { type: "project", id: "p1" } as const;
const TIMEOUT = 60_000;

async function refusal(promise: Promise<unknown>): Promise<RolebookConfigurationError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof RolebookConfigurationError) return error;
		throw error;
	}
	throw new Error("expected a configuration refusal");
}

function schemaOf(database: Database): string {
	return JSON.stringify(database.query("SELECT type, name FROM sqlite_master ORDER BY 1, 2").all());
}

function pragmas(database: Database) {
	const read = (sql: string) =>
		Object.values(database.query(sql).get() as Record<string, unknown>)[0];
	return {
		main: read("SELECT file FROM pragma_database_list WHERE name = 'main'"),
		journal: read("PRAGMA journal_mode"),
		foreignKeys: read("PRAGMA foreign_keys"),
		synchronous: read("PRAGMA synchronous"),
		busy: read("PRAGMA busy_timeout"),
	};
}

/** A world on one file: Alice owns p1 in Acme, Bob is a member. */
async function world(
	auth: Parameters<typeof sqliteSetup>[1] = {},
	kit: Parameters<typeof sqliteSetup>[0] = {},
) {
	const setup = await sqliteSetup(kit, auth);
	await migrateSqlite(setup);
	const alice = new Agent(setup.auth.handler);
	const bob = new Agent(setup.auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const acme = await createOrganization(alice, "Acme", "acme");
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	await setActive(bob, acme.id);
	setup.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
		acme.id,
		PROJECT.id,
	]);
	const owner = { type: "user", id: aliceUser.id };
	expect(
		await setup.kit.adapters.project.initializeResource({
			tenantId: acme.id,
			resourceId: PROJECT.id,
			owner,
			actor: owner,
			occurredAt: new Date(),
		}),
	).toBe("applied");
	return { ...setup, alice, bob, aliceUser, bobUser, acme };
}

describe("1. identity and refusal", () => {
	test("non-file, URI, relative, aliased, noncanonical and main-mismatched databases are refused before any DDL", async () => {
		const memory = configure(new Database(":memory:"));
		expect((await refusal(createBetterAuthSharing(sqliteKitOptions(memory)))).code).toBe(
			"SQLITE_FILE_IDENTITY",
		);
		const temporary = new Database("");
		expect((await refusal(createBetterAuthSharing(sqliteKitOptions(temporary)))).code).toBe(
			"SQLITE_FILE_IDENTITY",
		);
		const { database: real, filename, directory } = fileDatabase();
		const before = schemaOf(real);
		// A URI spelling of the same file.
		const uri = {
			filename: `file:${filename}`,
			query: real.query.bind(real),
			inTransaction: false,
			close() {},
		};
		expect((await refusal(createBetterAuthSharing(sqliteKitOptions(uri as never)))).code).toBe(
			"SQLITE_FILE_IDENTITY",
		);
		// A relative path, opened from the file's directory.
		const cwd = process.cwd();
		process.chdir(directory);
		let relative: Database;
		try {
			relative = configure(new Database("app.db"));
		} finally {
			process.chdir(cwd);
		}
		expect(relative.filename).toBe("app.db");
		expect((await refusal(createBetterAuthSharing(sqliteKitOptions(relative)))).code).toBe(
			"SQLITE_FILE_IDENTITY",
		);
		relative.close();
		// A symlink alias of the same file.
		const linkDirectory = join(directory, "links");
		mkdirSync(linkDirectory);
		const link = join(linkDirectory, "alias.db");
		symlinkSync(filename, link);
		const aliased = configure(new Database(link));
		expect((await refusal(createBetterAuthSharing(sqliteKitOptions(aliased)))).code).toBe(
			"SQLITE_FILE_IDENTITY",
		);
		aliased.close();
		// Non-canonical spellings: a `.` segment and a repeated separator.
		for (const spelling of [
			join(directory, ".", "app.db").replace("/app.db", "/./app.db"),
			filename.replace("/app.db", "//app.db"),
		]) {
			const odd = configure(new Database(spelling));
			expect(odd.filename).toBe(spelling);
			expect((await refusal(createBetterAuthSharing(sqliteKitOptions(odd)))).code).toBe(
				"SQLITE_FILE_IDENTITY",
			);
			odd.close();
		}
		// A connection whose `main` is not the named file.
		const other = fileDatabase();
		const mismatched = {
			filename,
			query: other.database.query.bind(other.database),
			inTransaction: false,
			close() {},
		};
		expect(
			(await refusal(createBetterAuthSharing(sqliteKitOptions(mismatched as never)))).code,
		).toBe("SQLITE_FILE_IDENTITY");
		// A missing file.
		const missing = { ...mismatched, filename: join(directory, "missing.db") };
		expect((await refusal(createBetterAuthSharing(sqliteKitOptions(missing as never)))).code).toBe(
			"SQLITE_FILE_IDENTITY",
		);
		// Nothing was created in the file by any refusal.
		expect(schemaOf(real)).toBe(before);
		// Exactly one canonical file is accepted.
		const kit = await createBetterAuthSharing(sqliteKitOptions(real));
		onCleanup(() => kit.close());
		expect(schemaOf(real)).toBe(before);
	});

	test("Better Auth over a different raw database object (another file) is refused at init", async () => {
		const { database } = fileDatabase();
		const kit = await createBetterAuthSharing(sqliteKitOptions(database));
		onCleanup(() => kit.close());
		const auth = createAuth(kit, fileDatabase().database);
		expect((await refusal(auth.$context)).code).toBe("DATABASE_MISMATCH");
	});
});

describe("2. connection policy and provenance", () => {
	test("raw and worker connections open the same main file with WAL, foreign keys, FULL sync and busy 0", async () => {
		const setup = await sqliteSetup();
		await migrateSqlite(setup);
		expect(pragmas(setup.database)).toEqual({
			main: setup.filename,
			journal: "wal",
			foreignKeys: 1,
			synchronous: 2,
			busy: 0,
		});
		// A worker connection of the same public executor the kit owns.
		const worker = createBunSqliteQueryExecutor({ filename: setup.filename, maxConnections: 1 });
		try {
			const { rows } = await worker.query(
				"SELECT (SELECT file FROM pragma_database_list WHERE name = 'main') AS main, (SELECT journal_mode FROM pragma_journal_mode) AS journal, (SELECT foreign_keys FROM pragma_foreign_keys) AS foreign_keys, (SELECT synchronous FROM pragma_synchronous) AS synchronous, (SELECT timeout FROM pragma_busy_timeout) AS busy",
			);
			expect(rows[0]).toEqual({
				main: setup.filename,
				journal: "wal",
				foreign_keys: 1,
				synchronous: 2,
				busy: 0,
			});
		} finally {
			await worker.close();
		}
		// The kit's own worker connections open the verified file (readiness checks it).
		expect(await setup.kit.ready()).toBe(true);
	});

	test("a wrong Better Auth connection setting fails closed at construction and at apply", async () => {
		for (const [setting, sql] of [
			["journal_mode", "PRAGMA journal_mode = DELETE"],
			["foreign_keys", "PRAGMA foreign_keys = OFF"],
			["synchronous", "PRAGMA synchronous = NORMAL"],
			["busy_timeout", "PRAGMA busy_timeout = 5000"],
		] as const) {
			const { database } = fileDatabase();
			database.exec(sql);
			const error = await refusal(createBetterAuthSharing(sqliteKitOptions(database)));
			expect({ setting, code: error.code }).toEqual({ setting, code: "SQLITE_CONNECTION_POLICY" });
			expect(error.message).toContain(setting);
		}
		// Changed after construction: the explicit migration refuses before any DDL.
		const setup = await sqliteSetup();
		await (await setup.auth.$context).runMigrations();
		setup.database.exec(
			"CREATE TABLE project (workspace_id TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (workspace_id, id))",
		);
		const before = schemaOf(setup.database);
		setup.database.exec("PRAGMA busy_timeout = 5000");
		expect((await refusal(setup.kit.migrations.apply())).code).toBe("SQLITE_CONNECTION_POLICY");
		expect(schemaOf(setup.database)).toBe(before);
		setup.database.exec("PRAGMA busy_timeout = 0");
		await setup.kit.migrations.apply();
		expect(await setup.kit.ready()).toBe(true);
	});
});

describe("3–5. contention between the two connections, then the journey on the same file", () => {
	test(
		"a held Rolebook writer and a held Better Auth writer never share a transaction or leave partial state",
		async () => {
			const barrier: { hold?: { held: () => void; released: Promise<void> } | undefined } = {};
			const w = await world({
				databaseHooks: {
					account: {
						create: {
							before: async () => {
								const hold = barrier.hold;
								if (hold === undefined) return;
								barrier.hold = undefined;
								hold.held();
								await hold.released;
							},
						},
					},
				},
			});
			const raw = w.database;
			const count = (sql: string, ...values: string[]) =>
				Number((raw.query(sql).get(...(values as never[])) as { n: number }).n);

			// 3. Rolebook-held writer: a worker BEGIN IMMEDIATE with an uncommitted write.
			const worker = createBunSqliteQueryExecutor({ filename: w.filename, maxConnections: 1 });
			let markHeld!: () => void;
			const held = new Promise<void>((resolve) => {
				markHeld = resolve;
			});
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			const rolledBack = worker
				.transaction({ behavior: "immediate" }, async (transaction) => {
					await transaction.query(
						"INSERT INTO project (workspace_id, id, version) VALUES (?, 'held', '1')",
						[w.acme.id],
					);
					markHeld();
					await released;
					throw new Error("roll back the held Rolebook transaction");
				})
				.then(
					() => "committed",
					(error: Error) => error.message,
				);
			await held;
			// The uncommitted row is invisible to Better Auth's connection.
			expect(count("SELECT count(*) AS n FROM project WHERE id = 'held'")).toBe(0);
			// A Better Auth read route works; a Better Auth write route meets the held write lock.
			const carol = new Agent(w.auth.handler);
			expect((await w.alice.json("/get-session")).status).toBe(200);
			const blocked = await carol.json("/sign-up/email", {
				body: {
					name: "Carol",
					email: "carol@example.test",
					password: "correct-horse-battery-staple",
				},
			});
			const carolRows = () => ({
				users: count('SELECT count(*) AS n FROM "user" WHERE email = ?', "carol@example.test"),
				accounts: count(
					'SELECT count(*) AS n FROM account WHERE "userId" IN (SELECT id FROM "user" WHERE email = ?)',
					"carol@example.test",
				),
			});
			if (blocked.status === 200) {
				// Allowed only as a complete success: every row of the sign-up exists.
				expect(carolRows()).toEqual({ users: 1, accounts: 1 });
			} else {
				// A clean failure: no partial Better Auth state.
				expect(carolRows()).toEqual({ users: 0, accounts: 0 });
			}
			expect(raw.inTransaction).toBe(false);
			evidence("rolebook-held-writer", {
				betterAuthSignUpStatus: blocked.status,
				body: blocked.body,
				rows: carolRows(),
			});
			release();
			expect(await rolledBack).toBe("roll back the held Rolebook transaction");
			expect(count("SELECT count(*) AS n FROM project WHERE id = 'held'")).toBe(0);
			await worker.close();
			if (blocked.status !== 200) {
				const retried = await carol.json("/sign-up/email", {
					body: {
						name: "Carol",
						email: "carol@example.test",
						password: "correct-horse-battery-staple",
					},
				});
				expect(retried.status).toBe(200);
			}
			expect(carolRows()).toEqual({ users: 1, accounts: 1 });

			// 4. Better-Auth-held writer: a real Better Auth/Kysely route transaction. Sign-up runs in
			// Better Auth's runWithTransaction; its own databaseHooks.account.create.before is awaited
			// after the user row is written and before the transaction commits. The test barrier holds
			// it there.
			const sharingCounts = () => ({
				members: count("SELECT count(*) AS n FROM project_rolebook_member"),
				audit: count("SELECT count(*) AS n FROM project_rolebook_audit"),
				keys: count("SELECT count(*) AS n FROM project_rolebook_idempotency"),
			});
			const reader = createBunSqliteQueryExecutor({ filename: w.filename, maxConnections: 1 });
			const committed = async (sql: string, values: string[] = []) =>
				Number(((await reader.query<{ n: number }>(sql, values)).rows[0] as { n: number }).n);
			const committedSharing = async () => ({
				members: await committed("SELECT count(*) AS n FROM project_rolebook_member"),
				audit: await committed("SELECT count(*) AS n FROM project_rolebook_audit"),
				keys: await committed("SELECT count(*) AS n FROM project_rolebook_idempotency"),
			});
			const sharingBeforeRoute = await committedSharing();
			let markRouteHeld!: () => void;
			const routeHeld = new Promise<void>((resolve) => {
				markRouteHeld = resolve;
			});
			let releaseRoute!: () => void;
			barrier.hold = {
				held: markRouteHeld,
				released: new Promise<void>((resolve) => {
					releaseRoute = resolve;
				}),
			};
			const frank = new Agent(w.auth.handler);
			const frankSignUp = frank.json("/sign-up/email", {
				body: {
					name: "Frank",
					email: "frank@example.test",
					password: "correct-horse-battery-staple",
				},
			});
			await routeHeld;
			// Better Auth's own transaction is open on its connection with its user row written.
			expect(raw.inTransaction).toBe(true);
			expect(count('SELECT count(*) AS n FROM "user" WHERE email = ?', "frank@example.test")).toBe(
				1,
			);
			expect(
				await committed('SELECT count(*) AS n FROM "user" WHERE email = ?', ["frank@example.test"]),
			).toBe(0);
			// The real Rolebook grant through the plugin's core with Alice's authenticated context. (The
			// plugin's admission would first read the session on Better Auth's connection, which Better
			// Auth's own mutex holds for this transaction; the operation itself runs on Rolebook's.)
			const routeContended = await w.kit.core.run({
				operation: "sharing.execute",
				request: new Request("http://app.test/api/auth/rolebook/v1/sharing.execute", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						command: {
							kind: "grantRole",
							resource: PROJECT,
							subject: { type: "user", id: w.bobUser.id },
							role: "editor",
							idempotencyKey: "better-auth-route-held-grant",
						},
					}),
				}),
				context: { tenantId: w.acme.id, actor: { type: "user", id: w.aliceUser.id } },
				headers: createResponseHeaders(),
			});
			const routeContendedBody = (await routeContended.json()) as { ok?: unknown };
			evidence("better-auth-route-transaction-held", {
				status: routeContended.status,
				body: routeContendedBody,
			});
			expect(routeContended.status === 200 ? routeContendedBody.ok : false).toBe(false);
			// No bleed either way: Better Auth's transaction is still open and its own, and nothing of
			// Rolebook's was written, committed or not.
			expect(raw.inTransaction).toBe(true);
			expect(await committedSharing()).toEqual(sharingBeforeRoute);
			expect(sharingCounts()).toEqual(sharingBeforeRoute);
			releaseRoute();
			const frankDone = await frankSignUp;
			expect(frankDone.status).toBe(200);
			expect(raw.inTransaction).toBe(false);
			expect(
				await committed('SELECT count(*) AS n FROM "user" WHERE email = ?', ["frank@example.test"]),
			).toBe(1);
			expect(
				await committed(
					'SELECT count(*) AS n FROM account WHERE "userId" IN (SELECT id FROM "user" WHERE email = ?)',
					["frank@example.test"],
				),
			).toBe(1);
			expect(await committedSharing()).toEqual(sharingBeforeRoute);
			await reader.close();

			// 4b. Low-level lock check (not amendment group 4): a raw BEGIN IMMEDIATE and write on the
			// Better Auth connection also keeps Rolebook out.
			const beforeSharing = sharingCounts();
			raw.exec("BEGIN IMMEDIATE");
			raw.run('UPDATE "user" SET name = ? WHERE id = ?', ["Alice (held)", w.aliceUser.id]);
			const contended = await w.alice.sharing("sharing.execute", {
				command: {
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: w.bobUser.id },
					role: "editor",
					idempotencyKey: "contended-grant",
				},
			});
			// Rolebook could not take the write lock: a refusal or a reported error, never a success.
			expect(contended.status === 200 ? contended.body.ok : false).toBe(false);
			evidence("better-auth-held-writer", { status: contended.status, body: contended.body });
			// No nested BEGIN, no bleed: the Better Auth transaction is still open and its own.
			expect(raw.inTransaction).toBe(true);
			expect(sharingCounts()).toEqual(beforeSharing);
			raw.exec("ROLLBACK");
			expect(raw.inTransaction).toBe(false);
			expect(
				(raw.query('SELECT name FROM "user" WHERE id = ?').get(w.aliceUser.id) as { name: string })
					.name,
			).toBe("Alice");
			expect(sharingCounts()).toEqual(beforeSharing);
			// After release a new mutation commits.
			const granted = await w.alice.sharing("sharing.execute", {
				command: {
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: w.bobUser.id },
					role: "editor",
					idempotencyKey: "after-release-grant",
				},
			});
			expect(granted.body).toMatchObject({ ok: true, code: "APPLIED" });
			expect(
				(await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "update" })).body,
			).toMatchObject({ allowed: true });

			// 5. The journey on the same file after contention.
			const dave = new Agent(w.auth.handler);
			const erin = new Agent(w.auth.handler);
			const daveUser = await signUp(dave, "Dave", "dave@example.test");
			const erinUser = await signUp(erin, "Erin", "erin@example.test");
			const studio = await createOrganization(dave, "Studio", "studio");
			await inviteAndAccept(dave, erin, studio.id, "erin@example.test");
			await setActive(erin, studio.id);
			raw.run("INSERT INTO project (workspace_id, id, version) VALUES (?, 'journey', '1')", [
				studio.id,
			]);
			const owner = { type: "user", id: daveUser.id };
			expect(
				await w.kit.adapters.project.initializeResource({
					tenantId: studio.id,
					resourceId: "journey",
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			).toBe("applied");
			const journey = { type: "project", id: "journey" };
			const grant = {
				command: {
					kind: "grantRole",
					resource: journey,
					subject: { type: "user", id: erinUser.id },
					role: "editor",
					idempotencyKey: "journey-grant",
				},
			};
			expect((await dave.sharing("sharing.execute", grant)).body).toMatchObject({
				ok: true,
				code: "APPLIED",
			});
			expect((await dave.sharing("sharing.execute", grant)).body).toMatchObject({
				ok: true,
				code: "ALREADY_APPLIED",
			});
			expect(
				(await erin.sharing("sharing.authorize", { resource: journey, action: "update" })).body,
			).toMatchObject({ allowed: true });
			expect(
				(
					await dave.sharing("sharing.execute", {
						command: {
							kind: "revokeMember",
							resource: journey,
							subject: { type: "user", id: erinUser.id },
							idempotencyKey: "journey-revoke",
						},
					})
				).body,
			).toMatchObject({ ok: true });
			expect(
				(await erin.sharing("sharing.authorize", { resource: journey, action: "update" })).body,
			).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		},
		TIMEOUT,
	);
});

describe("6. lifetime", () => {
	test("kit.close() is idempotent, stops Rolebook work, and never closes the Better Auth database", async () => {
		const w = await world();
		const headers = new Headers({ cookie: w.bob.cookieHeader() });
		expect(
			await getRolebook(w.auth)
				.forRequest(headers)
				.then((scope) => scope.can(PROJECT, "read")),
		).toBe(false);
		await Promise.all([w.kit.close(), w.kit.close()]);
		await w.kit.close();
		// Rolebook work fails closed.
		expect(await w.kit.ready()).toBe(false);
		const refused = await w.alice.sharing("sharing.authorize", {
			resource: PROJECT,
			action: "read",
		});
		expect(refused.status).toBe(503);
		let failed = false;
		try {
			await (await getRolebook(w.auth).forRequest(headers)).can(PROJECT, "read");
		} catch {
			failed = true;
		}
		expect(failed).toBe(true);
		// The Better Auth connection is untouched and still serves Better Auth.
		expect(w.database.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
		expect((await w.alice.json("/get-session")).status).toBe(200);
		expect((await w.alice.json("/rolebook/scope")).status).toBe(200);
		// Documented order: close the kit first, then dispose of the raw database.
		w.database.close();
		await w.kit.close();
	});

	test("a warm plugin refuses with 503 before the core after kit.close()", async () => {
		const reports: unknown[] = [];
		const w = await world({}, { onInternalError: (error) => reports.push(error) });
		const count = (table: string) =>
			(w.database.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
		const durable = () => ({
			members: count("project_rolebook_member"),
			audit: count("project_rolebook_audit"),
			keys: count("project_rolebook_idempotency"),
		});
		// Warm the plugin: a successful read and a successful mutation through the HTTP endpoints.
		expect(
			(await w.alice.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		expect(
			(
				await w.alice.sharing("sharing.execute", {
					command: {
						kind: "grantRole",
						resource: PROJECT,
						subject: { type: "user", id: w.bobUser.id },
						role: "viewer",
						idempotencyKey: "warm-grant",
					},
				})
			).body,
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(reports).toEqual([]);
		const before = durable();
		await w.kit.close();
		// The same still-valid Better Auth sessions, after close: refused at admission.
		const read = await w.bob.sharing("sharing.authorize", { resource: PROJECT, action: "read" });
		const execute = await w.alice.sharing("sharing.execute", {
			command: {
				kind: "grantRole",
				resource: PROJECT,
				subject: { type: "user", id: w.bobUser.id },
				role: "editor",
				idempotencyKey: "after-close",
			},
		});
		for (const response of [read, execute]) {
			expect(response.status).toBe(503);
			expect(response.body.error.code).toBe("SHARING_SCHEMA_UNAVAILABLE");
		}
		// Only the admission refusal was reported: the core (which would report the closed worker
		// pool's QUERY_UNAVAILABLE and answer 500) was never entered.
		expect(reports.map((error) => (error as Error).message)).toEqual([
			"Rolebook kit is closed; Sharing operations are refused",
			"Rolebook kit is closed; Sharing operations are refused",
		]);
		// No sharing, audit or idempotency effect; Better Auth still serves its own routes.
		expect(durable()).toEqual(before);
		expect((await w.alice.json("/get-session")).status).toBe(200);
		evidence("warm-close", {
			read: read.status,
			execute: execute.status,
			before,
			after: durable(),
		});
	});
});

describe("6c. close while a request awaits readiness", () => {
	test("an operation whose readiness probe is in flight when the kit closes answers the exact 503", async () => {
		const reports: unknown[] = [];
		const w = await world({}, { onInternalError: (error) => reports.push(error) });
		const count = (table: string) =>
			(w.database.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
		const durable = () => ({
			members: count("project_rolebook_member"),
			audit: count("project_rolebook_audit"),
			keys: count("project_rolebook_idempotency"),
		});
		// Warm: the kit is ready and has served a request.
		expect(
			(await w.alice.sharing("sharing.authorize", { resource: PROJECT, action: "read" })).body,
		).toMatchObject({ allowed: true });
		const before = durable();
		let entered!: () => void;
		const inProbe = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The real probe completes (true); its answer is held until the kit has closed.
		useReadyProbeHook(async () => {
			entered();
			await gate;
		});
		try {
			const pending = w.alice.request("/rolebook/v1/sharing.execute", {
				method: "POST",
				rawBody: JSON.stringify({
					command: {
						kind: "grantRole",
						resource: PROJECT,
						subject: { type: "user", id: w.bobUser.id },
						role: "viewer",
						idempotencyKey: "close-race",
					},
				}),
				headers: { "content-type": "application/json" },
			});
			await inProbe;
			await w.kit.close();
			release();
			const response = await pending;
			expect(response.status).toBe(503);
			expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(await response.json()).toEqual({
				error: { code: "SHARING_SCHEMA_UNAVAILABLE", message: "Sharing schema unavailable" },
			});
		} finally {
			useReadyProbeHook(undefined);
		}
		// Only the admission refusal was reported (no core error), and nothing was written.
		expect(reports.map((error) => (error as Error).message)).toEqual([
			"Rolebook kit is closed; Sharing operations are refused",
		]);
		expect(durable()).toEqual(before);
		expect((await w.alice.json("/get-session")).status).toBe(200);
	});
});
