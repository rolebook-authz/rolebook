import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens, generateListingCursorKey } from "@rolebook/sharing";
import { Pool } from "pg";
import {
	createPgExecutor,
	createPostgresAccountIdentity,
	createPostgresSharingStack,
	planPostgresSharingStackMigrations,
	withSerializableTransaction,
} from "../src/index.js";
import { invitationKey, postgresTest, setup, user } from "./hierarchy-control-fixture.js";

test("individual accounts require one fixed authority and exact verified user IDs", async () => {
	const pool = new Pool();
	try {
		const executor = createPgExecutor(pool);
		const options = { executor, provider: "clerk", table: "people", namespace: "demo" } as const;
		for (const change of [
			{ provider: "other" },
			{ namespace: "" },
			{ namespace: "x:y" },
			{ namespace: "x\n" },
			{ namespace: "x".repeat(97) },
			{ executor: {} },
			{ organizationId: "org" },
		])
			expect(() => createPostgresAccountIdentity({ ...options, ...change } as never)).toThrow();
		const a = createPostgresAccountIdentity(options);
		const b = createPostgresAccountIdentity({ ...options, provider: "better-auth" });
		const c = createPostgresAccountIdentity({ ...options, namespace: "demo2" });
		expect(new Set([a.tenantId, b.tenantId, c.tenantId]).size).toBe(3);
		for (const id of [
			null,
			undefined,
			{},
			2,
			"",
			" ",
			" bob",
			"bob\0",
			"a\tb",
			"\uD800",
			"x".repeat(2048),
		])
			expect(a.contextForUser(id)).toBeUndefined();
		expect(a.contextForUser("user_42")).toEqual({ tenantId: a.tenantId, actor: user("user_42") });
	} finally {
		await pool.end();
	}
});

const policy = definePolicy({
	resources: { note: { actions: ["read", "manage"] } },
	roles: {
		owner: { scope: "note", rules: [{ effect: "allow", permission: "note:*" }] },
		reader: { scope: "note", rules: [{ effect: "allow", permission: "note:read" }] },
	},
});
const resource = { type: "note", id: "n1" } as const;
const page = { type: "note", action: "read", limit: 5 } as const;
for (const provider of ["clerk", "better-auth"] as const) {
	postgresTest(
		`individual ${provider} accounts: private resources, invites, suspension and isolation`,
		async () => {
			const lab = await setup();
			try {
				const { executor, schema } = lab;
				const table = [schema, "identity_projection"];
				const accounts = createPostgresAccountIdentity({
					provider,
					executor,
					table,
					namespace: "community",
				});
				const { tenantId, lifecycle, contextForUser, identity } = accounts;
				table[1] = "changed";
				await executor.query(`CREATE TABLE "${schema}".note (tenant_id text NOT NULL, id text NOT NULL,
				version text NOT NULL, PRIMARY KEY (tenant_id,id))`);
				const options = {
					storage: { executor },
					identity,
					descriptors: {
						note: {
							resourceType: "note",
							table: [schema, "note"],
							tenantColumn: "tenant_id",
							idColumn: "id",
							resourceVersionColumn: "version",
							sharingTablePrefix: "notes",
							resourceFromRow: (row: Readonly<Record<string, unknown>>) =>
								trustedResource({ type: "note", id: String(row.id) }),
						},
					},
					definition: {
						policy,
						resources: {
							note: {
								ownershipRole: "owner",
								memberRoles: { reader: "reader" },
								actions: { read: "note:read" },
								management: {
									members: "note:manage",
									invitations: "note:manage",
									ownership: "note:manage",
								},
							},
						},
					},
					listingCursorKey: generateListingCursorKey(),
					invitationTokens: createHmacInvitationTokens(invitationKey),
					features: { listing: true },
				} as const;
				await expect(
					createPostgresSharingStack({ ...options, identity: { ...identity } }),
				).rejects.toThrow("original account");
				await planPostgresSharingStackMigrations(options).apply();
				const { sharing, adapters } = await createPostgresSharingStack(options);
				const actor = (id: string) => {
					const context = contextForUser(id);
					if (!context) throw new Error("Missing session");
					return sharing.forTenant(context);
				};
				const provision = (id: string) =>
					withSerializableTransaction(executor, (tx) =>
						lifecycle.provisionInTransaction(tx, user(id)),
					);
				const enable = (id: string, value: boolean) =>
					withSerializableTransaction(executor, (tx) =>
						lifecycle.setEligibilityInTransaction(tx, user(id), value),
					);
				const alice = actor("alice");
				const bob = actor("bob");
				const read = async () => (await bob.authorize({ resource, action: "read" })).allowed;
				const list = async () =>
					(await bob.listAccessible(page)).resources.map((item) => item.resource.id);
				await provision("alice");
				await provision("carol");
				await executor.query("INSERT INTO note VALUES ($1,'n1','v1')", [tenantId]);
				expect(
					await adapters.note?.initializeResource({
						tenantId,
						resourceId: "n1",
						owner: user("alice"),
						actor: user("alice"),
						occurredAt: new Date(),
					}),
				).toBe("applied");
				const invitation = {
					kind: "issueInvitation",
					resource,
					recipient: { type: "subject", subject: user("bob") },
					role: "reader",
					expiresAt: new Date(Date.now() + 60_000),
				} as const;
				const invite = (idempotencyKey: string) => alice.execute({ ...invitation, idempotencyKey });
				const refusal = { ok: false, code: "FORBIDDEN" };
				expect(await read()).toBe(false);
				expect(await list()).toEqual([]);
				expect(await alice.previewCommand?.(invitation)).toMatchObject(refusal);
				expect(await invite("absent")).toMatchObject(refusal);
				expect(await provision("bob")).toBe(true);
				expect(await read()).toBe(false);
				expect(await alice.previewCommand?.(invitation)).toMatchObject({ ok: true });
				for (const recipient of [
					{ type: "email", email: "bob@example.test" },
					{ type: "subject", subject: { type: "service", id: "bob" } },
				] as const) {
					const command = { ...invitation, recipient, idempotencyKey: recipient.type };
					expect(await alice.previewCommand?.(command)).toMatchObject(refusal);
					expect(await alice.execute(command)).toMatchObject(refusal);
				}
				// The row stays locked, but its expiry can pass between lock and commit.
				await executor.query(
					"UPDATE identity_projection SET revision=revision+1, expires_at=clock_timestamp()+interval '1 second' WHERE tenant_id=$1 AND id='bob'",
					[tenantId],
				);
				let reachedSeal = false;
				lab.trace.hook = async (sql) => {
					if (!sql.includes("AS recipient_live")) return;
					lab.trace.hook = undefined;
					reachedSeal = true;
					await Bun.sleep(1100);
				};
				expect((await invite("expired-during-write")).ok).toBe(false);
				expect(reachedSeal).toBe(true);
				const pending = await executor.query(
					"SELECT invitation_id FROM notes_rolebook_invitation WHERE tenant_id=$1",
					[tenantId],
				);
				expect(pending.rows).toHaveLength(0);
				await executor.query(
					"UPDATE identity_projection SET revision=revision+1, expires_at=NULL WHERE tenant_id=$1 AND id='bob'",
					[tenantId],
				);
				// Commit a disable after the initial decision, just before the transaction
				// locks account eligibility. A stale decision must never issue an invite.
				for (const id of ["alice", "bob"]) {
					let disabled = false;
					lab.trace.hook = async (sql) => {
						if (!sql.includes("identity_projection") || !sql.includes("FOR SHARE")) return;
						lab.trace.hook = undefined;
						disabled = await enable(id, false);
					};
					const raced = await invite(`race-${id}`);
					expect(disabled).toBe(true);
					expect(raced.ok).toBe(false);
					await enable(id, true);
				}
				const issued = await invite("invite");
				if (!issued.ok || !issued.invitation) throw new Error(issued.code);
				const accept = {
					kind: "acceptInvitation",
					resource,
					token: issued.invitation.token,
					idempotencyKey: "accept",
				} as const;
				expect((await actor("carol").execute(accept)).ok).toBe(false);
				// Reuse Bob's exact user ID in two independent directories in the same database.
				// Neither account can consume the pending invitation or see the original resource.
				for (const scope of [
					{ provider, namespace: "other-app" },
					{ provider: provider === "clerk" ? "better-auth" : "clerk", namespace: "community" },
				] as const) {
					const other = createPostgresAccountIdentity({
						...scope,
						executor,
						table: [schema, "identity_projection"],
					});
					await withSerializableTransaction(executor, (tx) =>
						other.lifecycle.provisionInTransaction(tx, user("bob")),
					);
					const foreignStack = await createPostgresSharingStack({
						...options,
						identity: other.identity,
					});
					const context = { tenantId: other.tenantId, actor: user("bob") };
					const foreign = foreignStack.sharing.forTenant(context);
					expect((await foreign.execute(accept)).ok).toBe(false);
					expect((await foreign.authorize({ resource, action: "read" })).allowed).toBe(false);
					expect((await foreign.listAccessible(page)).resources).toEqual([]);
					expect((await sharing.forTenant(context).execute(accept)).ok).toBe(false);
				}
				await enable("bob", false);
				expect(await provision("bob")).toBe(false);
				expect(await alice.previewCommand?.(invitation)).toMatchObject(refusal);
				expect(await invite("disabled")).toMatchObject(refusal);
				const replay = await invite("invite");
				expect(replay.code).toBe("ALREADY_APPLIED");
				expect(replay).not.toHaveProperty("invitation");
				expect((await bob.execute(accept)).ok).toBe(false);
				await enable("bob", true);
				await enable("alice", false);
				expect((await bob.execute(accept)).ok).toBe(false);
				await enable("alice", true);
				expect(await bob.execute(accept)).toMatchObject({ code: "APPLIED" });
				expect((await bob.execute({ ...accept, idempotencyKey: "again" })).ok).toBe(false);
				expect(await read()).toBe(true);
				expect(await list()).toEqual(["n1"]);
				await enable("bob", false);
				expect(await read()).toBe(false);
				expect(await list()).toEqual([]);
				await enable("bob", true);
				expect(await read()).toBe(true);
				expect(
					(
						await alice.execute({
							kind: "revokeMember",
							resource,
							subject: user("bob"),
							idempotencyKey: "revoke",
						})
					).ok,
				).toBe(true);
				expect(await read()).toBe(false);
			} finally {
				await lab.close();
			}
		},
	);
}
