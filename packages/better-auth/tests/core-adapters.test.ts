/**
 * `@rolebook/better-auth/core` against real Better Auth over each database adapter the binding is
 * documented for: the built-in Kysely database (the reference cell), `drizzleAdapter` over
 * `drizzle-orm/bun-sqlite`, and, with `ROLEBOOK_POSTGRES_TEST_URL`, `drizzleAdapter` over
 * node-postgres and `prismaAdapter` over `@prisma/adapter-pg`. Every cell runs the same world and
 * the same assertions; the binding itself only calls `auth.api.getSession` and
 * `auth.api.getActiveMember`, so any difference here is a difference in Better Auth's adapter.
 *
 * Tables are created by Better Auth's own migration through its built-in Kysely database, then the
 * application's ORM reads and writes them. On PostgreSQL each cell owns one fresh schema, dropped
 * at teardown. The Prisma client is generated (`bun run test:prisma:generate`) by the Prisma
 * cell's setup, so it only runs when that cell does.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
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
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import { createBetterAuthCoreBinding } from "../src/core.js";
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
import { pgSchema, sqliteSchema } from "./orm/drizzle-schema.js";
import { POSTGRES_URL } from "./pg.js";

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
	/** Make every member lookup fail with a database error. */
	breakMemberTable(): Promise<void>;
	teardown(): Promise<void>;
}

async function kyselySqlite(): Promise<Cell> {
	const database = new Database(":memory:");
	await migrate(database);
	return {
		auth: authOver(database),
		breakMemberTable: async () => {
			database.exec('ALTER TABLE "member" RENAME TO "member_gone"');
		},
		teardown: async () => database.close(),
	};
}

async function drizzleBunSqlite(): Promise<Cell> {
	const database = new Database(":memory:");
	await migrate(database);
	const db = drizzleSqlite({ client: database, schema: sqliteSchema });
	return {
		auth: authOver(drizzleAdapter(db, { provider: "sqlite", schema: sqliteSchema })),
		breakMemberTable: async () => {
			database.exec('ALTER TABLE "member" RENAME TO "member_gone"');
		},
		teardown: async () => database.close(),
	};
}

/** One fresh schema `rbca_<random>` and a pool whose `search_path` is that schema. */
async function postgresSchema() {
	if (POSTGRES_URL === undefined) throw new Error("ROLEBOOK_POSTGRES_TEST_URL is not set");
	const schema = `rbca_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
	const admin = new pg.Pool({ connectionString: POSTGRES_URL, max: 2 });
	await admin.query(`CREATE SCHEMA "${schema}"`);
	const pool = new pg.Pool({
		connectionString: POSTGRES_URL,
		max: 8,
		options: `-c search_path=${schema}`,
	});
	await migrate(pool);
	return {
		schema,
		pool,
		breakMemberTable: async () => {
			await admin.query(`ALTER TABLE "${schema}"."member" RENAME TO "member_gone"`);
		},
		async drop(): Promise<void> {
			await pool.end();
			try {
				await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
			} finally {
				await admin.end();
			}
		},
	};
}

async function drizzleNodePostgres(): Promise<Cell> {
	const postgres = await postgresSchema();
	const db = drizzlePg({ client: postgres.pool, schema: pgSchema });
	return {
		auth: authOver(drizzleAdapter(db, { provider: "pg", schema: pgSchema })),
		breakMemberTable: postgres.breakMemberTable,
		teardown: postgres.drop,
	};
}

const PACKAGE_ROOT = join(import.meta.dir, "..");

interface GeneratedPrismaClient {
	$disconnect(): Promise<void>;
}

async function prismaPostgres(): Promise<Cell> {
	// The generated client is not committed: generate it from tests/orm/prisma/schema.prisma.
	const generated = Bun.spawnSync(["bun", "run", "test:prisma:generate"], {
		cwd: PACKAGE_ROOT,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (generated.exitCode !== 0)
		throw new Error(`prisma generate failed:\n${generated.stdout}\n${generated.stderr}`);
	// A computed specifier keeps the generated client out of the static type check.
	const clientModule = join(PACKAGE_ROOT, "tests/orm/prisma/generated/client.ts");
	const { PrismaClient } = (await import(clientModule)) as {
		PrismaClient: new (options: { adapter: unknown }) => GeneratedPrismaClient;
	};
	const { PrismaPg } = await import("@prisma/adapter-pg");
	const postgres = await postgresSchema();
	const prisma = new PrismaClient({
		adapter: new PrismaPg(postgres.pool, { schema: postgres.schema }),
	});
	return {
		auth: authOver(prismaAdapter(prisma, { provider: "postgresql" })),
		breakMemberTable: postgres.breakMemberTable,
		async teardown() {
			await prisma.$disconnect();
			await postgres.drop();
		},
	};
}

interface Document {
	readonly authorId: string;
	readonly locked: boolean;
}

/**
 * The application: one binding and one authorizer per process. A route loads its resource by
 * organization and id from its own store (here a map), then decides with `check()`; `explain()` is
 * computed alongside so every answer can be compared with its explanation.
 */
function application(
	auth: Auth,
	documents: ReadonlyMap<string, ReadonlyMap<string, Document>>,
	unknownRole: "ignore" | "reject" = "ignore",
) {
	const getBinding = createBetterAuthCoreBinding<Role>({ auth, roleMap, unknownRole });
	const authorizer = createAuthorizer(policy);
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
		let resource: ReturnType<typeof trustedResource>;
		if (documentId === undefined) {
			resource = trustedResource({ type: "workspace", id: organizationId }, [], {});
		} else {
			const document = documents.get(organizationId)?.get(documentId);
			if (document === undefined) return { status: 404 };
			resource = trustedResource(
				{ type: "document", id: documentId },
				[{ type: "workspace", id: organizationId }],
				{ authorId: document.authorId, locked: document.locked },
			);
		}
		const bound = authorizer.bind(input);
		const request = { permission: permission as never, resource };
		const decision = bound.check(request);
		const explanation = bound.explain(request);
		expect(explanation.allowed).toBe(decision.allowed);
		expect(explanation.code).toBe(decision.code);
		expect(explanation.matched).toEqual(decision.matched);
		return { status: decision.allowed ? 200 : 403, decision };
	}
	return { getBinding, handle };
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
			// Alice created Globex last, so it is her active organization; she owns it.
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
			const notAuthor = await app.handle(cookie("carol"), "document:update", acme, "notes");
			expect(notAuthor.status).toBe(403);
			expect(notAuthor.decision?.code).toBe("NOT_GRANTED");
			// A document is loaded by organization and id: Acme's id cannot reach Globex's draft.
			expect((await app.handle(cookie("carol"), "document:read", acme, "draft")).status).toBe(404);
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
			await setActive(agents.bob, globex);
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
			expect(updated.status).toBe(200);
			expect((await app.handle(cookie("bob"), "workspace:manage", globex)).status).toBe(200);
			const demoted = await agents.alice.json("/organization/update-member-role", {
				body: { memberId: bobMember?.id, role: "member", organizationId: globex },
			});
			expect(demoted.status).toBe(200);
			expect((await app.handle(cookie("bob"), "workspace:manage", globex)).status).toBe(403);
		});

		test("a revoked session binds nothing", async () => {
			await setActive(agents.carol, acme);
			const revoked = cookie("carol");
			expect((await app.handle(revoked, "workspace:read", acme)).status).toBe(200);
			const signedOut = await agents.carol.json("/sign-out", { body: {} });
			expect(signedOut.status).toBe(200);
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
			await setRole("member");
			expect((await app.handle(cookie("bob"), "workspace:read", globex)).status).toBe(200);
		});

		test("a failed member lookup propagates as an error, never an allow", async () => {
			await setActive(agents.bob, acme);
			expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(200);
			await cell.breakMemberTable();
			const failure = await app
				.getBinding(new Headers({ cookie: cookie("bob") }))
				.then(() => undefined)
				.catch((error: unknown) => error);
			expect(failure).toBeDefined();
			expect((await app.handle(cookie("bob"), "workspace:manage", acme)).status).toBe(500);
			expect((await app.handle(cookie("bob"), "workspace:read", acme)).status).toBe(500);
		});
	});
}
