/**
 * Strict `sharing.listAccessible` through the plugin on SQLite: the kit-owned worker executor, a
 * canonical temporary file, the kit's Better Auth identity read through the page snapshot and the
 * membership fence's read-only eligibility evidence. Pages, cursor continuation, a forged cursor,
 * tenant isolation, and fail-closed answers for a malformed Better Auth directory.
 */
import { afterAll, expect, test } from "bun:test";
import { kitIdentityBinding } from "../src/factory.js";
import { type IdentityReadPath, observeIdentityReads } from "../src/identity.js";
import {
	Agent,
	cleanupAll,
	createOrganization,
	inviteAndAccept,
	migrateSqlite,
	setActive,
	signUp,
	sqliteSetup,
} from "./harness.js";
import { expectOwnedBeforeRemoval } from "./owner-handover.js";

afterAll(cleanupAll);

const TIMEOUT = 60_000;

type Page = {
	readonly status: number;
	readonly body: {
		readonly resources?: readonly { readonly resource: { readonly id: string } }[];
		readonly exhausted?: boolean;
		readonly nextCursor?: string;
		readonly error?: { readonly code: string; readonly reason?: string };
	};
};

async function list(agent: Agent, body: Record<string, unknown>): Promise<Page> {
	const page = (await agent.sharing("sharing.listAccessible", {
		type: "project",
		action: "read",
		...body,
	})) as Page;
	if (process.env.RB17_EVIDENCE) console.log(`EVIDENCE page ${JSON.stringify(page)}`);
	return page;
}

const ids = (page: Page) => (page.body.resources ?? []).map((item) => item.resource.id);

test(
	"SQLite: pages and cursor continuation over the kit identity, isolated per organization",
	async () => {
		const reports: unknown[] = [];
		const setup = await sqliteSetup({ onInternalError: (error) => reports.push(error) });
		await migrateSqlite(setup);
		const alice = new Agent(setup.auth.handler);
		const bob = new Agent(setup.auth.handler);
		const carol = new Agent(setup.auth.handler);
		const aliceUser = await signUp(alice, "Alice", "alice@example.test");
		const bobUser = await signUp(bob, "Bob", "bob@example.test");
		const carolUser = await signUp(carol, "Carol", "carol@example.test");
		const acme = await createOrganization(alice, "Acme", "acme");
		const beta = await createOrganization(carol, "Beta", "beta");
		await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
		await setActive(bob, acme.id);
		const seed = async (tenantId: string, id: string, ownerId: string) => {
			setup.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
				tenantId,
				id,
			]);
			const owner = { type: "user", id: ownerId };
			expect(
				await setup.kit.adapters.project.initializeResource({
					tenantId,
					resourceId: id,
					owner,
					actor: owner,
					occurredAt: new Date(),
				}),
			).toBe("applied");
		};
		await seed(acme.id, "p1", aliceUser.id);
		await seed(acme.id, "p2", aliceUser.id);
		await seed(beta.id, "q1", carolUser.id);
		await expectOwnedBeforeRemoval(setup.kit, acme.id, aliceUser.id, beta.id);

		// The page identity is the very identity Sharing resolves with.
		const binding = kitIdentityBinding(setup.kit);
		expect(binding?.pageSource).toBe(binding?.sharingIdentity as object);
		// First page and its continuation: every Acme project Alice owns, once, in order. Every
		// identity read of a page goes through the page transaction; none through the kit executor.
		const reads: { path: IdentityReadPath; sql: string }[] = [];
		observeIdentityReads((read) => {
			reads.push(read);
		});
		let first: Page;
		let second: Page;
		try {
			first = await list(alice, { limit: 1 });
			second = await list(alice, { limit: 1, cursor: first.body.nextCursor });
		} finally {
			observeIdentityReads(undefined);
		}
		expect(reads.filter((read) => read.path === "kit")).toEqual([]);
		const pageReads = reads.filter((read) => read.path === "page").map((read) => read.sql);
		expect(pageReads.filter((sql) => sql.includes('FROM "member"')).length).toBe(2);
		expect(pageReads.filter((sql) => sql.includes('FROM "user"')).length).toBe(2);
		expect(first.status).toBe(200);
		expect(ids(first)).toEqual(["p1"]);
		expect(typeof first.body.nextCursor).toBe("string");
		expect(second.status).toBe(200);
		expect(ids(second)).toEqual(["p2"]);
		expect(first.body.exhausted).toBe(false);
		const whole = await list(alice, { limit: 10 });
		expect(ids(whole)).toEqual(["p1", "p2"]);
		// Tenant isolation: Carol in Beta sees only Beta; Alice never sees q1.
		expect(ids(await list(carol, { limit: 10 }))).toEqual(["q1"]);
		// A forged cursor is refused, never a page.
		const forged = await list(alice, { limit: 1, cursor: "forged" });
		expect(forged.status).toBe(400);
		expect(forged.body.resources).toBeUndefined();
		// Bob: nothing until granted, then exactly the granted project.
		expect(ids(await list(bob, { limit: 10 }))).toEqual([]);
		expect(
			(
				await alice.sharing("sharing.execute", {
					command: {
						kind: "grantRole",
						resource: { type: "project", id: "p2" },
						subject: { type: "user", id: bobUser.id },
						role: "viewer",
						idempotencyKey: "bob-p2",
					},
				})
			).body,
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(ids(await list(bob, { limit: 10 }))).toEqual(["p2"]);

		// A malformed directory (two member rows for Bob in Acme) is malformed eligibility evidence:
		// the page fails closed as unavailable (no resources), and `authorize` refuses as well.
		setup.database.run(
			`INSERT INTO member (id, organizationId, userId, role, createdAt) SELECT id || '-dup', organizationId, userId, role, createdAt FROM member WHERE organizationId = ? AND userId = ?`,
			[acme.id, bobUser.id],
		);
		const ambiguous = await list(bob, { limit: 10 });
		expect(ambiguous.status).toBe(503);
		expect(ambiguous.body.error).toMatchObject({
			code: "ACCESS_LISTING_UNAVAILABLE",
			reason: "identity_evidence_missing",
		});
		expect(ambiguous.body.resources).toBeUndefined();
		expect(
			(
				await bob.sharing("sharing.authorize", {
					resource: { type: "project", id: "p2" },
					action: "read",
				})
			).body,
		).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		expect(reports).toEqual([]);
	},
	TIMEOUT,
);
