/**
 * `@rolebook/sharing-better-auth` over the rows a real Better Auth writes. That package imports only
 * Better Auth's types, so its own suite runs on fixtures; this one runs in every compatibility lane.
 * The reader is the documented one: Better Auth's own `member` and `user` tables, both IDs in the
 * membership query.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
	BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
	type BetterAuthDirectoryReader,
	type BetterAuthMemberRecord,
	createBetterAuthIdentityAdapter,
	createBetterAuthMemberRemovedHandler,
} from "@rolebook/sharing-better-auth";
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import {
	Agent,
	BASE,
	cleanupAll,
	createOrganization,
	fileDatabase,
	inviteAndAccept,
	ORIGIN,
	SECRET,
	setActive,
	signUp,
} from "./harness.js";

afterEach(cleanupAll);

const user = (id: string) => ({ type: "user", id });

function directoryOver(database: Database): BetterAuthDirectoryReader {
	return {
		async getOrganizationMember({ organizationId, userId }) {
			const rows = database
				.query<BetterAuthMemberRecord, [string, string]>(
					'SELECT id, "organizationId", "userId", role FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
				)
				.all(organizationId, userId);
			return rows.length === 1 ? rows[0] : undefined;
		},
		async getUser({ userId }) {
			const row = database
				.query<{ id: string; email: string; emailVerified: number }, [string]>(
					'SELECT id, email, "emailVerified" FROM "user" WHERE id = ?',
				)
				.get(userId);
			return row === null ? undefined : { ...row, emailVerified: row.emailVerified === 1 };
		},
	};
}

/** Alice owns Acme, where Bob is a member; Carol owns Globex. No Rolebook plugin is registered. */
async function world() {
	const { database } = fileDatabase();
	const removed: unknown[] = [];
	const onRemoved = createBetterAuthMemberRemovedHandler({
		onMemberRemoved: (event) => void removed.push(event),
	});
	const auth = betterAuth({
		baseURL: BASE,
		secret: SECRET,
		logger: { disabled: true },
		database,
		emailAndPassword: { enabled: true },
		trustedOrigins: [ORIGIN],
		rateLimit: { enabled: false },
		plugins: [organization({ organizationHooks: { afterRemoveMember: onRemoved } })],
	});
	await (await auth.$context).runMigrations();
	const [alice, bob, carol] = [0, 1, 2].map(() => new Agent(auth.handler)) as [Agent, Agent, Agent];
	await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const carolUser = await signUp(carol, "Carol", "carol@example.test");
	const acme = await createOrganization(alice, "Acme", "acme");
	const globex = await createOrganization(carol, "Globex", "globex");
	await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
	const identity = createBetterAuthIdentityAdapter({
		directory: directoryOver(database),
		mapWorkspaceAssignments: ({ tenantId, subject, member }) =>
			member.role.split(",").includes("admin")
				? [
						{
							subject,
							role: "workspace_admin",
							scope: { resource: { type: "workspace", id: tenantId }, appliesTo: "descendants" },
						},
					]
				: [],
	});
	const resolve = (tenantId: string, id: string) =>
		identity.resolvePrincipal({ tenantId, subject: user(id) });
	return { database, removed, alice, bob, carol, bobUser, carolUser, acme, globex, resolve };
}

describe("the standalone sharing bridge over real Better Auth rows", () => {
	test("an active Acme session does not make Bob a Globex member", async () => {
		const w = await world();
		const bob = await w.resolve(w.acme.id, w.bobUser.id);
		expect(bob).toMatchObject({
			eligible: true,
			subject: user(w.bobUser.id),
			assignments: [],
			attributes: { email: "bob@example.test", emailVerified: false, workspaceRole: "member" },
		});
		await setActive(w.bob, w.acme.id);
		expect((await w.resolve(w.globex.id, w.bobUser.id)).eligible).toBe(false);
		expect((await w.resolve(w.acme.id, w.carolUser.id)).eligible).toBe(false);
		expect((await w.resolve(w.globex.id, w.carolUser.id)).eligible).toBe(true);
		expect((await w.resolve(w.acme.id, "nobody")).eligible).toBe(false);
	});

	test("the next read sees a role change and a removal made through Better Auth", async () => {
		const w = await world();
		// The same user has two rows. Only the Acme membership changes.
		await inviteAndAccept(w.carol, w.bob, w.globex.id, "bob@example.test");
		await setActive(w.bob, w.globex.id);
		const memberId = w.database
			.query<{ id: string }, [string, string]>(
				'SELECT id FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
			)
			.get(w.acme.id, w.bobUser.id)?.id;
		if (!memberId) throw new Error("Missing membership for Bob in Acme");
		const changed = await w.alice.json("/organization/update-member-role", {
			body: { memberId, role: ["admin", "member"], organizationId: w.acme.id },
		});
		expect(changed.status).toBe(200);
		const admin = await w.resolve(w.acme.id, w.bobUser.id);
		expect(admin.attributes).toMatchObject({ workspaceRole: "admin,member" });
		expect(admin.assignments).toEqual([
			{
				subject: user(w.bobUser.id),
				role: "workspace_admin",
				scope: { resource: { type: "workspace", id: w.acme.id }, appliesTo: "descendants" },
			},
		]);
		expect(admin.authorizationFacts).toEqual([
			{
				type: BETTER_AUTH_WORKSPACE_MEMBER_AUTHORIZATION_FACT,
				tenantId: w.acme.id,
				subject: user(w.bobUser.id),
				values: { memberId, role: "admin,member" },
			},
		]);

		const other = await w.resolve(w.globex.id, w.bobUser.id);
		expect(other).toMatchObject({
			eligible: true,
			attributes: { workspaceRole: "member" },
			assignments: [],
		});

		const removal = await w.alice.json("/organization/remove-member", {
			body: { memberIdOrEmail: memberId, organizationId: w.acme.id },
		});
		expect(removal.status).toBe(200);
		expect(w.removed).toEqual([{ organizationId: w.acme.id, userId: w.bobUser.id }]);
		const gone = await w.resolve(w.acme.id, w.bobUser.id);
		expect([gone.eligible, gone.assignments]).toEqual([false, []]);
		expect(await w.resolve(w.globex.id, w.bobUser.id)).toEqual(other);
	});
});
