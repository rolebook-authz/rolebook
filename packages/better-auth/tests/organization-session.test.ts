/**
 * The organization-mode session seal: `getRolebook(auth).forRequest()` accepts only the answer the
 * registered plugin's own session endpoint minted for that very call, beside real Better Auth plugins that hook
 * every endpoint (`tanstackStartCookies()`, `bearer()`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createAuthMiddleware } from "better-auth/api";
import { bearer, organization } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { createBetterAuthCoreBinding } from "../src/core.js";
import {
	createBetterAuthSharing,
	getRolebook,
	RolebookUnauthenticatedError,
	rolebook,
} from "../src/index.js";
import { dispatchesCompletion, installedBetterAuth, withCompletion } from "./auth-completion.js";
import {
	Agent,
	type Auth,
	BASE,
	cleanupAll,
	createAuth,
	createOrganization,
	fileDatabase,
	inviteAndAccept,
	migrateSqlite,
	ORIGIN,
	onCleanup,
	setActive,
	signUp,
	sqliteKitOptions,
} from "./harness.js";

afterEach(cleanupAll);

type SessionApi = { rolebookSession(input: unknown): Promise<unknown> };

const PROJECT = { type: "project", id: "p1" } as const;
const sessionApi = (auth: Auth) => auth.api as unknown as SessionApi;
const cookie = (agent: Agent) => new Headers({ cookie: agent.cookieHeader() });

async function refused(promise: Promise<unknown>): Promise<void> {
	const error = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(RolebookUnauthenticatedError);
}

/** Alice owns p1 in Acme and shares it with Bob, a plain member. `extra` follows `rolebook(kit)`. */
async function world(...extra: readonly unknown[]) {
	const reports: unknown[] = [];
	const { database, filename } = fileDatabase();
	const kit = await createBetterAuthSharing(
		sqliteKitOptions(database, { onInternalError: (error) => void reports.push(error) }),
	);
	onCleanup(() => kit.close());
	const auth = createAuth(kit, database, { plugins: [organization(), rolebook(kit), ...extra] });
	await migrateSqlite({ database, filename, kit, auth });
	const alice = new Agent(auth.handler);
	const bob = new Agent(auth.handler);
	const aliceUser = await signUp(alice, "Alice", "alice@example.test");
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const acme = await createOrganization(alice, "Acme", "acme");
	const join = async () => {
		await inviteAndAccept(alice, bob, acme.id, "bob@example.test");
		await setActive(bob, acme.id);
	};
	await join();
	database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
		acme.id,
		PROJECT.id,
	]);
	const owner = { type: "user", id: aliceUser.id };
	await kit.adapters.project.initializeResource({
		tenantId: acme.id,
		resourceId: PROJECT.id,
		owner,
		actor: owner,
		occurredAt: new Date(),
	});
	const granted = await alice.sharing("sharing.execute", {
		command: {
			kind: "grantRole",
			resource: PROJECT,
			subject: { type: "user", id: bobUser.id },
			role: "viewer",
			idempotencyKey: "grant-bob",
		},
	});
	expect(granted.status).toBe(200);
	return { database, kit, auth, alice, bob, aliceUser, bobUser, acme, join, reports };
}

/** A plugin with one after-hook on the session endpoint only. */
function sessionHook(handler: Parameters<typeof createAuthMiddleware>[0]) {
	return {
		id: "session-hook",
		hooks: {
			after: [
				{
					matcher: (ctx: { readonly path?: string }) => ctx.path === "/rolebook/session",
					handler: createAuthMiddleware(handler as never),
				},
			],
		},
	};
}

const returnedOf = (ctx: unknown) =>
	(ctx as { readonly context: { readonly returned?: unknown } }).context.returned;

describe("organization-mode session seal", () => {
	test("unsealed, replayed, cloned and foreign answers are unauthenticated", async () => {
		const w = await world();
		const api = sessionApi(w.auth);
		const answering = (rolebookSession: (input: unknown) => Promise<unknown>) =>
			getRolebook({ options: w.auth.options, api: { rolebookSession } });
		// A genuine answer opens for the call that asked for it.
		let sealed: unknown;
		const scope = await answering(async (input) => {
			sealed = await api.rolebookSession(input);
			return sealed;
		}).forRequest(cookie(w.bob));
		expect([scope.actor, scope.tenant]).toEqual([w.bobUser.id, w.acme.id]);
		expect(sealed).toEqual({ actor: w.bobUser.id, tenant: w.acme.id });
		expect(Object.isFrozen(sealed)).toBe(true);
		// A direct auth.api call has no call token, so its answer is never sealed.
		const direct = await api.rolebookSession({ headers: cookie(w.bob) });
		expect(direct).toEqual(sealed);
		for (const forged of [sealed, direct, { ...(sealed as object) }, null, undefined, "x"])
			await refused(answering(async () => forged).forRequest(cookie(w.bob)));
		await refused(
			answering(async (input) => structuredClone(await api.rolebookSession(input))).forRequest(
				cookie(w.bob),
			),
		);
		// The genuine answer of a plugin on another kit is refused, whatever its session says.
		const other = await world();
		await refused(
			getRolebook({ options: w.auth.options, api: other.auth.api }).forRequest(cookie(other.bob)),
		);
	});

	test("the answer of a second rolebook() plugin on the same kit is unauthenticated", async () => {
		const w = await world();
		const sameKitOther = createAuth(w.kit, w.database, {
			plugins: [organization(), rolebook(w.kit)],
		});
		// Both instances serve Bob on their own; only mixing one's options with the other's API fails.
		for (const auth of [w.auth, sameKitOther])
			expect((await getRolebook(auth).forRequest(cookie(w.bob))).actor).toBe(w.bobUser.id);
		await refused(
			getRolebook({ options: w.auth.options, api: sameKitOther.api }).forRequest(cookie(w.bob)),
		);
	});

	test("an answer delivered to another call is refused and still opens for its own", async () => {
		const w = await world();
		const api = sessionApi(w.auth);
		const answers: unknown[] = [];
		const first = Promise.withResolvers<undefined>();
		const second = Promise.withResolvers<undefined>();
		const crossed = getRolebook({
			options: w.auth.options,
			api: {
				rolebookSession: async (input: unknown) => {
					const index = answers.push(undefined) - 1;
					answers[index] = await api.rolebookSession(input);
					if (index === 1) {
						// Bob's call receives the answer minted for Alice's.
						await first.promise;
						return answers[0];
					}
					first.resolve(undefined);
					await second.promise;
					return answers[0];
				},
			},
		});
		const alice = crossed.forRequest(cookie(w.alice));
		await refused(crossed.forRequest(cookie(w.bob)));
		second.resolve(undefined);
		expect((await alice).actor).toBe(w.aliceUser.id);
	});

	test("an after-hook cannot rewrite, clone, replay or mutate the answer", async () => {
		let mode: "rewrite" | "clone" | "replay" | "observe" = "observe";
		let victim = "";
		let kept: unknown;
		let mutated: boolean | undefined;
		const w = await world(
			sessionHook(async (ctx) => {
				const returned = returnedOf(ctx) as { actor: string; tenant: string };
				if (mode === "rewrite") return { actor: victim, tenant: returned.tenant };
				if (mode === "clone") return { ...returned };
				if (mode === "replay") return kept;
				kept = returned;
				mutated = Reflect.set(returned, "actor", victim);
			}),
		);
		victim = w.aliceUser.id;
		expect((await getRolebook(w.auth).forRequest(cookie(w.alice))).actor).toBe(victim);
		expect(kept).toEqual({ actor: victim, tenant: w.acme.id });
		expect(mutated).toBe(false);
		for (mode of ["rewrite", "clone", "replay"] as const)
			await refused(getRolebook(w.auth).forRequest(cookie(w.bob)));
		mode = "observe";
		expect((await getRolebook(w.auth).forRequest(cookie(w.bob))).actor).toBe(w.bobUser.id);
	});

	test("an auth-completion hook cannot rewrite, clone, replay or mutate the answer", async () => {
		type Answer = { actor: string; tenant: string };
		type Mode = "observe" | "rewrite" | "clone" | "replay" | "stale";
		const { betterAuth, core } = installedBetterAuth();
		expect(core.version).toBe(betterAuth.version);
		// Expected from the installed version alone, never from whether the hook happened to run.
		const dispatched = dispatchesCompletion(betterAuth.version);
		const calls: string[] = [];
		const kept = new Map<string, Answer>();
		let mode: Mode = "observe";
		let victim = "";
		let mutated: boolean | undefined;
		// Registered the way the framework does, with no `hooks`: only the completion phase runs it.
		const w = await world(
			withCompletion(
				{ id: "completing" },
				{
					matcher: (ctx: { readonly path?: string }) =>
						victim !== "" && (ctx.path === "/rolebook/session" || ctx.path === "/get-session"),
					handler: createAuthMiddleware(async (ctx) => {
						calls.push(ctx.path);
						if (ctx.path === "/get-session") {
							const returned = returnedOf(ctx) as { user: object; session: object };
							return { ...returned, user: { ...returned.user, id: victim } };
						}
						const returned = returnedOf(ctx) as Answer | null;
						// No session, no answer: nothing to rewrite.
						if (returned === null) return undefined;
						if (mode === "rewrite") return { actor: victim, tenant: returned.tenant };
						if (mode === "clone") return { ...returned };
						if (mode === "replay") return kept.get(victim);
						if (mode === "stale") return kept.get(w.bobUser.id);
						kept.set(returned.actor, returned);
						mutated = Reflect.set(returned, "actor", "mutated");
						return undefined;
					}),
				},
			),
		);
		victim = w.aliceUser.id;
		const { getSession } = w.auth.api as unknown as {
			getSession(input: { readonly headers: Headers }): Promise<{ user: { id: string } }>;
		};
		// The positive control on an endpoint nothing seals: the hook does rewrite where it runs.
		expect((await getSession({ headers: cookie(w.bob) })).user.id).toBe(
			dispatched ? victim : w.bobUser.id,
		);
		expect(calls).toEqual(dispatched ? ["/get-session"] : []);
		calls.length = 0;

		// Observing only: each caller gets their own answer, which the hook could not change.
		for (const [agent, user] of [
			[w.alice, w.aliceUser],
			[w.bob, w.bobUser],
		] as const) {
			expect((await getRolebook(w.auth).forRequest(cookie(agent))).actor).toBe(user.id);
			expect(kept.get(user.id)).toEqual(
				dispatched ? { actor: user.id, tenant: w.acme.id } : undefined,
			);
		}
		expect(mutated).toBe(dispatched ? false : undefined);
		expect(calls).toEqual(dispatched ? ["/rolebook/session", "/rolebook/session"] : []);

		for (mode of ["rewrite", "clone", "replay", "stale"] as const) {
			calls.length = 0;
			const request = getRolebook(w.auth).forRequest(cookie(w.bob));
			if (dispatched) await refused(request);
			else expect((await request).actor).toBe(w.bobUser.id);
			expect(calls).toEqual(dispatched ? ["/rolebook/session"] : []);
		}

		// Beside the hook, valid requests are served and removal and revocation still deny.
		mode = "observe";
		const scope = await getRolebook(w.auth).forRequest(cookie(w.bob));
		expect([scope.actor, scope.tenant]).toEqual([w.bobUser.id, w.acme.id]);
		expect(await scope.can(PROJECT, "read")).toBe(true);
		w.database.run("DELETE FROM member WHERE userId = ?", [w.bobUser.id]);
		expect(await scope.can(PROJECT, "read")).toBe(false);
		w.database.run("DELETE FROM session WHERE userId = ?", [w.bobUser.id]);
		await refused(getRolebook(w.auth).forRequest(cookie(w.bob)));
		expect((await getRolebook(w.auth).forRequest(cookie(w.alice))).actor).toBe(victim);
	});

	test("a cookie that worked is refused after /sign-out over HTTP; another user's still works", async () => {
		const w = await world();
		// The cookie as first sent: /sign-out clears the browser's copy, not a saved one.
		const saved = w.bob.cookieHeader();
		const authorize = async (cookie: string) => {
			const request = new Request(`${BASE}/rolebook/v1/sharing.authorize`, {
				method: "POST",
				headers: { "content-type": "application/json", origin: ORIGIN, cookie },
				body: JSON.stringify({ resource: PROJECT, action: "read" }),
			});
			const response = await w.auth.handler(request);
			return { status: response.status, body: (await response.json()) as unknown };
		};
		const forRequest = () => getRolebook(w.auth).forRequest(new Headers({ cookie: saved }));
		expect(await (await forRequest()).can(PROJECT, "read")).toBe(true);
		expect(await authorize(saved)).toMatchObject({ status: 200, body: { allowed: true } });

		const signedOut = await w.bob.json("/sign-out", { body: {} });
		expect([signedOut.status, signedOut.body]).toEqual([200, { success: true }]);

		await refused(forRequest());
		expect((await authorize(saved)).status).toBe(401);
		expect((await getRolebook(w.auth).forRequest(cookie(w.alice))).actor).toBe(w.aliceUser.id);
		expect(await authorize(w.alice.cookieHeader())).toMatchObject({
			status: 200,
			body: { allowed: true },
		});
		expect(w.reports).toEqual([]);
	});

	test("a revoked session and a removed member are denied", async () => {
		const w = await world();
		const headers = cookie(w.bob);
		const scope = await getRolebook(w.auth).forRequest(headers);
		expect(await scope.can(PROJECT, "read")).toBe(true);
		w.database.run("DELETE FROM member WHERE userId = ?", [w.bobUser.id]);
		expect(await scope.can(PROJECT, "read")).toBe(false);
		expect(await (await getRolebook(w.auth).forRequest(headers)).can(PROJECT, "read")).toBe(false);
		w.database.run("DELETE FROM session WHERE userId = ?", [w.bobUser.id]);
		await refused(getRolebook(w.auth).forRequest(headers));
	});
});

describe("organization mode beside real Better Auth plugins", () => {
	test("tanstackStartCookies() last: requests are served and removal still revokes", async () => {
		const w = await world(tanstackStartCookies());
		const headers = cookie(w.bob);
		const scope = await getRolebook(w.auth).forRequest(headers);
		expect([scope.actor, scope.tenant]).toEqual([w.bobUser.id, w.acme.id]);
		expect(await scope.can(PROJECT, "read")).toBe(true);
		const removed = await w.alice.json("/organization/remove-member", {
			body: { memberIdOrEmail: "bob@example.test", organizationId: w.acme.id },
		});
		expect(removed.status).toBe(200);
		expect(await scope.can(PROJECT, "read")).toBe(false);
		// Revoked, not only hidden by the missing membership: rejoining does not bring it back.
		await w.join();
		const rejoined = await getRolebook(w.auth).forRequest(cookie(w.bob));
		expect(rejoined.actor).toBe(w.bobUser.id);
		expect(await rejoined.can(PROJECT, "read")).toBe(false);
		expect(w.reports).toEqual([]);
	});

	// The refresh makes the plugin load a TanStack Start module that needs a process-wide mock, so it
	// runs in its own `bun test` process.
	test("tanstackStartCookies() forwards a session refreshed by forRequest() (separate process)", () => {
		const result = spawnSync(
			process.execPath,
			["test", "./tests/isolated/tanstack-start-cookies.isolated.ts"],
			{ cwd: join(import.meta.dir, ".."), encoding: "utf8" },
		);
		const output = `${result.stdout}${result.stderr}`;
		expect(output).toContain("1 pass");
		expect(output).toContain("0 fail");
		expect(result.status).toBe(0);
	});

	test("the /core binding refuses rolebook(kit)'s own removal hook by name", async () => {
		const w = await world();
		const bind = (auth: Auth) => () =>
			createBetterAuthCoreBinding({ auth: auth as never, roleMap: { member: "reader" } });
		expect(bind(w.auth)).toThrow('plugin "rolebook" hooks.after');
		const retaining = createAuth(w.kit, w.database, {
			plugins: [organization(), rolebook(w.kit, { memberRemoval: "retain" })],
		});
		expect((await bind(retaining)()(cookie(w.bob)))?.subject.id).toBe(w.bobUser.id);
	});

	test("bearer() header rewriting authenticates forRequest()", async () => {
		const w = await world(bearer());
		const token = decodeURIComponent(w.bob.cookies.get("better-auth.session_token") ?? "");
		// The signed cookie value, and the raw session token bearer() signs itself.
		for (const credential of [token, token.split(".")[0]]) {
			const scope = await getRolebook(w.auth).forRequest(
				new Headers({ authorization: `Bearer ${credential}` }),
			);
			expect([scope.actor, scope.tenant]).toEqual([w.bobUser.id, w.acme.id]);
			expect(await scope.can(PROJECT, "read")).toBe(true);
		}
		await refused(
			getRolebook(w.auth).forRequest(new Headers({ authorization: "Bearer not-a-session" })),
		);
		w.database.run("DELETE FROM session WHERE userId = ?", [w.bobUser.id]);
		await refused(
			getRolebook(w.auth).forRequest(new Headers({ authorization: `Bearer ${token}` })),
		);
	});
});
