import { definePolicy, trustedResource } from "@rolebook/core";
import { createSharingHandler } from "@rolebook/server";
/**
 * The full sharing demo: a real `@rolebook/sharing` instance on the in-memory adapter, served by
 * the real `@rolebook/server` handler, used by the real `@rolebook/client` from the browser app in
 * `app.tsx`.
 *
 *   bun run --cwd packages/react demo            # http://127.0.0.1:4593
 *   bun packages/react/example/server.ts --port 5000
 *
 * Demo-only routes, all outside the Sharing HTTP API:
 * - `POST /demo/session` picks who is signed in (tenant and user). The handler's `getContext`
 *   takes the actor only from this server-set cookie, never from a request body or header.
 * - Every Sharing request must also carry `x-rolebook-demo-expected-session: <tenant>.<user>`, the
 *   session the page believes it is showing, on the SAME request. `getContext` fails closed
 *   (`UNAUTHENTICATED`, before any sharing operation runs) unless it equals the cookie's session.
 *   The header is an assertion, never an identity: a page that has not caught up with a session
 *   switched in another tab can neither act nor read under the new session while still showing the
 *   old one. Anything that needs a race-free binding beyond this demo needs its own server session
 *   protocol; the kit adds no endpoint for it.
 * - `GET /demo/directory?q=` is the application's own directory for the signed-in tenant. It
 *   requires the same `x-rolebook-demo-expected-session` assertion as Sharing requests.
 * - `POST /demo/reset` starts again from the seeded state (used by the browser checks).
 * - `GET /demo/stats` counts `sharing.execute` requests that passed the session assertion (and so
 *   reached the sharing operation), and Sharing requests refused by it.
 * - `POST /demo/fault` arms a lost response: the next `sharing.execute` request reaches the real
 *   handler and is applied, but the browser receives a 502 instead of the answer. That is how the
 *   demo produces an honest "unknown" outcome. There is no receipt endpoint; the only ways back are
 *   an explicit same-key retry, or abandoning with an acknowledged release.
 *
 * Invitation tokens exist only in the `sharing.execute` response body that the browser reads once.
 * The adapter stores only their HMAC digest (`createHmacInvitationTokens`, under a key generated per
 * sharing instance and never logged or served). This server never logs, stores or re-serves them.
 */
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	generateInvitationTokenKey,
	createSharing,
	defineSharing,
	type InvitationRecipient,
	type SharingResourceConfigurations,
	type TenantIdentityAdapter,
	type TenantPrincipal,
} from "@rolebook/sharing";

export interface DemoUser {
	readonly id: string;
	readonly name: string;
	readonly email: string;
}

/** Two tenants, each with its own people. Being listed here is tenant eligibility, not access. */
export const TENANTS: Readonly<
	Record<string, { readonly label: string; readonly users: readonly DemoUser[] }>
> = {
	acme: {
		label: "Acme",
		users: [
			{ id: "olivia", name: "Olivia Owner", email: "olivia@acme.test" },
			{ id: "mateo", name: "Mateo Manager", email: "mateo@acme.test" },
			{ id: "eden", name: "Eden Editor", email: "eden@acme.test" },
			{ id: "vik", name: "Vik Viewer", email: "vik@acme.test" },
			{ id: "nia", name: "Nia Newcomer", email: "nia@acme.test" },
		],
	},
	globex: {
		label: "Globex",
		users: [
			{ id: "gina", name: "Gina Globex", email: "gina@globex.test" },
			{ id: "olivia", name: "Olivia (Globex account)", email: "olivia@globex.test" },
		],
	},
};

/** The one project each tenant shares in the demo. */
export const PROJECTS: Readonly<Record<string, string>> = { acme: "roadmap", globex: "launch" };

const policy = definePolicy({
	resources: {
		project: {
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
				{ effect: "allow", permission: "project:transfer_ownership" },
			],
		},
		// Manages people but cannot update the project, so the delegation ceiling stops it from
		// handing out `editor`: the hint says "allowed", the server still refuses.
		project_manager: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

function userOf(tenantId: string, id: string): DemoUser | undefined {
	return TENANTS[tenantId]?.users.find((user) => user.id === id);
}

function eligible(
	tenantId: string,
	subject: { readonly type: string; readonly id: string },
): boolean {
	return subject.type === "user" && userOf(tenantId, subject.id) !== undefined;
}

class DemoIdentity implements TenantIdentityAdapter {
	async resolvePrincipal(input: {
		readonly tenantId: string;
		readonly subject: { readonly type: string; readonly id: string };
	}): Promise<TenantPrincipal> {
		const user = userOf(input.tenantId, input.subject.id);
		return Object.freeze({
			eligible: eligible(input.tenantId, input.subject),
			subject: Object.freeze({
				type: input.subject.type,
				id: input.subject.id,
				attributes: Object.freeze(user === undefined ? {} : { email: user.email }),
			}),
			tenantScope: Object.freeze({ type: "workspace", id: input.tenantId }),
			assignments: Object.freeze([]),
		});
	}

	async matchesInvitationRecipient(input: {
		readonly tenantId: string;
		readonly principal: TenantPrincipal;
		readonly recipient: InvitationRecipient;
	}): Promise<boolean> {
		if (input.recipient.type === "subject") {
			return (
				input.recipient.subject.type === input.principal.subject.type &&
				input.recipient.subject.id === input.principal.subject.id
			);
		}
		return input.principal.subject.attributes?.email === input.recipient.email;
	}
}

/** A fresh sharing instance and its Fetch handler, seeded with both tenants' projects. */
export interface DemoSharingOptions {
	/**
	 * Test seam: sees every storage write request exactly as the adapter receives it (the persisted
	 * rows), so checks can prove what is stored.
	 */
	readonly observeWrite?: (request: unknown) => void;
}

export function createDemoSharing(options: DemoSharingOptions = {}) {
	const memory = createMemorySharingAdapter({
		fenceEligibleSubjects: ({ tenantId, subjects }) =>
			subjects.every((subject) => eligible(tenantId, subject)),
		fenceInvitationRecipient: ({ tenantId, recipient, subject }) => {
			const user = userOf(tenantId, subject.id);
			if (user === undefined) return false;
			return recipient.type === "subject"
				? recipient.subject.type === subject.type && recipient.subject.id === subject.id
				: recipient.email === user.email;
		},
	});
	// A shallow copy keeps the adapter's methods; only the write seam differs.
	const observeWrite = options.observeWrite;
	const adapter: typeof memory = {
		...memory,
		...(observeWrite === undefined
			? {}
			: {
					applyMutation: (request: Parameters<typeof memory.applyMutation>[0]) => {
						observeWrite(request);
						return memory.applyMutation(request);
					},
				}),
	};
	const definition = defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: {
					viewer: "project_viewer",
					editor: "project_editor",
					manager: "project_manager",
				},
				ownershipRole: "project_owner",
				actions: {
					read: "project:read",
					update: "project:update",
					manage_members: "project:manage_members",
					manage_invitations: "project:manage_invitations",
					transfer_ownership: "project:transfer_ownership",
				},
				management: {
					members: "project:manage_members",
					invitations: "project:manage_invitations",
					ownership: "project:transfer_ownership",
				},
				adapter,
			},
		},
	});
	// Each secret is returned once by `execute`; the adapter stores only its HMAC-SHA-256 digest
	// under this instance's key, which is never logged, stored or served.
	const sharing = createSharing<SharingResourceConfigurations>({
		definition,
		identity: new DemoIdentity(),
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
	});
	const now = Date.now();
	adapter.seed({
		tenantId: "acme",
		resourceId: PROJECTS.acme as string,
		resource: trustedResource({ type: "project", id: PROJECTS.acme as string }, [], {}),
		owner: { type: "user", id: "olivia" },
		createdAt: new Date(now),
		memberships: [
			{ subject: { type: "user", id: "mateo" }, role: "manager" },
			{
				subject: { type: "user", id: "eden" },
				role: "editor",
				expiresAt: new Date(now + 30 * 86_400_000),
			},
			{ subject: { type: "user", id: "vik" }, role: "viewer" },
		],
	});
	adapter.seed({
		tenantId: "globex",
		resourceId: PROJECTS.globex as string,
		resource: trustedResource({ type: "project", id: PROJECTS.globex as string }, [], {}),
		owner: { type: "user", id: "gina" },
		createdAt: new Date(now),
	});
	return { sharing, adapter };
}

const SESSION_COOKIE = "rolebook_demo_session";
/** The demo client's same-request assertion of the session its page shows. */
export const EXPECTED_SESSION_HEADER = "x-rolebook-demo-expected-session";

function readSession(request: Request): { tenantId: string; userId: string } | undefined {
	const cookie = request.headers.get("cookie") ?? "";
	const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([a-z]+)\\.([a-z]+)`).exec(cookie);
	if (match === null) return undefined;
	const [, tenantId, userId] = match as unknown as [string, string, string];
	return userOf(tenantId, userId) === undefined ? undefined : { tenantId, userId };
}

/**
 * The cookie's session, only when the same request asserts exactly that session. Missing, malformed
 * or different assertions fail closed.
 */
export function assertedSession(
	request: Request,
): { tenantId: string; userId: string } | undefined {
	const session = readSession(request);
	if (session === undefined) return undefined;
	const asserted = request.headers.get(EXPECTED_SESSION_HEADER);
	return asserted === `${session.tenantId}.${session.userId}` ? session : undefined;
}

function json(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		...init,
		headers: { "content-type": "application/json", "cache-control": "no-store", ...init.headers },
	});
}

/** The demo's whole HTTP surface. `appScript` is the browser bundle of `app.tsx`. */
export function createDemoServer(appScript: string, options: DemoSharingOptions = {}) {
	const build = () =>
		createSharingHandler({
			sharing: createDemoSharing(options).sharing,
			basePath: "/api/sharing",
			getContext: (request) => {
				const session = assertedSession(request);
				return session === undefined
					? undefined
					: { tenantId: session.tenantId, actor: { type: "user", id: session.userId } };
			},
		});
	let handler = build();
	let dropNextExecute = false;
	const stats = { executes: 0, refusedAssertions: 0 };

	return async function fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/api/sharing/")) {
			if (assertedSession(request) === undefined) {
				// The handler answers 401 UNAUTHENTICATED before any sharing operation runs.
				stats.refusedAssertions += 1;
				return handler(request);
			}
			if (url.pathname.endsWith("/v1/sharing.execute")) {
				stats.executes += 1;
				if (dropNextExecute) {
					dropNextExecute = false;
					// Applied by the real handler; the answer is lost on the way back.
					await handler(request);
					return new Response("Bad gateway", {
						status: 502,
						headers: { "content-type": "text/plain" },
					});
				}
			}
			return handler(request);
		}
		if (url.pathname === "/demo/session" && request.method === "POST") {
			const body = (await request.json()) as { tenantId?: unknown; userId?: unknown };
			const tenantId = typeof body.tenantId === "string" ? body.tenantId : "";
			const userId = typeof body.userId === "string" ? body.userId : "";
			if (userOf(tenantId, userId) === undefined)
				return json({ error: "unknown user" }, { status: 400 });
			return json(
				{ tenantId, userId },
				{
					headers: {
						"set-cookie": `${SESSION_COOKIE}=${tenantId}.${userId}; Path=/; HttpOnly; SameSite=Strict`,
					},
				},
			);
		}
		if (url.pathname === "/demo/session") return json(readSession(request) ?? null);
		if (url.pathname === "/demo/tenants") {
			return json(
				Object.entries(TENANTS).map(([id, tenant]) => ({
					id,
					label: tenant.label,
					project: PROJECTS[id],
					users: tenant.users.map(({ id: userId, name }) => ({ id: userId, name })),
				})),
			);
		}
		if (url.pathname === "/demo/directory") {
			// Same-request assertion, as for Sharing requests: a page still showing another session
			// gets no rows (no other tenant's or user's directory).
			const session = assertedSession(request);
			if (session === undefined) {
				stats.refusedAssertions += 1;
				return json([], { status: 401 });
			}
			const query = (url.searchParams.get("q") ?? "").toLowerCase();
			const users = (TENANTS[session.tenantId]?.users ?? []).filter(
				(user) => user.name.toLowerCase().includes(query) || user.email.includes(query),
			);
			return json(users.map((user) => ({ id: user.id, name: user.name, email: user.email })));
		}
		if (url.pathname === "/demo/fault" && request.method === "POST") {
			dropNextExecute = true;
			return json({ armed: true });
		}
		if (url.pathname === "/demo/stats") return json(stats);
		if (url.pathname === "/demo/reset" && request.method === "POST") {
			handler = build();
			dropNextExecute = false;
			stats.executes = 0;
			stats.refusedAssertions = 0;
			return json({ reset: true });
		}
		if (url.pathname === "/app.js") {
			return new Response(appScript, {
				headers: { "content-type": "text/javascript", "cache-control": "no-store" },
			});
		}
		if (url.pathname === "/" || url.pathname === "/index.html") {
			return new Response(INDEX_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
		}
		return new Response("Not found", { status: 404 });
	};
}

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rolebook sharing demo</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; margin: 0 auto; max-width: 64rem; padding: 1rem; }
section { border: 1px solid #ccc; border-radius: 6px; margin: 1rem 0; padding: 0 1rem 1rem; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid #ddd; padding: .25rem .5rem; text-align: left; vertical-align: top; }
:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
/* The kit refuses activation with aria-disabled (so focus survives a re-read); show it. */
button[aria-disabled="true"] { opacity: .5; cursor: not-allowed; border-style: dashed; }
[role=alert]:empty, output:empty { display: none; }
[role=alert] { color: #991b1b; }
dialog[open] { border: 2px solid #111; border-radius: 6px; max-width: 30rem; }
.rolebook-visually-hidden { clip: rect(0 0 0 0); clip-path: inset(50%); height: 1px; overflow: hidden; position: absolute; white-space: nowrap; width: 1px; }
</style>
</head>
<body>
<div id="root"></div>
<script type="module" src="/app.js"></script>
</body>
</html>`;

if (import.meta.main) {
	const portArgument = process.argv.indexOf("--port");
	const port = Number(
		portArgument === -1 ? (process.env.PORT ?? 4593) : process.argv[portArgument + 1],
	);
	const built = await Bun.build({
		entrypoints: [new URL("./app.tsx", import.meta.url).pathname],
		target: "browser",
		minify: false,
		define: { "process.env.NODE_ENV": JSON.stringify("development") },
	});
	if (!built.success) {
		for (const log of built.logs) console.error(log);
		process.exit(1);
	}
	const script = await (built.outputs[0] as Blob).text();
	const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: createDemoServer(script) });
	console.log(`Rolebook sharing demo on http://${server.hostname}:${server.port}`);
}
