/**
 * The executable journey (design §10): PostgreSQL only, through `auth.handler` with fetch
 * `Request`s. Better Auth migrate → the application's project table → Rolebook migrations; Alice
 * and Bob sign up; Alice creates an organization and invites Bob; Bob accepts; the application
 * creates a project and initializes its sharing; Alice grants Bob editor with a stable idempotency
 * key; Bob may update; Alice revokes; Bob gets NOT_FOUND_OR_DENIED.
 */
import { describe, expect, test } from "bun:test";
import { getRolebookMigrations } from "../src/index.js";
import { Agent, createOrganization, inviteAndAccept, setActive, signUp } from "../tests/harness.js";
import { POSTGRES_URL, pgSetup } from "../tests/pg.js";

describe.skipIf(POSTGRES_URL === undefined)(
	"journey: sign up → organization → share → revoke",
	() => {
		test("Alice shares a project with Bob and revokes it", async () => {
			const setup = await pgSetup();
			try {
				// 1. Better Auth migrate, the application's table, then Rolebook's explicit plan.
				await (await setup.auth.$context).runMigrations();
				await setup.pool.query(
					"CREATE TABLE project (workspace_id text NOT NULL, id text NOT NULL, version text NOT NULL, PRIMARY KEY (workspace_id, id))",
				);
				await getRolebookMigrations(setup.auth).apply();

				// 2. Alice and Bob sign up.
				const alice = new Agent(setup.auth.handler);
				const bob = new Agent(setup.auth.handler);
				const aliceUser = await signUp(alice, "Alice", "alice@example.test");
				const bobUser = await signUp(bob, "Bob", "bob@example.test");

				// 3. Alice creates an organization and invites Bob; Bob accepts.
				const acme = await createOrganization(alice, "Acme", `acme-${setup.prefix}`);
				await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
				await setActive(bob, acme.id);
				expect((await bob.json("/rolebook/scope")).body).toEqual({
					status: "ready",
					scope: { actor: bobUser.id, tenant: acme.id, policy: "static:4.0.0" },
				});

				// 4. The application creates a project and initializes its sharing state.
				await setup.pool.query(
					"INSERT INTO project (workspace_id, id, version) VALUES ($1, 'roadmap', '1')",
					[acme.id],
				);
				const owner = { type: "user", id: aliceUser.id };
				expect(
					await setup.kit.adapters.project.initializeResource({
						tenantId: acme.id,
						resourceId: "roadmap",
						owner,
						actor: owner,
						occurredAt: new Date(),
					}),
				).toBe("applied");
				const project = { type: "project", id: "roadmap" };
				expect(
					(await bob.sharing("sharing.authorize", { resource: project, action: "update" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });

				// 5. Alice grants Bob editor with a stable idempotency key (a retry replays it).
				const command = {
					kind: "grantRole",
					resource: project,
					subject: { type: "user", id: bobUser.id },
					role: "editor",
					idempotencyKey: "journey-grant-bob-editor",
				};
				const granted = await alice.sharing("sharing.execute", { command });
				expect(granted.status).toBe(200);
				expect(granted.body).toMatchObject({ ok: true, code: "APPLIED" });
				expect((await alice.sharing("sharing.execute", { command })).body).toMatchObject({
					ok: true,
					code: "ALREADY_APPLIED",
				});

				// 6. Bob may update.
				expect(
					(await bob.sharing("sharing.authorize", { resource: project, action: "update" })).body,
				).toMatchObject({ allowed: true });

				// 7. Alice revokes.
				const revoked = await alice.sharing("sharing.execute", {
					command: {
						kind: "revokeMember",
						resource: project,
						subject: { type: "user", id: bobUser.id },
						idempotencyKey: "journey-revoke-bob",
					},
				});
				expect(revoked.body).toMatchObject({ ok: true });

				// 8. Bob gets NOT_FOUND_OR_DENIED.
				expect(
					(await bob.sharing("sharing.authorize", { resource: project, action: "update" })).body,
				).toEqual({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
				const audit = await alice.sharing("sharing.auditHistory", { resource: project, limit: 10 });
				expect(audit.body.ok).toBe(true);
				expect(audit.body.page.events.length).toBeGreaterThanOrEqual(2);
			} finally {
				await setup.teardown();
			}
		}, 120_000);
	},
);
