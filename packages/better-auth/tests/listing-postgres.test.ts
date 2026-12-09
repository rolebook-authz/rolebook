/**
 * Strict `sharing.listAccessible` through the plugin on PostgreSQL 18, with the production
 * executor itself (`createPgExecutor(pool)`, not a wrapper): the kit's Better Auth identity read
 * through each page's SERIALIZABLE READ ONLY transaction, pages and cursor continuation, a forged
 * cursor, tenant isolation, membership and team changes reflected by the next page, and a
 * malformed Better Auth directory failing closed.
 */
import { describe, expect, test } from "bun:test";
import { kitIdentityBinding } from "../src/factory.js";
import { type IdentityReadPath, observeIdentityReads } from "../src/identity.js";
import { Agent, createOrganization, inviteAndAccept, setActive, signUp } from "./harness.js";
import { expectOwnedBeforeRemoval } from "./owner-handover.js";
import { ARMS, POSTGRES_URL, type PgSetup, pgSetup } from "./pg.js";

const TIMEOUT = 60_000;

type Page = {
	readonly status: number;
	readonly body: {
		readonly resources?: readonly { readonly resource: { readonly id: string } }[];
		readonly nextCursor?: string;
		readonly exhausted?: boolean;
		readonly error?: { readonly code: string; readonly reason?: string };
	};
};

async function list(agent: Agent, body: Record<string, unknown>): Promise<Page> {
	return (await agent.sharing("sharing.listAccessible", {
		type: "project",
		action: "read",
		...body,
	})) as Page;
}

const ids = (page: Page) => (page.body.resources ?? []).map((item) => item.resource.id);

async function withSetup<T>(
	options: Parameters<typeof pgSetup>[0],
	run: (setup: PgSetup) => Promise<T>,
): Promise<T> {
	const setup = await pgSetup(options);
	try {
		return await run(setup);
	} finally {
		await setup.teardown();
	}
}

/** Alice owns p1 and p2 in Acme, Carol owns q1 in Beta; Bob and Dave are Acme members. */
async function world(setup: PgSetup) {
	await setup.migrate();
	const alice = new Agent(setup.auth.handler);
	const bob = new Agent(setup.auth.handler);
	const carol = new Agent(setup.auth.handler);
	const dave = new Agent(setup.auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const carolUser = await signUp(carol, "Carol", "carol@example.test");
	const daveUser = await signUp(dave, "Dave", "dave@example.test");
	const acme = await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
	const beta = await createOrganization(carol, "Beta", `beta-${setup.prefix}`);
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	await inviteAndAccept(alice, dave, acme.id, "dave@example.test");
	await setActive(bob, acme.id);
	await setActive(dave, acme.id);
	const seed = async (tenantId: string, id: string, ownerId: string) => {
		await setup.pool.query("INSERT INTO project (workspace_id, id, version) VALUES ($1, $2, '1')", [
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
	const grant = async (subject: { type: string; id: string }, id: string, key: string) =>
		expect(
			(
				await alice.sharing("sharing.execute", {
					command: {
						kind: "grantRole",
						resource: { type: "project", id },
						subject,
						role: "viewer",
						idempotencyKey: key,
					},
				})
			).body,
		).toMatchObject({ ok: true, code: "APPLIED" });
	return { alice, bob, carol, dave, aliceUser, bobUser, carolUser, daveUser, acme, beta, grant };
}

// The first test runs on both storage arms (Better Auth's built-in database, and Better Auth on
// Drizzle with the kit on `{ pool, authBinding }`); teams exist on the Kysely arm only.
describe.skipIf(POSTGRES_URL === undefined).each(ARMS)(
	"PostgreSQL 18 (%s): strict listing through the plugin",
	(arm) => {
		const kyselyOnly = arm === "kysely" ? test : test.skip;
		test(
			"pages, continuation, forged cursor, tenant isolation, membership change, malformed directory",
			async () => {
				await withSetup({ arm, checked: true }, async (setup) => {
					const w = await world(setup);
					await expectOwnedBeforeRemoval(setup.kit, w.acme.id, w.aliceUser.id, w.beta.id);
					const binding = kitIdentityBinding(setup.kit);
					expect(binding?.pageSource).toBe(binding?.sharingIdentity as object);
					// Every identity read of a page goes through the page transaction, none through the kit's
					// executor.
					const reads: { path: IdentityReadPath; sql: string }[] = [];
					observeIdentityReads((read) => {
						reads.push(read);
					});
					let first: Page;
					try {
						first = await list(w.alice, { limit: 1 });
					} finally {
						observeIdentityReads(undefined);
					}
					expect(reads.filter((read) => read.path === "kit")).toEqual([]);
					expect(reads.some((read) => read.path === "page" && read.sql.includes('"member"'))).toBe(
						true,
					);
					expect(reads.some((read) => read.path === "page" && read.sql.includes('"user"'))).toBe(
						true,
					);
					expect(first.status).toBe(200);
					expect(ids(first)).toEqual(["p1"]);
					expect(first.body.exhausted).toBe(false);
					expect(typeof first.body.nextCursor).toBe("string");
					const second = await list(w.alice, { limit: 1, cursor: first.body.nextCursor });
					expect(second.status).toBe(200);
					expect(ids(second)).toEqual(["p2"]);
					expect(ids(await list(w.alice, { limit: 10 }))).toEqual(["p1", "p2"]);
					// Tenant isolation.
					expect(ids(await list(w.carol, { limit: 10 }))).toEqual(["q1"]);
					// A forged cursor is refused, never a page.
					const forged = await list(w.alice, { limit: 1, cursor: "forged" });
					expect(forged.status).toBe(400);
					expect(forged.body.error?.code).toBe("INVALID_CURSOR");
					expect(forged.body.resources).toBeUndefined();
					// Bob sees exactly what he was granted.
					expect(ids(await list(w.bob, { limit: 10 }))).toEqual([]);
					await w.grant({ type: "user", id: w.bobUser.id }, "p1", "bob-p1");
					await w.grant({ type: "user", id: w.bobUser.id }, "p2", "bob-p2");
					const bobFirst = await list(w.bob, { limit: 1 });
					expect(ids(bobFirst)).toEqual(["p1"]);
					expect(typeof bobFirst.body.nextCursor).toBe("string");
					// Bob leaves Acme through Better Auth's own route. The continuation of the page he
					// already holds resolves him again in its own snapshot and discloses nothing more.
					const removed = await w.alice.json("/organization/remove-member", {
						body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
					});
					expect(removed.status).toBe(200);
					const continuation = await list(w.bob, { limit: 1, cursor: bobFirst.body.nextCursor });
					const fresh = await list(w.bob, { limit: 10 });
					console.log(
						`EVIDENCE listing-membership-change ${JSON.stringify({ continuation, fresh })}`,
					);
					// No longer a member: the strict page has no eligible identity evidence for Bob, which
					// is the fail-closed refusal, never a 200 page (empty or otherwise).
					for (const page of [continuation, fresh]) {
						expect(page.status).toBe(503);
						expect(page.body.error).toMatchObject({
							code: "ACCESS_LISTING_UNAVAILABLE",
							reason: "identity_evidence_missing",
						});
						expect(page.body.resources).toBeUndefined();
					}
					// A malformed Better Auth directory (two member rows for Carol in Beta) is malformed
					// eligibility evidence: the page fails closed and lists nothing.
					await setup.pool.query(
						`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
SELECT "id" || '-dup', "organizationId", "userId", "role", "createdAt" FROM "member" WHERE "organizationId" = $1 AND "userId" = $2`,
						[w.beta.id, w.carolUser.id],
					);
					const ambiguous = await list(w.carol, { limit: 10 });
					expect(ambiguous.status).toBe(503);
					expect(ambiguous.body.error).toMatchObject({
						code: "ACCESS_LISTING_UNAVAILABLE",
						reason: "identity_evidence_missing",
					});
					expect(ambiguous.body.resources).toBeUndefined();
				});
			},
			TIMEOUT,
		);

		kyselyOnly(
			"teams: a team-granted resource is listed for current members only, and leaves with the membership",
			async () => {
				await withSetup({ teams: true, checked: true }, async (setup) => {
					const w = await world(setup);
					const team = await w.alice.json("/organization/create-team", {
						body: { name: "Readers", organizationId: w.acme.id },
					});
					expect(team.status).toBe(200);
					await w.grant({ type: "team", id: team.body.id }, "p1", "team-p1");
					// Before joining: nothing.
					expect(ids(await list(w.bob, { limit: 10 }))).toEqual([]);
					const added = await w.alice.json("/organization/add-team-member", {
						body: { teamId: team.body.id, userId: w.bobUser.id },
					});
					expect(added.status).toBe(200);
					// A current team member lists the team-granted resource; a non-member does not.
					const member = await list(w.bob, { limit: 10 });
					expect(member.status).toBe(200);
					expect(ids(member)).toEqual(["p1"]);
					expect(ids(await list(w.dave, { limit: 10 }))).toEqual([]);
					// Leaving the team through Better Auth's own route: the next page no longer lists it.
					const left = await w.alice.json("/organization/remove-team-member", {
						body: { teamId: team.body.id, userId: w.bobUser.id },
					});
					expect(left.status).toBe(200);
					const after = await list(w.bob, { limit: 10 });
					expect(after.status).toBe(200);
					expect(ids(after)).toEqual([]);
					console.log(`EVIDENCE listing-team-change ${JSON.stringify({ member, after })}`);
				});
			},
			TIMEOUT,
		);

		kyselyOnly(
			"teams: a membership change committed during a page never yields a page of mixed team facts",
			async () => {
				await withSetup({ teams: true, checked: true }, async (setup) => {
					const w = await world(setup);
					const create = async (name: string) => {
						const team = await w.alice.json("/organization/create-team", {
							body: { name, organizationId: w.acme.id },
						});
						expect(team.status).toBe(200);
						return team.body.id as string;
					};
					const teamA = await create("A");
					const teamB = await create("B");
					await w.grant({ type: "team", id: teamA }, "p1", "team-a-p1");
					await w.grant({ type: "team", id: teamB }, "p2", "team-b-p2");
					const join = (teamId: string) =>
						w.alice.json("/organization/add-team-member", {
							body: { teamId, userId: w.bobUser.id },
						});
					const leave = (teamId: string) =>
						w.alice.json("/organization/remove-team-member", {
							body: { teamId, userId: w.bobUser.id },
						});
					expect((await join(teamA)).status).toBe(200);
					expect(ids(await list(w.bob, { limit: 10 }))).toEqual(["p1"]);
					// While Bob's page is open (after its first identity read through the page transaction),
					// Better Auth moves him from team A to team B and commits.
					let moved = false;
					observeIdentityReads(async (read) => {
						if (moved || read.path !== "page") return;
						moved = true;
						expect((await leave(teamA)).status).toBe(200);
						expect((await join(teamB)).status).toBe(200);
					});
					let raced: Page;
					try {
						raced = await list(w.bob, { limit: 10 });
					} finally {
						observeIdentityReads(undefined);
					}
					console.log(`EVIDENCE listing-team-race ${JSON.stringify({ moved, raced })}`);
					expect(moved).toBe(true);
					// The page is one snapshot: entirely before the move (p1) or entirely after it (p2), or
					// refused. Never both, never neither.
					if (raced.status === 200) expect([["p1"], ["p2"]]).toContainEqual(ids(raced));
					else {
						expect(raced.status).toBe(503);
						expect(raced.body.resources).toBeUndefined();
					}
					// The committed state decides the next page.
					expect(ids(await list(w.bob, { limit: 10 }))).toEqual(["p2"]);
				});
			},
			TIMEOUT,
		);
	},
);
