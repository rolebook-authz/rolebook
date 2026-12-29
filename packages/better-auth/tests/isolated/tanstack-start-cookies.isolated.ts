import { afterEach, expect, mock, test } from "bun:test";
import { organization } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { createBetterAuthSharing, getRolebook, rolebook } from "../../src/index.js";
import {
	Agent,
	cleanupAll,
	createAuth,
	createOrganization,
	fileDatabase,
	migrateSqlite,
	onCleanup,
	setActive,
	signUp,
	sqliteKitOptions,
} from "../harness.js";

// Run only by tests/organization-session.test.ts, in its own `bun test` process, so this mock of
// TanStack Start's server module is invisible to every other test. The file name does not match
// Bun's test patterns, so `bun test tests` never loads it in the shared process.

afterEach(cleanupAll);

const set: string[] = [];
// The framework module the plugin loads when an answer sets a cookie (not installed here).
await mock.module("@tanstack/react-start/server", () => ({
	setCookie: (name: string) => void set.push(name),
}));

test("tanstackStartCookies() forwards a session refreshed by forRequest()", async () => {
	const { database, filename } = fileDatabase();
	const kit = await createBetterAuthSharing(sqliteKitOptions(database));
	onCleanup(() => kit.close());
	const auth = createAuth(kit, database, {
		plugins: [organization(), rolebook(kit), tanstackStartCookies()],
	});
	await migrateSqlite({ database, filename, kit, auth });
	const bob = new Agent(auth.handler);
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const acme = await createOrganization(bob, "Acme", "acme");
	await setActive(bob, acme.id);
	const headers = new Headers({ cookie: bob.cookieHeader() });
	expect((await getRolebook(auth).forRequest(headers)).actor).toBe(bobUser.id);
	expect(set).toEqual([]);
	// Older than Better Auth's default updateAge (a day), so the read refreshes it.
	const soon = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
	database.run("UPDATE session SET expiresAt = ? WHERE userId = ?", [soon, bobUser.id]);
	expect((await getRolebook(auth).forRequest(headers)).actor).toBe(bobUser.id);
	expect(set).toContain("better-auth.session_token");
});
