/**
 * `@rolebook/better-auth/core` against real Better Auth over each database adapter the binding is
 * documented for: the built-in Kysely database (the reference cell), `drizzleAdapter` over
 * `drizzle-orm/bun-sqlite` and `drizzle-orm/libsql`, and, with `ROLEBOOK_POSTGRES_TEST_URL`, `drizzleAdapter` over
 * node-postgres and `prismaAdapter` over `@prisma/adapter-pg`. Every cell runs the same world and
 * the same assertions; the binding itself only calls `auth.api.getSession` and
 * `auth.api.getActiveMember`, so any difference here is a difference in Better Auth's adapter.
 *
 * `test:drizzle1` runs the Drizzle cells again on drizzle-orm 1.0.
 *
 * Tables are created by Better Auth's own migration through its built-in Kysely database, then the
 * application's ORM reads and writes them; `drizzle-kit` and `prisma migrate` are not exercised.
 * Every cell runs with Better Auth's cookie cache on, so a stale cookie is a real stale read that
 * the binding has to refuse. On PostgreSQL each cell owns one fresh schema, dropped at teardown.
 * The Prisma client is generated per test process (`prismaClient()` in tests/prisma.ts) by the
 * Prisma cell's setup, so it only runs when that cell does.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import {
	type AuthorizationDecision,
	createAuthorizer,
	definePolicy,
	trustedResource,
} from "@rolebook/core";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { organization } from "better-auth/plugins";
import { drizzle as drizzleSqlite } from "drizzle-orm/bun-sqlite";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import { BetterAuthCoreConfigurationError, createBetterAuthCoreBinding } from "../src/core.js";
import {
	Agent,
	BASE,
	createOrganization,
	inviteAndAccept,
	ORIGIN,
	SECRET,
	setActive,
	signUp,
} from "./harness.js";
import { querySchema } from "./orm/drizzle-release.js";
import { pgSchema, sqliteSchema } from "./orm/drizzle-schema.js";
import { POSTGRES_URL } from "./pg.js";
import { prismaClient, releasePrismaClient } from "./prisma.js";

// The generated Prisma client's directory is removed when this file's tests are done.
afterAll(releasePrismaClient);

const policy = definePolicy({
	version: "core-adapters",
	resources: {
		workspace: { actions: ["read", "manage"] },
		document: { parent: "workspace", actions: ["read", "update", "delete"] },
	},
	roles: {
		workspace_admin: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:*" },
				{ effect: "allow", permission: "document:*" },
				{
					effect: "deny",
					permission: "document:delete",
					where: { fact: "resource.locked", operator: "equals", value: true },
				},
			],
		},
		workspace_member: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:read" },
				{ effect: "allow", permission: "document:read" },
				{
					effect: "allow",
					permission: "document:update",
					where: { fact: "resource.authorId", operator: "equals", value: { fact: "subject.id" } },
				},
			],
		},
	},
});

type Role = "workspace_admin" | "workspace_member";

const roleMap = {
	owner: "workspace_admin",
	admin: "workspace_admin",
	member: "workspace_member",
} as const;

function authOver(database: unknown) {
	return betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database: database as never,
		emailAndPassword: { enabled: true, requireEmailVerification: false },
		// The cache is on so the binding's bypass is exercised: a stale cookie really is stale here.
		session: { cookieCache: { enabled: true, maxAge: 300 } },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		telemetry: { enabled: false },
		plugins: [organization()],
	});
}

type Auth = ReturnType<typeof authOver>;

/** Better Auth's own schema, created through its built-in Kysely database on the raw connection. */
async function migrate(connection: Database | pg.Pool): Promise<void> {
	await (await authOver(connection).$context).runMigrations();
}

interface Cell {
	/** Better Auth over the adapter under test. */
	readonly auth: Auth;
	/** Rename a Better Auth table away, so every read of it fails with a database error. */
	breakTable(table: BrokenTable): Promise<void>;
	/** Undo `breakTable`. */
	restoreTable(table: BrokenTable): Promise<void>;
	teardown(): Promise<void>;
}

type BrokenTable = "member" | "session";

function sqliteTables(database: Database): Pick<Cell, "breakTable" | "restoreTable"> {
	return {
		breakTable: async (table) => {
			database.exec(`ALTER TABLE "${table}" RENAME TO "${table}_gone"`);
		},
		restoreTable: async (table) => {
			database.exec(`ALTER TABLE "${table}_gone" RENAME TO "${table}"`);
		},
	};
}

async function kyselySqlite(): Promise<Cell> {
	const database = new Database(":memory:");
	await migrate(database);
	return {
		auth: authOver(database),
		...sqliteTables(database),
		teardown: async () => database.close(),
	};
}

async function drizzleBunSqlite(): Promise<Cell> {
	const database = new Database(":memory:");
	await migrate(database);
	const db = drizzleSqlite({ client: database, ...querySchema(sqliteSchema) });
	return {
		auth: authOver(drizzleAdapter(db, { provider: "sqlite", schema: sqliteSchema })),
		...sqliteTables(database),
		teardown: async () => database.close(),
	};
}

/** libSQL opens the database file itself; Better Auth's migration runs over `bun:sqlite` on it. */
async function drizzleLibsqlFile(): Promise<Cell> {
	const directory = mkdtempSync(join(tmpdir(), "rolebook-core-libsql-"));
	const file = join(directory, "auth.db");
	const database = new Database(file);
	await migrate(database);
	const client = createClient({ url: `file:${file}` });
	const db = drizzleLibsql({ client, ...querySchema(sqliteSchema) });
	return {
		auth: authOver(drizzleAdapter(db, { provider: "sqlite", schema: sqliteSchema })),
		...sqliteTables(database),
		teardown: async () => {
			client.close();
			database.close();
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

/**
 * One fresh schema `rbca_<random>` and a pool whose `search_path` is that schema. A `options`
 * parameter in the test URL would take precedence over the pool's own, so it is removed, and the
 * effective schema is asserted before anything is created.
 */
async function postgresSchema() {
	if (POSTGRES_URL === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	const schema = `rbca_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const url = new URL(POSTGRES_URL);
	url.searchParams.delete("options");
	const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
	const pool = new pg.Pool({
		connectionString: url.toString(),
		max: 8,
		options: `-c search_path=${schema}`,
	});
	let created = false;
	async function drop(): Promise<void> {
		try {
			await pool.end();
		} finally {
			try {
				if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
			} finally {
				await admin.end();
			}
		}
	}
	try {
		await admin.query(`CREATE SCHEMA "${schema}"`);
		created = true;
		const effective = await pool.query<{ schema: string | null }>(
			"SELECT current_schema() AS schema",
		);
		if (effective.rows[0]?.schema !== schema)
			throw new Error(
				`the test pool resolves schema ${effective.rows[0]?.schema}, not ${schema}; refusing to migrate`,
			);
		await migrate(pool);
	} catch (error) {
		await drop().catch(() => undefined);
		throw error;
	}
	const tables: Pick<Cell, "breakTable" | "restoreTable"> = {
		breakTable: async (table) => {
			await admin.query(`ALTER TABLE "${schema}"."${table}" RENAME TO "${table}_gone"`);
		},
		restoreTable: async (table) => {
			await admin.query(`ALTER TABLE "${schema}"."${table}_gone" RENAME TO "${table}"`);
		},
	};
	return { schema, pool, tables, drop };
}

async function drizzleNodePostgres(): Promise<Cell> {
	const postgres = await postgresSchema();
	try {
		const db = drizzlePg({ client: postgres.pool, ...querySchema(pgSchema) });
		return {
			auth: authOver(drizzleAdapter(db, { provider: "pg", schema: pgSchema })),
			...postgres.tables,
			teardown: postgres.drop,
		};
	} catch (error) {
		await postgres.drop().catch(() => undefined);
		throw error;
	}
}

interface GeneratedPrismaClient {
	$disconnect(): Promise<void>;
}

async function prismaPostgres(): Promise<Cell> {
	// The generated client is not committed: this process generates its own from
	// tests/orm/prisma/schema.prisma.
	const PrismaClient = (await prismaClient()) as unknown as new (options: {
		adapter: unknown;
	}) => GeneratedPrismaClient;
	const { PrismaPg } = await import("@prisma/adapter-pg");
	const postgres = await postgresSchema();
	try {
		const prisma = new PrismaClient({
			adapter: new PrismaPg(postgres.pool, { schema: postgres.schema }),
		});
		return {
			auth: authOver(prismaAdapter(prisma, { provider: "postgresql" })),
			...postgres.tables,
			async teardown() {
				try {
					await prisma.$disconnect();
				} finally {
					await postgres.drop();
				}
			},
		};
	} catch (error) {
		await postgres.drop().catch(() => undefined);
		throw error;
	}
}

interface Document {
	readonly authorId: string;
	readonly locked: boolean;
}

/**
 * The application: one binding and one authorizer per process. A document route first requires
 * `workspace:read` on the requested organization, so another tenant's store is never read and a
 * foreign id answers the same 404 whether or not it exists there. It then loads the document by
 * organization and id from its own store (here a map) and decides with `check()`; `explain()` is
 * computed alongside so every answer can be compared with its explanation.
 */
function application(
	auth: Auth,
	documents: ReadonlyMap<string, ReadonlyMap<string, Document>>,
	unknownRole: "ignore" | "reject" = "ignore",
) {
	const getBinding = createBetterAuthCoreBinding<Role>({ auth, roleMap, unknownRole });
	const authorizer = createAuthorizer(policy);
	/** The organization of every document-store read, in order. */
	const reads: string[] = [];
	async function handle(
		cookie: string | undefined,
		permission: string,
		organizationId: string,
		documentId?: string,
	): Promise<{
		readonly status: number;
		readonly decision?: AuthorizationDecision;
	}> {
		const headers = new Headers(cookie === undefined ? {} : { cookie });
		let input: Awaited<ReturnType<typeof getBinding>>;
		try {
			input = await getBinding(headers);
		} catch {
			return { status: 500 };
		}
		if (input === undefined) return { status: 401 };
		const bound = authorizer.bind(input);
		const workspace = trustedResource({ type: "workspace", id: organizationId }, [], {});
		let resource: ReturnType<typeof trustedResource>;
		if (documentId === undefined) {
			resource = workspace;
		} else {
			if (!bound.check({ permission: "workspace:read", resource: workspace }).allowed)
				return { status: 404 };
			reads.push(`${organizationId}/${documentId}`);
			const document = documents.get(organizationId)?.get(documentId);
			if (document === undefined) return { status: 404 };
			resource = trustedResource(
				{ type: "document", id: documentId },
				[{ type: "workspace", id: organizationId }],
				{ authorId: document.authorId, locked: document.locked },
			);
		}
		const request = { permission: permission as never, resource };
		const decision = bound.check(request);
		const explanation = bound.explain(request);
		expect(explanation.allowed).toBe(decision.allowed);
		expect(explanation.code).toBe(decision.code);
		expect(explanation.matched).toEqual(decision.matched);
		return { status: decision.allowed ? 200 : 403, decision };
	}
	return { getBinding, handle, reads };
}

const cells: readonly {
	readonly name: string;
	/** Better Auth's `adapter.id` for the cell, so a misconfigured cell cannot test another adapter. */
	readonly adapterId: string;
	readonly postgres: boolean;
	readonly create: () => Promise<Cell>;
}[] = [
	{
		name: "built-in Kysely database on bun:sqlite (reference)",
		adapterId: "kysely",
		postgres: false,
		create: kyselySqlite,
	},
	{
		name: "drizzleAdapter on drizzle-orm/bun-sqlite",
		adapterId: "drizzle",
		postgres: false,
		create: drizzleBunSqlite,
	},
	{
		name: "drizzleAdapter on drizzle-orm/libsql",
		adapterId: "drizzle",
		postgres: false,
		create: drizzleLibsqlFile,
	},
	{
		name: "drizzleAdapter on drizzle-orm/node-postgres",
		adapterId: "drizzle",
		postgres: true,
		create: drizzleNodePostgres,
	},
	{
		name: "prismaAdapter on @prisma/adapter-pg",
		adapterId: "prisma",
		postgres: true,
		create: prismaPostgres,
	},
];

for (const { name, adapterId, postgres, create } of cells) {
	describe.skipIf(postgres && POSTGRES_URL === undefined)(`Core binding: ${name}`, () => {
		let cell: Cell;
		let auth: Auth;
		const agents = {} as Record<"alice" | "bob" | "carol" | "dave", Agent>;
		const users = {} as Record<"alice" | "bob" | "carol" | "dave", { readonly id: string }>;
		let acme: string;
		let globex: string;
		const documents = new Map<string, Map<string, Document>>();
		let app: ReturnType<typeof application>;
		const cookie = (who: keyof typeof agents) => agents[who].cookieHeader();

		beforeAll(async () => {
			cell = await create();
			auth = cell.auth;
			for (const who of ["alice", "bob", "carol", "dave"] as const) {
				agents[who] = new Agent(auth.handler);
				users[who] = await signUp(agents[who], who, `${who}@example.test`);
			}
			// Alice owns both organizations. Bob is an admin of Acme and a member of Globex.
			acme = (await createOrganization(agents.alice, "Acme", "acme")).id;
			globex = (await createOrganization(agents.alice, "Globex", "globex")).id;
			await inviteAndAccept(agents.alice, agents.bob, acme, "bob@example.test", "admin");
			await inviteAndAccept(agents.alice, agents.bob, globex, "bob@example.test", "member");
			await inviteAndAccept(agents.alice, agents.carol, acme, "carol@example.test", "member");
			await inviteAndAccept(agents.alice, agents.dave, acme, "dave@example.test", "member");
			documents.set(
				acme,
				new Map([
					["plan", { authorId: users.alice.id, locked: true }],
					["notes", { authorId: users.bob.id, locked: false }],
				]),
			);
			documents.set(
				globex,
				new Map([
					["roadmap", { authorId: users.alice.id, locked: false }],
					["draft", { authorId: users.bob.id, locked: false }],
				]),
			);
			app = application(auth, documents);
		}, 60_000);

		afterAll(async () => {
			await cell?.teardown();
		});

		test("Better Auth runs on the adapter under test", async () => {
			expect((await auth.$context).adapter.id).toBe(adapterId);
		});

		test("no session, or no active organization, binds nothing: 401", async () => {
			expect((await app.handle(undefined, "workspace:read", acme)).status).toBe(401);
			await setActive(agents.bob, null);
			expect(await app.getBinding(new Headers({ cookie: cookie("bob") }))).toBeUndefined();
			expect((await app.handle(cookie("bob"), "workspace:read", acme)).status).toBe(401);
		});

		test("role-based allow and deny, with explain() agreeing with check()", async () => {
			// Alice owns Globex. Refresh her cookie first: with the cache on, the default member read
			// follows the cookie, and a cookie older than her stored active organization binds nothing.
			await setActive(agents.alice, globex);
			const owner = await app.handle(cookie("alice"), "workspace:manage", globex);
			expect(owner.status).toBe(200);
			expect(owner.decision?.matched).toMatchObject({ effect: "allow", role: "workspace_admin" });
			await setActive(agents.carol, acme);
			const member = await app.handle(cookie("carol"), "workspace:manage", acme);
			expect(member.status).toBe(403);
			expect(member.decision?.code).toBe("NOT_GRANTED");
			expect((await app.handle(cookie("carol"), "workspace:read", acme)).status).toBe(200);
		});

		test("attribute conditions: author-only update and a locked-document deny", async () => {
			await setActive(agents.carol, acme);
			// Carol is a member of Acme: she may read Bob's notes but not update them.
			expect((await app.handle(cookie("carol"), "document:read", acme, "notes")).status).toBe(200);
			// The allowed read loaded that very document, in Acme.
			expect(app.reads.at(-1)).toBe(`${acme}/notes`);
			const notAuthor = await app.handle(cookie("carol"), "document:update", acme, "notes");
			expect(notAuthor.status).toBe(403);
			expect(notAuthor.decision?.code).toBe("NOT_GRANTED");
			// A document is loaded by organization and id: Acme's id cannot reach Globex's draft.
			expect((await app.handle(cookie("carol"), "document:read", acme, "draft")).status).toBe(404);
			// Carol is not a member of Globex. Naming it reads nothing there, and a document that
			// exists in Globex answers exactly like one that does not.
			const before = app.reads.length;
			const exists = await app.handle(cookie("carol"), "document:read", globex, "draft");
			const missing = await app.handle(cookie("carol"), "document:read", globex, "no-such");
			expect(exists).toEqual({ status: 404 });
			expect(missing).toEqual({ status: 404 });
			expect(app.reads.slice(before)).toEqual([]);
			await setActive(agents.bob, globex);
			// Bob is a member of Globex: he may update his own draft, not Alice's roadmap.
			const author = await app.handle(cookie("bob"), "document:update", globex, "draft");
			expect(author.status).toBe(200);
			expect(author.decision?.matched).toMatchObject({
				effect: "allow",
				role: "workspace_member",
				permission: "document:update",
			});
			expect((await app.handle(cookie("bob"), "document:update", globex, "roadmap")).status).toBe(
				403,
			);
			// Bob is an admin of Acme: the locked plan is the one document he may not delete.
			await setActive(agents.bob, acme);
			expect((await app.handle(cookie("bob"), "document:delete", acme, "notes")).status).toBe(200);
			const locked = await app.handle(cookie("bob"), "document:delete", acme, "plan");
			expect(locked.status).toBe(403);
			expect(locked.decision?.code).toBe("EXPLICIT_DENY");
			expect(locked.decision?.matched).toMatchObject({ effect: "deny", role: "workspace_admin" });
		});

		test("one user, two organizations: each binds only its own member row", async () => {
			const bindingFor = async () => {
				const input = await app.getBinding(new Headers({ cookie: cookie("bob") }));
				return {
					subject: input?.subject,
					assignments: input?.assignments.map((assignment) => [
						assignment.role,
						assignment.scope.resource.id,
					]),
				};
			};
			await setActive(agents.bob, acme);
			expect(await bindingFor()).toEqual({
				subject: { type: "user", id: users.bob.id },
				assignments: [["workspace_admin", acme]],
			});
			expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(200);
			const acmeCookie = cookie("bob");
			await setActive(agents.bob, globex);
			// The cookie from before the switch still carries cached Acme session data. The stored
			// session now names Globex, so the stale cookie binds nothing: never the Acme admin.
			expect(await app.getBinding(new Headers({ cookie: acmeCookie }))).toBeUndefined();
			expect((await app.handle(acmeCookie, "workspace:manage", acme)).status).toBe(401);
			expect(await bindingFor()).toEqual({
				subject: { type: "user", id: users.bob.id },
				assignments: [["workspace_member", globex]],
			});
			expect((await app.handle(cookie("bob"), "workspace:manage", globex)).status).toBe(403);
			// With Globex active, his Acme admin role is not bound: Acme is out of scope.
			expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(403);
			expect((await app.handle(cookie("bob"), "workspace:read", acme)).status).toBe(403);
			await setActive(agents.bob, acme);
			expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(200);
			expect((await app.handle(cookie("bob"), "workspace:read", globex)).status).toBe(403);
		});

		test("a role change is visible on the next request", async () => {
			await setActive(agents.bob, globex);
			expect((await app.handle(cookie("bob"), "workspace:manage", globex)).status).toBe(403);
			const listed = await agents.alice.json(
				`/organization/list-members?organizationId=${encodeURIComponent(globex)}`,
			);
			expect(listed.status).toBe(200);
			const bobMember = (
				listed.body.members as { readonly id: string; readonly userId: string }[]
			).find((member) => member.userId === users.bob.id);
			const updated = await agents.alice.json("/organization/update-member-role", {
				body: { memberId: bobMember?.id, role: "admin", organizationId: globex },
			});
			try {
				expect(updated.status).toBe(200);
				expect((await app.handle(cookie("bob"), "workspace:manage", globex)).status).toBe(200);
			} finally {
				const demoted = await agents.alice.json("/organization/update-member-role", {
					body: { memberId: bobMember?.id, role: "member", organizationId: globex },
				});
				expect(demoted.status).toBe(200);
			}
			expect((await app.handle(cookie("bob"), "workspace:manage", globex)).status).toBe(403);
		});

		test("a revoked session binds nothing, though its cookie cache is still warm", async () => {
			// A user of this test only: signing out must not disturb the other tests' sessions.
			const erin = new Agent(auth.handler);
			await signUp(erin, "erin", "erin@example.test");
			await inviteAndAccept(agents.alice, erin, acme, "erin@example.test", "member");
			await setActive(erin, acme);
			const revoked = erin.cookieHeader();
			expect((await app.handle(revoked, "workspace:read", acme)).status).toBe(200);
			const signedOut = await erin.json("/sign-out", { body: {} });
			expect(signedOut.status).toBe(200);
			// Control: Better Auth's ordinary read still answers from the cookie cache, so the
			// refusal below is the binding's authoritative read and not an empty cache.
			const cached = await auth.api.getSession({ headers: new Headers({ cookie: revoked }) });
			expect(cached?.session.userId).toBeDefined();
			expect(await app.getBinding(new Headers({ cookie: revoked }))).toBeUndefined();
			expect((await app.handle(revoked, "workspace:read", acme)).status).toBe(401);
		});

		test("a removed member binds nothing on the next request", async () => {
			await setActive(agents.dave, acme);
			expect((await app.handle(cookie("dave"), "workspace:read", acme)).status).toBe(200);
			const removed = await agents.alice.json("/organization/remove-member", {
				body: { memberIdOrEmail: "dave@example.test", organizationId: acme },
			});
			expect(removed.status).toBe(200);
			expect(await app.getBinding(new Headers({ cookie: cookie("dave") }))).toBeUndefined();
			expect((await app.handle(cookie("dave"), "workspace:read", acme)).status).toBe(401);
		});

		test("a malformed or unknown stored role never becomes an allow", async () => {
			await setActive(agents.bob, globex);
			const context = await auth.$context;
			const setRole = (role: string) =>
				context.adapter.update({
					model: "member",
					where: [
						{ field: "organizationId", value: globex },
						{ field: "userId", value: users.bob.id },
					],
					update: { role },
				});
			const strict = application(auth, documents, "reject");
			try {
				// Better Auth splits on commas without trimming: " admin" is not "admin". Refused.
				await setRole("member, admin");
				expect(await app.getBinding(new Headers({ cookie: cookie("bob") }))).toBeUndefined();
				expect((await app.handle(cookie("bob"), "workspace:read", globex)).status).toBe(401);
				// An unmapped token is ignored by default: bound, with no workspace role, so denied.
				await setRole("superuser");
				const ignored = await app.getBinding(new Headers({ cookie: cookie("bob") }));
				expect(ignored?.assignments).toEqual([]);
				const unknown = await app.handle(cookie("bob"), "workspace:read", globex);
				expect(unknown.status).toBe(403);
				expect(unknown.decision?.code).toBe("NOT_GRANTED");
				// Under unknownRole "reject" it refuses the binding.
				expect((await strict.handle(cookie("bob"), "workspace:read", globex)).status).toBe(401);
				await setRole("member,superuser");
				expect((await app.handle(cookie("bob"), "workspace:read", globex)).status).toBe(200);
				expect((await strict.handle(cookie("bob"), "workspace:read", globex)).status).toBe(401);
			} finally {
				await setRole("member");
			}
			expect((await app.handle(cookie("bob"), "workspace:read", globex)).status).toBe(200);
		});

		for (const table of ["member", "session"] as const) {
			test(`a failed ${table} lookup propagates as an error, never an allow`, async () => {
				await setActive(agents.bob, acme);
				expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(200);
				await cell.breakTable(table);
				try {
					const failure = await app
						.getBinding(new Headers({ cookie: cookie("bob") }))
						.then(() => undefined)
						.catch((error: unknown) => error);
					// A store failure, not a refusal of the configuration.
					expect(failure).toBeInstanceOf(Error);
					expect(failure).not.toBeInstanceOf(BetterAuthCoreConfigurationError);
					expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(500);
					expect((await app.handle(cookie("bob"), "workspace:read", acme)).status).toBe(500);
				} finally {
					await cell.restoreTable(table);
				}
				expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(200);
			});
		}
	});
}
