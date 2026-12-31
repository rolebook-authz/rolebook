import { afterAll, describe, expect, test } from "bun:test";
import { SharingHttpError } from "@rolebook/client";
import { createAuthClient } from "better-auth/client";
import {
	adminClient,
	multiSessionClient,
	organizationClient,
	twoFactorClient,
} from "better-auth/client/plugins";
import { admin, multiSession, organization, twoFactor } from "better-auth/plugins";
import { createScopeController, rolebookClient } from "../src/client/index.js";
import { fetchScope, type BetterAuthFetch } from "../src/client/transport.js";
import { createBetterAuthSharing, rolebook } from "../src/index.js";
import { createBrowser, withoutGlobalFetch } from "./browser.js";
import {
	cleanupAll,
	createAuth,
	fileDatabase,
	onCleanup,
	PROJECT_TABLE_SQLITE,
	sqliteKitOptions,
} from "./harness.js";

afterAll(cleanupAll);

const CUSTOM_ORIGIN = "https://auth.example.test";
const CUSTOM_BASE = `${CUSTOM_ORIGIN}/custom/auth`;

async function customDeployment() {
	const { database } = fileDatabase();
	const kit = await createBetterAuthSharing(sqliteKitOptions(database));
	onCleanup(() => kit.close());
	const auth = createAuth(kit, database, {
		baseURL: CUSTOM_BASE,
		trustedOrigins: [CUSTOM_ORIGIN],
	});
	await (await auth.$context).runMigrations();
	database.exec(PROJECT_TABLE_SQLITE);
	await kit.migrations.apply();
	const browser = createBrowser(auth.handler, CUSTOM_ORIGIN);
	const client = createAuthClient({
		baseURL: CUSTOM_BASE,
		fetchOptions: { customFetchImpl: browser.fetch },
		plugins: [organizationClient(), rolebookClient()],
	});
	return { database, kit, auth, browser, client };
}

async function signedInWithOrganization(d: Awaited<ReturnType<typeof customDeployment>>) {
	const signed = await d.client.signUp.email({
		email: "alice@example.test",
		password: "correct-horse-battery-staple",
		name: "Alice",
	});
	if (signed.error) throw new Error(JSON.stringify(signed.error));
	const created = await d.client.organization.create({ name: "Acme", slug: "acme" });
	if (created.error) throw new Error(JSON.stringify(created.error));
	return { userId: signed.data.user.id, organizationId: created.data.id };
}

describe("scope transport", () => {
	test("cancelling or timing out a scope read aborts its transport", async () => {
		const transport: BetterAuthFetch = (_path, { signal }) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
		const source = new AbortController();
		const read = fetchScope(transport, source.signal);
		source.abort();
		expect(await read).toEqual({ kind: "unavailable", code: "NETWORK" });
		expect(await fetchScope(transport, undefined, 1)).toEqual({
			kind: "unavailable",
			code: "NETWORK",
		});
	});

	for (const cause of ["timeout", "abort"] as const) {
		test(`a scope ${cause} settles even when customFetchImpl ignores its signal`, async () => {
			for (const late of ["response", "rejection"]) {
				const source = new AbortController();
				const started = Promise.withResolvers<AbortSignal>();
				const pending = Promise.withResolvers<Response>();
				const client = createAuthClient({
					baseURL: CUSTOM_BASE,
					fetchOptions: {
						customFetchImpl: (_input, init) => {
							if (!init?.signal) throw new Error("missing signal");
							started.resolve(init.signal);
							return pending.promise;
						},
					},
					plugins: [rolebookClient()],
				});
				const read =
					cause === "timeout"
						? fetchScope(client.$fetch as BetterAuthFetch, undefined, 10)
						: client.rolebook.fetchScope(source.signal);
				const signal = await started.promise;
				if (cause === "abort") source.abort();
				expect(await read).toEqual({ kind: "unavailable", code: "NETWORK" });
				expect(signal.aborted).toBe(true);
				if (late === "response")
					pending.resolve(Response.json({ status: "no_active_organization" }));
				else pending.reject(new Error("late rejection"));
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(await read).toEqual({ kind: "unavailable", code: "NETWORK" });
			}
		});
	}

	test("reads the scope through Better Auth's configured fetch and custom base URL, never globalThis.fetch", async () => {
		const d = await customDeployment();
		const ids = await signedInWithOrganization(d);
		const before = d.browser.requests.length;
		const { result: read, calls } = await withoutGlobalFetch(() => d.client.rolebook.fetchScope());
		expect(calls).toBe(0);
		expect(read).toEqual({
			kind: "ready",
			scope: { actor: ids.userId, tenant: ids.organizationId, policy: "static:4.0.0" },
			sharingBase: `${CUSTOM_BASE}/rolebook`,
		});
		const scopeRequest = d.browser.requests[before];
		expect(scopeRequest?.url).toBe(`${CUSTOM_BASE}/rolebook/scope`);
		expect(scopeRequest?.method).toBe("GET");
		expect(scopeRequest?.headers.has("x-rolebook-actor")).toBe(false);
		expect(scopeRequest?.headers.has("x-rolebook-tenant")).toBe(false);
		if (read.kind !== "ready") throw new Error("not ready");
		// The Sharing client posts the existing wire to the same base, with the refusal headers only.
		const sharing = d.client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {});
		const { result: permissions, calls: sharingCalls } = await withoutGlobalFetch(() =>
			sharing.permissions({ resource: { type: "project", id: "missing" } }),
		);
		expect(sharingCalls).toBe(0);
		expect(permissions).toMatchObject({ ok: false, code: "NOT_FOUND_OR_DENIED" });
		const posted = d.browser.requests.at(-1);
		expect(posted?.url).toBe(`${CUSTOM_BASE}/rolebook/v1/sharing.permissions`);
		expect(posted?.method).toBe("POST");
		expect(posted?.headers.get("x-rolebook-actor")).toBe(ids.userId);
		expect(posted?.headers.get("x-rolebook-tenant")).toBe(ids.organizationId);
		expect(JSON.parse(posted?.body ?? "{}")).toEqual({
			resource: { type: "project", id: "missing" },
		});
	});

	test("classifies signed-out, no active organization, malformed and failing scope answers", async () => {
		const d = await customDeployment();
		expect(await d.client.rolebook.fetchScope()).toEqual({ kind: "signed_out" });
		await d.client.signUp.email({
			email: "bob@example.test",
			password: "correct-horse-battery-staple",
			name: "Bob",
		});
		expect(await d.client.rolebook.fetchScope()).toEqual({ kind: "no_active_organization" });
		const json = (body: unknown, status = 200) =>
			new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json" },
			});
		const malformed = [
			{ status: "ready", scope: { actor: "a", tenant: "t", policy: "p" }, extra: 1 },
			{ status: "ready", scope: { actor: "", tenant: "t", policy: "p" } },
			{ status: "ready", scope: { actor: "a", tenant: "t".repeat(129), policy: "p" } },
			{ status: "ready", scope: { actor: "a", tenant: "t", policy: "p", context: "x" } },
			{ status: "ready", scope: { actor: 1, tenant: "t", policy: "p" } },
			{ status: "no_active_organization", scope: null },
			[],
			"ready",
		];
		for (const body of malformed) {
			d.browser.intercept((request) =>
				request.url.endsWith("/rolebook/scope") ? json(body) : undefined,
			);
			expect(await d.client.rolebook.fetchScope()).toEqual({
				kind: "unavailable",
				code: "UNEXPECTED_RESPONSE",
			});
		}
		d.browser.intercept(() =>
			json({ error: { code: "INTERNAL", message: "Internal error" } }, 500),
		);
		expect(await d.client.rolebook.fetchScope()).toEqual({ kind: "unavailable", code: "INTERNAL" });
		d.browser.intercept(() => new Response("bad gateway", { status: 502 }));
		expect(await d.client.rolebook.fetchScope()).toEqual({ kind: "unavailable", code: "HTTP_502" });
		d.browser.intercept(() => {
			throw new TypeError("network down");
		});
		expect(await d.client.rolebook.fetchScope()).toEqual({ kind: "unavailable", code: "NETWORK" });
		d.browser.intercept(undefined);
	});

	test("the transport forwards both description reads; the released host's empty 404 stays typed", async () => {
		const d = await customDeployment();
		const ids = await signedInWithOrganization(d);
		d.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
			ids.organizationId,
			"p1",
		]);
		const owner = { type: "user", id: ids.userId };
		await d.kit.adapters.project.initializeResource({
			tenantId: ids.organizationId,
			resourceId: "p1",
			owner,
			actor: owner,
			occurredAt: new Date(),
		});
		const read = await d.client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error("not ready");
		const sharing = d.client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {});
		expect(typeof sharing.describeAccessDetails).toBe("function");
		expect(typeof sharing.describeInheritedAccess).toBe("function");
		const project = { type: "project", id: "p1" } as const;
		const details = await sharing.describeAccessDetails({ resource: project });
		expect(details).toMatchObject({
			ok: true,
			code: "DESCRIBED",
			access: { direct: { resource: project }, inherited: [] },
		});
		const inherited = await sharing.describeInheritedAccess({ resource: project });
		expect(inherited).toMatchObject({ ok: true, access: { inherited: [] } });
		// A released host predating the details endpoint answers unknown routes with an empty
		// 404; the transport surfaces it as the typed UNEXPECTED_RESPONSE the kit falls back on.
		d.browser.intercept((request) =>
			request.url.endsWith("/sharing.describeAccessDetails")
				? new Response(null, { status: 404 })
				: undefined,
		);
		let caught: unknown;
		try {
			await sharing.describeAccessDetails({ resource: project });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SharingHttpError);
		expect((caught as SharingHttpError).status).toBe(404);
		expect((caught as SharingHttpError).code).toBe("UNEXPECTED_RESPONSE");
		d.browser.intercept(undefined);
	});

	test("a Sharing 401 notifies the scope controller and is rethrown unchanged", async () => {
		const d = await customDeployment();
		await signedInWithOrganization(d);
		const read = await d.client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error("not ready");
		let notified = 0;
		const sharing = d.client.rolebook.sharingClientFor(
			{ ...read.scope, tenant: "some-other-organization" },
			read.sharingBase,
			() => {
				notified += 1;
			},
		);
		let caught: unknown;
		try {
			await sharing.authorize({ resource: { type: "project", id: "p" }, action: "read" } as never);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SharingHttpError);
		expect((caught as SharingHttpError).status).toBe(401);
		expect((caught as SharingHttpError).code).toBe("UNAUTHENTICATED");
		expect(notified).toBe(1);
	});

	test("organization switches through this auth client re-read every registered controller's scope", async () => {
		const d = await customDeployment();
		const ids = await signedInWithOrganization(d);
		const second = await d.client.organization.create({ name: "Bobco", slug: "bobco" });
		if (second.error) throw new Error(JSON.stringify(second.error));
		const seen: string[] = [];
		const controller = createScopeController({ rolebook: d.client.rolebook, env: {} });
		controller.subscribe(() => {
			const state = controller.getSnapshot();
			seen.push(state.status === "ready" ? `ready:${state.server.tenant}` : state.status);
		});
		controller.start();
		await Bun.sleep(50);
		expect(seen.at(-1)).toBe(`ready:${second.data.id}`);
		seen.length = 0;
		await d.client.organization.setActive({ organizationId: ids.organizationId });
		await Bun.sleep(50);
		expect(seen[0]).toBe("verifying");
		expect(seen.at(-1)).toBe(`ready:${ids.organizationId}`);
		controller.stop();
		seen.length = 0;
		await d.client.organization.setActive({ organizationId: second.data.id });
		await Bun.sleep(50);
		expect(seen).toEqual([]);
	});

	describe("identity changes through Better Auth's client plugins", () => {
		const PASSWORD = "correct-horse-battery-staple";

		async function pluginDeployment() {
			const { database } = fileDatabase();
			const kit = await createBetterAuthSharing(sqliteKitOptions(database));
			onCleanup(() => kit.close());
			const auth = createAuth(kit, database, {
				baseURL: CUSTOM_BASE,
				trustedOrigins: [CUSTOM_ORIGIN],
				plugins: [
					organization(),
					admin(),
					twoFactor({ skipVerificationOnEnable: true }),
					multiSession(),
					rolebook(kit),
				],
			});
			await (await auth.$context).runMigrations();
			database.exec(PROJECT_TABLE_SQLITE);
			await kit.migrations.apply();
			const browser = createBrowser(auth.handler, CUSTOM_ORIGIN);
			const client = createAuthClient({
				baseURL: CUSTOM_BASE,
				fetchOptions: { customFetchImpl: browser.fetch },
				plugins: [
					organizationClient(),
					adminClient(),
					twoFactorClient(),
					multiSessionClient(),
					rolebookClient(),
				],
			});
			const signUp = async (name: string) => {
				const { data, error } = await client.signUp.email({
					email: `${name}@example.test`,
					password: PASSWORD,
					name,
				});
				if (error) throw new Error(JSON.stringify(error));
				return data.user.id;
			};
			const controller = createScopeController({ rolebook: client.rolebook, env: {} });
			onCleanup(() => controller.stop());
			const settled = async (expected: string) => {
				const shown = () => {
					const state = controller.getSnapshot();
					return state.status === "ready" ? `ready:${state.server.actor}` : state.status;
				};
				for (let waited = 0; waited < 2_000 && shown() !== expected; waited += 10)
					await Bun.sleep(10);
				expect(shown()).toBe(expected);
			};
			/** Exactly `expected` scope reads so far, and none that follows on its own. */
			const reads = async (expected: number) => {
				await Bun.sleep(100);
				expect(browser.count("/rolebook/scope")).toBe(expected);
			};
			return { browser, client, database, signUp, controller, settled, reads };
		}

		test("a backup code that completes a two-factor sign-in shows the signed-in scope", async () => {
			const d = await pluginDeployment();
			const userId = await d.signUp("alice");
			await d.client.organization.create({ name: "Acme", slug: "acme" });
			const enabled = await d.client.twoFactor.enable({ password: PASSWORD });
			const code = (enabled.data as { readonly backupCodes: readonly string[] }).backupCodes[0];
			d.controller.start();
			await d.settled(`ready:${userId}`);
			await d.client.signOut();
			await d.settled("signed_out");
			const signIn = await d.client.signIn.email({
				email: "alice@example.test",
				password: PASSWORD,
			});
			expect(signIn.data).toMatchObject({ twoFactorRedirect: true });
			// The password alone is no session: its own re-read still answers signed out.
			await Bun.sleep(50);
			await d.settled("signed_out");
			const verified = await d.client.twoFactor.verifyBackupCode({ code: code as string });
			expect(verified.error).toBeNull();
			// A new session has no active organization yet; it is no longer a signed-out one.
			await d.settled("no_active_organization");
		});

		test("impersonating a user and stopping replace the previous identity's scope", async () => {
			const d = await pluginDeployment();
			const rootId = await d.signUp("root");
			d.database.run("UPDATE user SET role = 'admin' WHERE id = ?", [rootId]);
			await d.client.organization.create({ name: "Root", slug: "root" });
			await d.client.signOut();
			const bobId = await d.signUp("bob");
			await d.client.signOut();
			await d.client.signIn.email({ email: "root@example.test", password: PASSWORD });
			const organizations = await d.client.organization.list();
			await d.client.organization.setActive({
				organizationId: organizations.data?.[0]?.id as string,
			});
			d.controller.start();
			await d.settled(`ready:${rootId}`);
			const impersonated = await d.client.admin.impersonateUser({ userId: bobId });
			expect(impersonated.error).toBeNull();
			// Bob has no active organization: root's view must not stay.
			await d.settled("no_active_organization");
			const stopped = await d.client.admin.stopImpersonating();
			expect(stopped.error).toBeNull();
			await d.settled(`ready:${rootId}`);
		});

		test("revoking the current device session shows the session Better Auth falls back to, then none", async () => {
			const d = await pluginDeployment();
			const aliceId = await d.signUp("alice");
			await d.client.organization.create({ name: "Acme", slug: "acme" });
			await d.signUp("bob");
			d.controller.start();
			await d.settled("no_active_organization");
			const before = d.browser.count("/rolebook/scope");
			const revokeCurrent = async () => {
				const current = await d.client.getSession();
				const sessionToken = current.data?.session.token as string;
				expect((await d.client.multiSession.revoke({ sessionToken })).error).toBeNull();
			};
			await revokeCurrent();
			await d.settled(`ready:${aliceId}`);
			await d.reads(before + 1);
			await revokeCurrent();
			await d.settled("signed_out");
			await d.reads(before + 2);
		});

		// `@better-auth/passkey` needs a browser authenticator, so its two session-creating routes are
		// answered here as its server does: a success that sets the session cookie.
		for (const route of ["/passkey/verify-authentication", "/passkey/verify-registration"])
			test(`${route} shows the signed-in scope, and a failed one reads nothing`, async () => {
				const d = await pluginDeployment();
				const userId = await d.signUp("alice");
				await d.client.organization.create({ name: "Acme", slug: "acme" });
				const session = [...d.browser.cookies];
				d.browser.cookies.clear();
				d.controller.start();
				await d.settled("signed_out");
				const before = d.browser.count("/rolebook/scope");
				let status = 401;
				d.browser.intercept((request) => {
					if (!request.url.endsWith(route)) return undefined;
					if (status === 200)
						for (const [name, value] of session) d.browser.cookies.set(name, value);
					return Response.json({}, { status });
				});
				const verify = () => d.client.$fetch(route, { method: "POST", body: { response: {} } });
				expect((await verify()).error).toMatchObject({ status: 401 });
				await d.reads(before);
				status = 200;
				expect((await verify()).error).toBeNull();
				await d.settled(`ready:${userId}`);
				await d.reads(before + 1);
			});
	});
});
