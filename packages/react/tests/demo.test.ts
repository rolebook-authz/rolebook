import { describe, expect, test } from "bun:test";
import { createSharingClient } from "@rolebook/client";
import { createDemoServer, EXPECTED_SESSION_HEADER } from "../example/server.js";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import { createIntentRegistry } from "../src/core/intents.js";
import { createSharingMutationRunner } from "../src/core/mutations.js";

const BASE = "http://127.0.0.1:4593";
const roadmap = { type: "project", id: "roadmap" };

async function signIn(
	serve: (request: Request) => Promise<Response>,
	tenantId: string,
	userId: string,
): Promise<string> {
	const response = await serve(
		new Request(`${BASE}/demo/session`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ tenantId, userId }),
		}),
	);
	return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

/**
 * A real `@rolebook/client` signed in to the demo as `tenant.user` through its session cookie, and
 * asserting that session on every request as the demo app does (`assert` overrides the assertion).
 */
async function signedIn(
	serve: (request: Request) => Promise<Response>,
	tenantId: string,
	userId: string,
	assert: string | null = `${tenantId}.${userId}`,
) {
	const response = await serve(
		new Request(`${BASE}/demo/session`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ tenantId, userId }),
		}),
	);
	const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
	return createSharingClient({
		baseUrl: `${BASE}/api/sharing`,
		fetch: (input, init) => {
			const headers = new Headers(init.headers);
			headers.set("cookie", cookie);
			if (assert !== null) headers.set(EXPECTED_SESSION_HEADER, assert);
			return serve(new Request(input, { ...init, headers }));
		},
	});
}

describe("executable demo server", () => {
	test("the session cookie is the only identity, and answers differ per actor and tenant", async () => {
		const serve = createDemoServer("");
		const owner = await signedIn(serve, "acme", "olivia");
		const permissions = await owner.permissions({ resource: roadmap });
		expect(permissions.ok && permissions.permissions.allowed.transfer_ownership).toBe(true);
		const editor = await signedIn(serve, "acme", "eden");
		expect((await editor.describeAccess({ resource: roadmap })).ok).toBe(false);
		const manager = await signedIn(serve, "acme", "mateo");
		const managed = await manager.permissions({ resource: roadmap });
		expect(managed.ok && managed.permissions.allowed.manage_members).toBe(true);
		expect(managed.ok && managed.permissions.allowed.transfer_ownership).toBe(false);
		const otherTenant = await signedIn(serve, "globex", "olivia");
		expect((await otherTenant.describeAccess({ resource: roadmap })).ok).toBe(false);
		const anonymous = createSharingClient({
			baseUrl: `${BASE}/api/sharing`,
			fetch: (input, init) => serve(new Request(input, init)),
		});
		await expect(anonymous.permissions({ resource: roadmap })).rejects.toMatchObject({
			code: "UNAUTHENTICATED",
		});
	});

	test("a lost response is applied server-side, unknown in the kit, and replayed by an explicit retry", async () => {
		const serve = createDemoServer("");
		const owner = await signedIn(serve, "acme", "olivia");
		const runner = createSharingMutationRunner({
			client: owner,
			registry: createIntentRegistry({
				store: createMemoryIntentStore(),
				retryWindow: { serverRetentionMs: 86_400_000 },
			}),
		});
		await serve(new Request(`${BASE}/demo/fault`, { method: "POST" }));
		const scope = { actor: "user:olivia", tenant: "acme", policy: "demo" };
		const change = {
			kind: "changeRole",
			resource: roadmap,
			subject: { type: "user", id: "vik" },
			role: "editor",
		} as const;
		const first = await runner.submit(scope, change);
		expect(first).toMatchObject({ status: "unknown", code: "UNEXPECTED_RESPONSE" });
		const described = await owner.describeAccess({ resource: roadmap });
		expect(described.ok && described.access.members.find((m) => m.subject.id === "vik")?.role).toBe(
			"editor",
		);
		expect(await runner.submit(scope, change)).toMatchObject({
			status: "blocked",
			reason: "UNRESOLVED_INTENT",
		});
		if (first.status !== "unknown") return;
		expect(await runner.retry(scope, roadmap, first.intentId)).toMatchObject({
			status: "applied",
			code: "ALREADY_APPLIED",
		});
		const stats = (await (await serve(new Request(`${BASE}/demo/stats`))).json()) as {
			executes: number;
		};
		expect(stats.executes).toBe(2);
	});

	test("the browser bundle builds and carries no server, sharing or node code", async () => {
		const built = await Bun.build({
			entrypoints: [new URL("../example/app.tsx", import.meta.url).pathname],
			target: "browser",
		});
		expect(built.success).toBe(true);
		const text = await (built.outputs[0] as Blob).text();
		expect(text).not.toContain('from "node:');
		expect(text).not.toContain("createSharingHandler");
		expect(text).not.toContain("createMemorySharingAdapter");
	});
});

describe("G3: the demo binds each Sharing request to the session its page shows", () => {
	test("a missing, malformed or different assertion fails closed before any operation", async () => {
		const serve = createDemoServer("");
		const stats = async () =>
			(await (await serve(new Request(`${BASE}/demo/stats`))).json()) as {
				executes: number;
				refusedAssertions: number;
			};
		const change = {
			kind: "changeRole",
			resource: roadmap,
			subject: { type: "user", id: "vik" },
			role: "editor",
			idempotencyKey: "g3-key",
		} as const;
		for (const assertion of [
			null,
			"",
			"acme",
			"acme.olivia.extra",
			"ACME.OLIVIA",
			"acme.mateo",
			"globex.olivia",
		]) {
			const client = await signedIn(serve, "acme", "olivia", assertion);
			await expect(client.execute(change)).rejects.toMatchObject({
				status: 401,
				code: "UNAUTHENTICATED",
			});
			await expect(client.describeAccess({ resource: roadmap })).rejects.toMatchObject({
				code: "UNAUTHENTICATED",
			});
		}
		expect(await stats()).toEqual({ executes: 0, refusedAssertions: 14 });
		const owner = await signedIn(serve, "acme", "olivia");
		const described = await owner.describeAccess({ resource: roadmap });
		expect(described.ok && described.access.members.find((m) => m.subject.id === "vik")?.role).toBe(
			"viewer",
		);
		expect((await owner.execute(change)).ok).toBe(true);
		expect((await stats()).executes).toBe(1);
	});

	test("a request asserting the old session under a newer cookie is refused", async () => {
		const serve = createDemoServer("");
		// The page still shows Olivia; another tab switched the shared cookie to Mateo.
		await signIn(serve, "acme", "olivia");
		const mateoCookie = await signIn(serve, "acme", "mateo");
		const response = await serve(
			new Request(`${BASE}/api/sharing/v1/sharing.permissions`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: mateoCookie,
					[EXPECTED_SESSION_HEADER]: "acme.olivia",
				},
				body: JSON.stringify({ resource: roadmap }),
			}),
		);
		expect(response.status).toBe(401);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
			"UNAUTHENTICATED",
		);
	});
});

describe("G4: the demo stores only a keyed digest of each invitation secret", () => {
	test("the issued secret is accepted, and appears in no stored row", async () => {
		const writes: unknown[] = [];
		const serve = createDemoServer("", { observeWrite: (request) => writes.push(request) });
		const owner = await signedIn(serve, "acme", "olivia");
		const issued = await owner.execute({
			kind: "issueInvitation",
			resource: roadmap,
			recipient: { type: "email", email: "nia@acme.test" },
			role: "viewer",
			expiresAt: new Date(Date.now() + 86_400_000),
			idempotencyKey: "g4-issue",
		});
		if (!issued.ok || issued.code !== "APPLIED" || issued.invitation === undefined) {
			throw new Error(JSON.stringify(issued));
		}
		const token = issued.invitation.token;
		const secret = token.slice(token.indexOf(".") + 1);
		expect(secret.length).toBeGreaterThan(20);
		const stored = JSON.stringify(writes);
		const invitationWrite = writes.find((write) =>
			JSON.stringify(write).includes('"issueInvitation"'),
		);
		const digest = /"tokenDigest":"([^"]+)"/.exec(JSON.stringify(invitationWrite))?.[1] ?? "";
		expect(digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(digest).not.toContain(secret);
		expect(stored).not.toContain(secret);
		expect(stored).not.toContain(token);
		// The secret still works through the normal acceptance flow.
		const nia = await signedIn(serve, "acme", "nia");
		expect(
			await nia.execute({
				kind: "acceptInvitation",
				resource: roadmap,
				token,
				idempotencyKey: "g4-accept",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		expect(JSON.stringify(writes)).not.toContain(secret);
	});
});

describe("demo directory: same-request session assertion", () => {
	test("rows only for the asserted session's tenant; a missing or stale assertion gets none", async () => {
		const serve = createDemoServer("");
		await signIn(serve, "acme", "olivia");
		const globex = await signIn(serve, "globex", "gina");
		const directory = (cookie: string, asserted?: string) =>
			serve(
				new Request(`${BASE}/demo/directory?q=`, {
					headers: {
						cookie,
						...(asserted === undefined ? {} : { [EXPECTED_SESSION_HEADER]: asserted }),
					},
				}),
			);
		// A page still showing Acme/Olivia, while the shared cookie now says Globex/Gina.
		for (const asserted of [undefined, "acme.olivia", "globex.olivia", ""]) {
			const refused = await directory(globex, asserted);
			expect(refused.status).toBe(401);
			const text = await refused.text();
			expect(text).toBe("[]");
		}
		const allowed = await directory(globex, "globex.gina");
		expect(allowed.status).toBe(200);
		const rows = (await allowed.json()) as { email: string }[];
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((row) => row.email.endsWith("@globex.test"))).toBe(true);
		const stats = (await (await serve(new Request(`${BASE}/demo/stats`))).json()) as {
			refusedAssertions: number;
		};
		expect(stats.refusedAssertions).toBe(4);
	});
});
