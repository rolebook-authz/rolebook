import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	generateInvitationTokenKey,
	generateListingCursorKey,
	type SharingMutationResult,
	type ResourceSharing,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import { Pool } from "pg";
import {
	applyPostgresMigrations,
	createResourceSharingMigrations,
	withSerializableTransaction,
	type ParameterizedSqlExecutor,
	type PostgresMembershipTransaction,
	type PostgresMembershipWriter,
	type PostgresResourceDescriptor,
	type createPostgresLocalIdentityLifecycle,
} from "../src/index.js";
import { postgresTestUrl } from "./postgres-gate.js";

const suite = postgresTestUrl ? describe : describe.skip;
type Command = Promise<SharingMutationResult>;
type Recipe = {
	sharing: ResourceSharing<SharingResourceConfigurations>;
	writer: PostgresMembershipWriter<SharingResourceConfigurations>;
	keepAdmin(tx: PostgresMembershipTransaction): Promise<void>;
	executor: ParameterizedSqlExecutor;
	resource: PostgresResourceDescriptor;
	people: ReturnType<typeof createPostgresLocalIdentityLifecycle>;
	provisionOwner(): Promise<void>;
	createClub(id: string, name: string): Promise<void>;
	appointFounder(id: string, user: string, key: string): Command;
	approve(reviewer: string, id: string, request: string, user: string, key: string): Command;
	joined(user: string): Promise<readonly unknown[]>;
	leave(user: string, id: string, key: string): Command;
	changeAccount(user: string, change: "ban" | "unban" | "delete"): Promise<void>;
	clubOwner(id: string): Promise<{ type: string; id: string }>;
	handOver(id: string, key: string): Command;
};

// Run the exact module type-checked by verify:docs. Only the schema, external
// dependencies and declared application inputs are supplied by the test.
async function loadRecipe(pool: Pool, schema: string): Promise<Recipe> {
	const doc = await readFile(
		new URL("../../../docs/site/recipes/independent-groups.mdx", import.meta.url),
		"utf8",
	);
	const sql = doc.match(/```sql\n([\s\S]*?)```/)?.[1];
	if (!sql) throw new Error("Missing club schema");
	await pool.query(sql.replaceAll("app.", `${schema}.`));
	const blocks = Array.from(
		doc.matchAll(/```ts group=clubs\n([\s\S]*?)```/g),
		(match) => match[1],
	).join("\n");
	const source = blocks
		.replaceAll("app.", `${schema}.`)
		.replaceAll('"app"', JSON.stringify(schema))
		.replace('"@rolebook/core"', JSON.stringify(import.meta.resolve("@rolebook/core")))
		.replace('"@rolebook/sharing"', JSON.stringify(import.meta.resolve("@rolebook/sharing")))
		.replace('"@rolebook/sharing-postgres"', JSON.stringify(import.meta.resolve("../src/index.ts")))
		.replace(
			"declare const pool: Pool, invitationKey: string, listingCursorKey: string;",
			"export function setup(pool: Pool, invitationKey: string, listingCursorKey: string) {",
		);
	// Keep generated test modules alongside the other fixtures. Bun counts
	// modules under the system temp directory as additional production files.
	const dir = await mkdtemp(join(import.meta.dir, "rolebook-clubs-"));
	try {
		const file = join(dir, "clubs.ts");
		await writeFile(
			file,
			`${source}
  return {
    sharing, executor, resource, people, writer, keepAdmin, provisionOwner, createClub,
    appointFounder, approve, joined, leave, changeAccount, clubOwner, handOver
  };
}`,
		);
		const { setup } = await import(file);
		return setup(pool, generateInvitationTokenKey(), generateListingCursorKey());
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

suite("Independent groups recipe on PostgreSQL", () => {
	const schema = `clubs_${crypto.randomUUID().replaceAll("-", "")}`;
	let pool: Pool;
	let app: Recipe;

	beforeEach(async () => {
		pool = new Pool({
			connectionString: postgresTestUrl,
			options: `-c search_path=${schema}`,
			application_name: schema,
		});
		await pool.query(`CREATE SCHEMA ${schema}`);
		await pool.query(`CREATE TABLE identity_projection (
   tenant_id text NOT NULL, subject_type text NOT NULL, id text NOT NULL,
   eligible boolean NOT NULL, revision bigint NOT NULL, assignments jsonb NOT NULL,
   groups jsonb NOT NULL, attributes jsonb NOT NULL, expires_at timestamptz,
   PRIMARY KEY(tenant_id,subject_type,id))`);
		app = await loadRecipe(pool, schema);
		await applyPostgresMigrations(app.executor, createResourceSharingMigrations(app.resource));
		await app.provisionOwner();
	}, 30000);
	afterEach(async () => {
		try {
			await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
		} finally {
			await pool?.end();
		}
	});

	async function accounts(...ids: string[]) {
		await withSerializableTransaction(app.executor, async (tx) => {
			for (const id of ids) {
				await tx.query("INSERT INTO profile(tenant_id,id) VALUES ('community',$1)", [id]);
				await app.people.provisionInTransaction(tx, { type: "user", id });
			}
		});
	}
	async function club(id: string, ...admins: string[]) {
		await app.createClub(id, id);
		for (const admin of admins)
			expect((await app.appointFounder(id, admin, `found-${id}-${admin}`)).code).toBe("APPLIED");
	}
	async function profile(id: string) {
		return (
			await pool.query(
				`SELECT p.banned, i.eligible FROM profile p JOIN identity_projection i
  ON i.tenant_id=p.tenant_id AND i.id=p.id AND i.subject_type='user'
  WHERE p.tenant_id='community' AND p.id=$1`,
				[id],
			)
		).rows;
	}
	test("approval is scoped, a stale application rolls back and replay runs once", async () => {
		await accounts("alice", "bob", "jo");
		await club("chess", "alice");
		await club("music", "bob");
		await pool.query(
			`INSERT INTO club_request VALUES ('community','chess','join','jo',NULL),('community','music','join','jo',NULL)`,
		);
		expect((await app.approve("alice", "music", "join", "jo", "wrong")).ok).toBe(false);
		await expect(app.approve("alice", "chess", "gone", "jo", "stale")).rejects.toThrow(
			"Request unavailable",
		);
		expect(await app.joined("jo")).toEqual([]);
		const approve = () => app.approve("alice", "chess", "join", "jo", "approve");
		expect((await approve()).code).toBe("APPLIED");
		expect((await approve()).code).toBe("ALREADY_APPLIED");
		expect(
			(await pool.query("SELECT club_id,approved_by FROM club_request ORDER BY club_id")).rows,
		).toEqual([
			{ club_id: "chess", approved_by: "alice" },
			{ club_id: "music", approved_by: null },
		]);
		expect(await app.joined("jo")).toEqual([{ id: "chess", name: "chess" }]);
		expect((await app.leave("jo", "chess", "exit")).code).toBe("APPLIED");
		expect(await app.joined("jo")).toEqual([]);
	});

	test("a grant cannot rely on the issuer's former admin authority", async () => {
		await accounts("issuer", "other", "applicant");
		await club("book", "issuer", "other");
		await pool.query(
			"INSERT INTO club_request VALUES ('community','book','join','applicant',NULL)",
		);
		const attempt = (key: string) => app.approve("issuer", "book", "join", "applicant", key);
		await app.changeAccount("issuer", "ban");
		expect((await attempt("while-banned")).ok).toBe(false);
		await app.changeAccount("issuer", "unban");
		const demote = await app.writer.execute(
			{
				context: { tenantId: "community", actor: { type: "user", id: "other" } },
				operation: "demote",
				payload: { clubId: "book" },
				command: {
					kind: "changeRole",
					resource: { type: "club", id: "book" },
					subject: { type: "user", id: "issuer" },
					role: "member",
					idempotencyKey: "demote",
				},
			},
			app.keepAdmin,
		);
		expect(demote.code).toBe("APPLIED");
		expect((await attempt("after-demotion")).ok).toBe(false);
		expect(await app.joined("applicant")).toEqual([]);
		expect((await pool.query("SELECT approved_by FROM club_request")).rows).toEqual([
			{ approved_by: null },
		]);
	});

	test("a sole admin's ban and deletion roll back across clubs and the profile", async () => {
		await accounts("pat", "sam");
		await club("art", "pat", "sam");
		await club("sport", "pat");
		for (const change of ["ban", "delete"] as const) {
			await expect(app.changeAccount("pat", change)).rejects.toThrow("Appoint another admin first");
			expect(await profile("pat")).toEqual([{ banned: false, eligible: true }]);
		}
		expect((await app.appointFounder("sport", "sam", "successor")).ok).toBe(true);
		await app.changeAccount("pat", "ban");
		expect(await profile("pat")).toEqual([{ banned: true, eligible: false }]);
		await app.changeAccount("pat", "unban");
		expect(await profile("pat")).toEqual([{ banned: false, eligible: true }]);
		await app.changeAccount("pat", "delete");
		expect((await pool.query("SELECT 1 FROM profile WHERE id='pat'")).rowCount).toBe(0);
		expect((await pool.query("SELECT 1 FROM identity_projection WHERE id='pat'")).rowCount).toBe(0);
	});

	for (const action of ["leave", "ban"] as const) {
		test(`${action} racing a second admin's leave preserves exactly one eligible admin`, async () => {
			const a = `${action}1`,
				b = `${action}2`;
			await accounts(a, b);
			await club(action, a, b);
			const exit = async (id: string) => {
				expect((await app.leave(id, action, `exit-${id}`)).code).toBe("APPLIED");
			};
			// Hold the club until both transactions are waiting for it, so even a fast
			// machine exercises contention instead of two successive requests.
			const blocker = await pool.connect();
			let outcomes: Promise<PromiseSettledResult<void>[]>;
			try {
				await blocker.query("BEGIN");
				await blocker.query(
					"SELECT id FROM club WHERE tenant_id='community' AND id=$1 FOR UPDATE",
					[action],
				);
				outcomes = Promise.allSettled([
					action === "leave" ? exit(a) : app.changeAccount(a, "ban"),
					exit(b),
				]);
				const deadline = performance.now() + 3000;
				for (;;) {
					const result = await pool.query(
						"SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
						[schema],
					);
					if (result.rowCount === 2) break;
					if (performance.now() > deadline)
						throw new Error("Both admin changes must contend on the club");
					await Bun.sleep(5);
				}
			} finally {
				await blocker.query("ROLLBACK");
				blocker.release();
			}
			const results = await outcomes;
			expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
			const refused = results.find((result) => result.status === "rejected");
			expect(refused?.reason).toMatchObject({ message: "Appoint another admin first" });
			const admins = await pool.query(
				`SELECT m.subject_id FROM club_rolebook_member m
     JOIN identity_projection p ON m.tenant_id=p.tenant_id AND m.subject_type=p.subject_type AND m.subject_id=p.id
     WHERE m.tenant_id='community' AND resource_id=$1 AND m.role='admin' AND p.eligible`,
				[action],
			);
			expect(admins.rowCount).toBe(1);
			if (action === "ban") {
				const banned = results[0]?.status === "fulfilled";
				expect(await profile(a)).toEqual([{ banned, eligible: !banned }]);
			}
		}, 15000);
	}

	test("inventory sees ownership without membership and verifies rotation before disabling the old service", async () => {
		await club("rotate");
		const old = { type: "service", id: "club-owner" },
			replacement = { type: "service", id: "club-owner-v2" };
		await withSerializableTransaction(app.executor, (tx) =>
			app.people.provisionInTransaction(tx, replacement),
		);
		expect(await app.clubOwner("rotate")).toEqual(old);
		await expect(app.clubOwner("absent")).rejects.toThrow("Cannot verify club ownership");
		expect((await app.handOver("rotate", "rotate-owner")).code).toBe("APPLIED");
		expect(await app.clubOwner("rotate")).toEqual(replacement);
		await withSerializableTransaction(app.executor, (tx) =>
			app.people.setEligibilityInTransaction(tx, old, false),
		);
		const read = (actor: typeof old) =>
			app.sharing
				.forTenant({ tenantId: "community", actor })
				.authorize({ resource: { type: "club", id: "rotate" }, action: "read" });
		expect((await read(replacement)).allowed).toBe(true);
		expect((await read(old)).allowed).toBe(false);
	});
});
