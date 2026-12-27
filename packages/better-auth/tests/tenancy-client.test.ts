/**
 * Track 2B client contracts: the frozen § 5 wire (discovery, operations, errors) as the browser
 * client sees it, and the private `refreshScope()` extension. The wire fixtures are inline because
 * the shared `tests/tenancy-wire-cases.ts` has not landed; they pin exact bodies, labels and headers.
 * A real Better Auth client with `rolebookClient()` talks to an in-memory server over its
 * `customFetchImpl`; a loopback server also exercises native HTTP redirects.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, relative } from "node:path";
import { SharingHttpError } from "@rolebook/client";
import { type BetterAuthClientPlugin, createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { onMount, onStart, type ReadableAtom } from "nanostores";
import { createScopeController, SCOPE_CHANGED_MESSAGE } from "../src/client/controller.js";
import { changesScope, rolebookClient, routePathOf } from "../src/client/plugin.js";
import {
	actionsIdentity,
	extendActions,
	signalLocalChange,
	tenancyActionsOf,
} from "../src/client/tenancy-client.js";
import {
	decodeScope,
	fetchScope,
	type RolebookSharingClient,
	type ServerScope,
} from "../src/client/transport.js";
import { createBrowser, withoutGlobalFetch } from "./browser.js";
import { channelBus, deferred, environment, fakeActions, flush } from "./fakes.js";
import {
	cleanupAll,
	BASE as HARNESS_BASE,
	ORIGIN as HARNESS_ORIGIN,
	migrateSqlite,
	sqliteSetup,
} from "./harness.js";

afterAll(cleanupAll);

const ORIGIN = "https://tenancy.example.test";
const BASE = `${ORIGIN}/api/auth`;

/** The frozen § 5 wire values for 2B, inline until the shared fixture module lands. */
const WIRE = Object.freeze({
	discoveryPath: "/rolebook/scope",
	operationPrefix: "/rolebook/v1/",
	actorHeader: "x-rolebook-actor",
	tenantHeader: "x-rolebook-tenant",
	ready: (scope: ServerScope) => ({ status: "ready", scope: { ...scope } }),
	noActiveOrganization: Object.freeze({ status: "no_active_organization" }),
	/** `GET /rolebook/scope` without a session. */
	unauthenticated: Object.freeze({
		error: { code: "UNAUTHENTICATED", message: "No authenticated session" },
	}),
	/** An operation whose expected-scope headers disagree with the session. */
	scopeChanged: Object.freeze({
		error: { code: "UNAUTHENTICATED", message: "Session scope changed" },
	}),
	/** An operation without a session or an active organization. */
	noTenantContext: Object.freeze({
		error: { code: "UNAUTHENTICATED", message: "No authenticated tenant context" },
	}),
	unavailable: Object.freeze({
		error: { code: "SHARING_SCHEMA_UNAVAILABLE", message: "Sharing schema unavailable" },
	}),
	internal: Object.freeze({ error: { code: "INTERNAL", message: "Internal error" } }),
	/** The bound-mode label is opaque: any 1–512 code units, never parsed by the client. */
	boundScope: Object.freeze({
		actor: "user_7f",
		tenant: "workspace_19",
		policy: "bound:v1:Zm9vYmFy.3",
	}),
	organizationScope: Object.freeze({ actor: "user_7f", tenant: "org_2", policy: "static:4.0.0" }),
});

/** The § 5 discovery bodies that must not decode: extra or alternate fields, bounds, shapes. */
const REFUSED_DISCOVERY: readonly (readonly [string, unknown])[] = [
	["mode", { status: "ready", scope: { ...WIRE.boundScope }, mode: "single" }],
	["generation", { status: "ready", scope: { ...WIRE.boundScope, generation: 3 } }],
	["role", { status: "ready", scope: { ...WIRE.boundScope, role: "admin" } }],
	["resolver output", { status: "ready", scope: { ...WIRE.boundScope, resolved: "workspace_19" } }],
	["membership record", { status: "ready", scope: WIRE.boundScope, membership: { role: "x" } }],
	["binding", { status: "ready", scope: { ...WIRE.boundScope, binding: "b1" } }],
	["alternate status", { status: "no_active_workspace" }],
	["alternate ready status", { status: "READY", scope: WIRE.boundScope }],
	["no_active_organization with scope", { status: "no_active_organization", scope: null }],
	["missing scope", { status: "ready" }],
	["missing policy", { status: "ready", scope: { actor: "a", tenant: "t" } }],
	["empty actor", { status: "ready", scope: { actor: "", tenant: "t", policy: "p" } }],
	["empty tenant", { status: "ready", scope: { actor: "a", tenant: "", policy: "p" } }],
	["empty policy", { status: "ready", scope: { actor: "a", tenant: "t", policy: "" } }],
	["actor 129", { status: "ready", scope: { actor: "a".repeat(129), tenant: "t", policy: "p" } }],
	["tenant 129", { status: "ready", scope: { actor: "a", tenant: "t".repeat(129), policy: "p" } }],
	["policy 513", { status: "ready", scope: { actor: "a", tenant: "t", policy: "p".repeat(513) } }],
	["numeric tenant", { status: "ready", scope: { actor: "a", tenant: 7, policy: "p" } }],
	["array body", []],
	["string body", "ready"],
	["null body", null],
];

interface Served {
	readonly url: string;
	readonly method: string;
	readonly headers: Headers;
	readonly body: string;
	readonly credentials: RequestCredentials | undefined;
}

/**
 * An in-memory Rolebook server behind a real Better Auth client. `scope` is what discovery
 * answers; operations refuse with 401 when either expected header disagrees with it.
 */
function served(
	initial: ServerScope | "none" | "signed_out" = WIRE.boundScope,
	plugin: ReturnType<typeof rolebookClient> = rolebookClient(),
	baseURL: string = BASE,
	options: {
		/** Client-wide Better Fetch options beside the in-memory transport. */
		readonly fetchOptions?: Record<string, unknown>;
		/** Other client plugins, before and after `plugin`. */
		readonly before?: readonly unknown[];
		readonly after?: readonly unknown[];
	} = {},
) {
	let scope: ServerScope | "none" | "signed_out" = initial;
	let discovery: ((request: Served) => Response | undefined) | undefined;
	let operation: ((request: Served) => Response | undefined) | undefined;
	const requests: Served[] = [];
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(String(input), init);
		const method = init?.method ?? request.method;
		const body =
			init?.body === undefined || init.body === null
				? method === "GET"
					? ""
					: await request.clone().text()
				: String(init.body);
		const recorded: Served = {
			url: request.url,
			method,
			headers: new Headers(init?.headers ?? request.headers),
			body,
			credentials: init?.credentials,
		};
		requests.push(recorded);
		const path = new URL(request.url).pathname;
		if (path.endsWith(WIRE.discoveryPath)) {
			const replaced = discovery?.(recorded);
			if (replaced !== undefined) return replaced;
			if (scope === "signed_out") return json(WIRE.unauthenticated, 401);
			if (scope === "none") return json(WIRE.noActiveOrganization);
			return json(WIRE.ready(scope));
		}
		if (path.includes(WIRE.operationPrefix)) {
			if (scope === "signed_out" || scope === "none") return json(WIRE.noTenantContext, 401);
			const actor = recorded.headers.get(WIRE.actorHeader);
			const tenant = recorded.headers.get(WIRE.tenantHeader);
			if ((actor !== null && actor !== scope.actor) || (tenant !== null && tenant !== scope.tenant))
				return json(WIRE.scopeChanged, 401);
			const replaced = operation?.(recorded);
			if (replaced !== undefined) return replaced;
			const resource = (JSON.parse(body || "{}") as { resource?: unknown }).resource;
			return json({
				ok: true,
				code: "EVALUATED",
				permissions: {
					resource,
					allowed: { update: true },
					decisions: { update: { allowed: true } },
					sharingRevision: "1",
				},
			});
		}
		if (path.endsWith("/sign-out") || path.endsWith("/organization/set-active")) {
			// `?status=` forces a refusal, as a failed session or organization call would answer.
			const forced = Number(new URL(request.url).searchParams.get("status") ?? "200");
			return forced === 200
				? json({ success: true })
				: json({ error: { code: "REFUSED", message: "Refused" } }, forced);
		}
		return new Response(null, { status: 404 });
	};
	const client = createAuthClient({
		baseURL,
		fetchOptions: { ...options.fetchOptions, customFetchImpl: fetchImpl },
		plugins: [
			organizationClient(),
			...((options.before ?? []) as []),
			plugin,
			...((options.after ?? []) as []),
		],
	});
	return {
		client,
		requests,
		fetch: fetchImpl,
		set(next: ServerScope | "none" | "signed_out") {
			scope = next;
		},
		interceptDiscovery(next: ((request: Served) => Response | undefined) | undefined) {
			discovery = next;
		},
		interceptOperation(next: ((request: Served) => Response | undefined) | undefined) {
			operation = next;
		},
		json,
	};
}

/** The atoms Better Auth built for `client`: its own `$store`, never another client's. */
function atomsOf(client: unknown): Record<string, ReadableAtom<boolean> | undefined> {
	return (
		client as {
			readonly $store: { readonly atoms: Record<string, ReadableAtom<boolean> | undefined> };
		}
	).$store.atoms;
}

/** Scope discovery reads `server` has answered. */
function discoveries(server: ReturnType<typeof served>): number {
	return server.requests.filter((request) =>
		new URL(request.url).pathname.endsWith(WIRE.discoveryPath),
	).length;
}

describe("§ 5 discovery wire", () => {
	test("exact ready and no_active_organization bodies decode; labels at their bounds are accepted", () => {
		expect(decodeScope(WIRE.ready(WIRE.boundScope))).toEqual({
			kind: "ready",
			scope: WIRE.boundScope,
		});
		expect(decodeScope(WIRE.ready(WIRE.organizationScope))).toEqual({
			kind: "ready",
			scope: WIRE.organizationScope,
		});
		expect(decodeScope({ ...WIRE.noActiveOrganization })).toEqual({
			kind: "no_active_organization",
		});
		const edge = { actor: "a".repeat(128), tenant: "t".repeat(128), policy: "p".repeat(512) };
		expect(decodeScope(WIRE.ready(edge))).toEqual({ kind: "ready", scope: edge });
		const decoded = decodeScope(WIRE.ready(WIRE.boundScope));
		expect(decoded?.kind === "ready" && Object.isFrozen(decoded.scope)).toBe(true);
	});

	for (const [label, body] of REFUSED_DISCOVERY)
		test(`a discovery body with ${label} is refused`, () => {
			expect(decodeScope(body)).toBeUndefined();
		});

	test("non-plain prototypes, inherited keys and accessor tricks are refused", () => {
		class Body {
			status = "ready";
			scope = { ...WIRE.boundScope };
		}
		expect(decodeScope(new Body())).toBeUndefined();
		const inherited = Object.create({ policy: "p" }) as Record<string, unknown>;
		inherited.actor = "a";
		inherited.tenant = "t";
		expect(decodeScope({ status: "ready", scope: inherited })).toBeUndefined();
		const nullProto = Object.assign(Object.create(null) as object, {
			status: "ready",
			scope: Object.assign(Object.create(null) as object, WIRE.boundScope),
		});
		expect(decodeScope(nullProto)).toEqual({ kind: "ready", scope: WIRE.boundScope });
	});

	test("an own accessor property is refused without its getter ever being called", () => {
		let calls = 0;
		const accessor = (value: string) => ({
			enumerable: true,
			get() {
				calls += 1;
				return value;
			},
		});
		const status = Object.defineProperty(
			{ scope: { ...WIRE.boundScope } },
			"status",
			accessor("ready"),
		);
		expect(decodeScope(status)).toBeUndefined();
		const scope = Object.defineProperty(
			{ actor: WIRE.boundScope.actor, tenant: WIRE.boundScope.tenant },
			"policy",
			accessor(WIRE.boundScope.policy),
		);
		expect(decodeScope({ status: "ready", scope })).toBeUndefined();
		const wrapper = Object.defineProperty({ status: "ready" }, "scope", {
			enumerable: true,
			get() {
				calls += 1;
				return { ...WIRE.boundScope };
			},
		});
		expect(decodeScope(wrapper)).toBeUndefined();
		const terminal = Object.defineProperty({}, "status", accessor("no_active_organization"));
		expect(decodeScope(terminal)).toBeUndefined();
		expect(calls).toBe(0);
	});

	test("a non-enumerable expected key never stands in for an extra enumerable one", () => {
		const hidden = (target: object, key: string, value: unknown) =>
			Object.defineProperty(target, key, { value, enumerable: false });
		// `actor` hidden, `extra` enumerable: three enumerable keys, but not the expected three.
		const actor = hidden(
			{ tenant: WIRE.boundScope.tenant, policy: WIRE.boundScope.policy, extra: "x" },
			"actor",
			WIRE.boundScope.actor,
		);
		expect(Object.keys(actor).length).toBe(3);
		expect(decodeScope({ status: "ready", scope: actor })).toBeUndefined();
		// `scope` hidden, `extra` enumerable on the body.
		const scope = hidden({ status: "ready", extra: "x" }, "scope", { ...WIRE.boundScope });
		expect(Object.keys(scope).length).toBe(2);
		expect(decodeScope(scope)).toBeUndefined();
		// `status` hidden on a terminal body, `extra` enumerable.
		const status = hidden({ extra: "x" }, "status", "no_active_organization");
		expect(decodeScope(status)).toBeUndefined();
		// The control: the same values, all enumerable, decode.
		expect(decodeScope({ status: "ready", scope: { ...WIRE.boundScope } })).toEqual({
			kind: "ready",
			scope: WIRE.boundScope,
		});
	});

	test("an extra enumerable symbol key is refused on the body and on the scope", () => {
		const extra = Symbol("extra");
		expect(
			decodeScope({ status: "ready", scope: { ...WIRE.boundScope }, [extra]: "x" }),
		).toBeUndefined();
		expect(
			decodeScope({ status: "ready", scope: { ...WIRE.boundScope, [extra]: "x" } }),
		).toBeUndefined();
		expect(decodeScope({ status: "no_active_organization", [extra]: "x" })).toBeUndefined();
		expect(
			decodeScope({
				status: "ready",
				scope: { ...WIRE.boundScope, [Symbol.for("rolebook.tenant")]: "workspace_20" },
			}),
		).toBeUndefined();
		// The control: a non-enumerable symbol is no more a key than a non-enumerable string.
		const hidden = <T extends object>(target: T): T =>
			Object.defineProperty(target, extra, { value: "x", enumerable: false });
		const decoded = decodeScope(hidden({ status: "ready", scope: hidden({ ...WIRE.boundScope }) }));
		expect(decoded).toEqual({ kind: "ready", scope: WIRE.boundScope });
		expect(decodeScope(hidden({ status: "no_active_organization" }))).toEqual({
			kind: "no_active_organization",
		});
	});

	test("the client reads discovery with GET through the configured fetch, with no expectation headers", async () => {
		const server = served();
		const { result, calls } = await withoutGlobalFetch(() => server.client.rolebook.fetchScope());
		expect(calls).toBe(0);
		expect(result).toEqual({
			kind: "ready",
			scope: WIRE.boundScope,
			sharingBase: `${BASE}/rolebook`,
		});
		const read = server.requests.at(-1);
		expect(read?.url).toBe(`${BASE}${WIRE.discoveryPath}`);
		expect(read?.method).toBe("GET");
		expect(read?.headers.has(WIRE.actorHeader)).toBe(false);
		expect(read?.headers.has(WIRE.tenantHeader)).toBe(false);
		expect(read?.url).not.toContain("?");
	});

	test("discovery refuses a ready scope when the resolved URL cannot be parsed", async () => {
		const result = await fetchScope(async (_path, options) => {
			options.onRequest({ url: "https://[invalid/rolebook/scope" });
			return { data: WIRE.ready(WIRE.boundScope), error: null };
		});
		expect(result).toEqual({ kind: "unavailable", code: "UNEXPECTED_RESPONSE" });
	});

	test("errors: 401 is signed out, 200 no_active_organization is terminal, typed codes stay typed", async () => {
		const server = served("signed_out");
		expect(await server.client.rolebook.fetchScope()).toEqual({ kind: "signed_out" });
		server.set("none");
		expect(await server.client.rolebook.fetchScope()).toEqual({ kind: "no_active_organization" });
		server.interceptDiscovery(() => server.json(WIRE.unavailable, 503));
		expect(await server.client.rolebook.fetchScope()).toEqual({
			kind: "unavailable",
			code: "SHARING_SCHEMA_UNAVAILABLE",
		});
		server.interceptDiscovery(() => server.json(WIRE.internal, 500));
		expect(await server.client.rolebook.fetchScope()).toEqual({
			kind: "unavailable",
			code: "INTERNAL",
		});
		for (const [, body] of REFUSED_DISCOVERY.slice(0, 6)) {
			server.interceptDiscovery(() => server.json(body));
			expect(await server.client.rolebook.fetchScope()).toEqual({
				kind: "unavailable",
				code: "UNEXPECTED_RESPONSE",
			});
		}
	});
});

describe("§ 5 operation wire", () => {
	test("operations POST to /rolebook/v1/<op> with cookies, the custom fetch and both expected headers only", async () => {
		const server = served();
		const read = await server.client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error("not ready");
		const sharing = server.client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {});
		const { result, calls } = await withoutGlobalFetch(() =>
			sharing.permissions({ resource: { type: "project", id: "p1" } }),
		);
		expect(calls).toBe(0);
		expect(result).toMatchObject({ ok: true });
		const posted = server.requests.at(-1);
		expect(posted?.url).toBe(`${BASE}/rolebook/v1/sharing.permissions`);
		expect(posted?.method).toBe("POST");
		expect(posted?.credentials).toBe("include");
		expect(posted?.headers.get(WIRE.actorHeader)).toBe(WIRE.boundScope.actor);
		expect(posted?.headers.get(WIRE.tenantHeader)).toBe(WIRE.boundScope.tenant);
		// No tenant selector anywhere else: not in the query, the body or another header.
		expect(posted?.url).not.toContain("?");
		expect(JSON.parse(posted?.body ?? "{}")).toEqual({ resource: { type: "project", id: "p1" } });
		const rolebookHeaders = [...(posted?.headers.keys() ?? [])].filter((name) =>
			name.startsWith("x-rolebook"),
		);
		expect(rolebookHeaders.sort()).toEqual([WIRE.actorHeader, WIRE.tenantHeader]);
	});

	test("an expected-scope mismatch is the original 401, reported once and never retried on another scope", async () => {
		const server = served();
		const read = await server.client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error("not ready");
		let notified = 0;
		const sharing = server.client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {
			notified += 1;
		});
		server.set({ ...WIRE.boundScope, tenant: "workspace_20" });
		const before = server.requests.length;
		let caught: unknown;
		try {
			await sharing.permissions({ resource: { type: "project", id: "p1" } });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SharingHttpError);
		expect((caught as SharingHttpError).status).toBe(401);
		expect((caught as SharingHttpError).code).toBe("UNAUTHENTICATED");
		expect(notified).toBe(1);
		// Exactly one request: no retry, and the client never re-sends under the server's new tenant.
		expect(server.requests.length).toBe(before + 1);
		expect(server.requests.at(-1)?.headers.get(WIRE.tenantHeader)).toBe(WIRE.boundScope.tenant);
	});

	test("a throwing 401 listener never replaces the original error", async () => {
		const server = served();
		const read = await server.client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error("not ready");
		const sharing = server.client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {
			throw new Error("listener failed");
		});
		server.set("none");
		let caught: unknown;
		try {
			await sharing.permissions({ resource: { type: "project", id: "p1" } });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(SharingHttpError);
		expect((caught as SharingHttpError).status).toBe(401);
	});
});

/**
 * Every direct (non-delegated) Sharing route the server serves, and the call that reaches it. A
 * command with `expectedSharingRevision` is the conditional route. `listAccess` and
 * `listSubjectAccess` are in-process Sharing reads with no HTTP route: the client never offers them.
 */
const RESOURCE = Object.freeze({ type: "project", id: "p1" });
const COMMAND = Object.freeze({
	kind: "grantRole",
	resource: RESOURCE,
	subject: { type: "user", id: "user_8a" },
	role: "viewer",
	idempotencyKey: "intent-1",
});
const DIRECT_ROUTES: readonly (readonly [
	string,
	(client: RolebookSharingClient) => Promise<unknown>,
])[] = [
	["sharing.authorize", (c) => c.authorize({ resource: RESOURCE, action: "update" } as never)],
	["sharing.permissions", (c) => c.permissions({ resource: RESOURCE } as never)],
	["sharing.describeAccess", (c) => c.describeAccess({ resource: RESOURCE } as never)],
	[
		"sharing.describeAccessDetails",
		(c) => c.describeAccessDetails({ resource: RESOURCE } as never),
	],
	[
		"sharing.describeInheritedAccess",
		(c) => c.describeInheritedAccess({ resource: RESOURCE } as never),
	],
	[
		"sharing.listAccessible",
		(c) => c.listAccessible({ type: "project", action: "update", limit: 10 } as never),
	],
	["sharing.auditHistory", (c) => c.auditHistory({ resource: RESOURCE, limit: 10 } as never)],
	["sharing.execute", (c) => c.execute(COMMAND as never)],
	[
		"sharing.executeIfUnchanged",
		(c) => c.execute({ ...COMMAND, expectedSharingRevision: "1" } as never),
	],
	["sharing.explain", (c) => c.explain({ resource: RESOURCE, action: "update" } as never)],
];

/** What `@rolebook/client` makes of the server's 503 schema-unavailable answer to an operation. */
const NORMALIZED_503 = Object.freeze({
	status: 503,
	code: "UNEXPECTED_RESPONSE",
	message: "Unexpected response from the sharing server",
});

/** The status, code and message a rejected Sharing call carries, for exact comparison. */
function envelopeOf(error: unknown): {
	readonly status: number;
	readonly code: string;
	readonly message: string;
} {
	const http = error as SharingHttpError;
	return { status: http.status, code: http.code, message: http.message };
}

describe("§ 5 every direct route", () => {
	async function boundClient() {
		const server = served();
		const read = await server.client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error("not ready");
		let notified = 0;
		const sharing = server.client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {
			notified += 1;
		});
		return { server, sharing, notified: () => notified };
	}

	async function failureOf(call: () => Promise<unknown>) {
		const { result, calls } = await withoutGlobalFetch(async () => {
			try {
				await call();
			} catch (error) {
				return error;
			}
			throw new Error("the call did not fail");
		});
		expect(calls).toBe(0);
		return result;
	}

	test("the wrapped client offers exactly the ten direct routes, and no listAccess or listSubjectAccess", async () => {
		const { sharing } = await boundClient();
		const offered = Object.keys(sharing).filter((name) => name !== "delegated");
		expect(offered.sort()).toEqual(
			[
				"authorize",
				"permissions",
				"describeAccess",
				"describeAccessDetails",
				"describeInheritedAccess",
				"listAccessible",
				"auditHistory",
				"execute",
				"explain",
			].sort(),
		);
		expect("listAccess" in sharing).toBe(false);
		expect("listSubjectAccess" in sharing).toBe(false);
		expect(DIRECT_ROUTES.length).toBe(10);
	});

	for (const [route, call] of DIRECT_ROUTES) {
		test(`${route}: one POST with cookies and both headers; a scope change is the server's exact 401, once`, async () => {
			const { server, sharing, notified } = await boundClient();
			server.set({ ...WIRE.boundScope, tenant: "workspace_20" });
			const before = server.requests.length;
			const error = await failureOf(() => call(sharing));
			expect(error).toBeInstanceOf(SharingHttpError);
			expect(envelopeOf(error)).toEqual({ status: 401, ...WIRE.scopeChanged.error });
			expect(notified()).toBe(1);
			expect(server.requests.length).toBe(before + 1);
			const posted = server.requests.at(-1);
			expect(posted?.url).toBe(`${BASE}/rolebook/v1/${route}`);
			expect(posted?.method).toBe("POST");
			expect(posted?.credentials).toBe("include");
			expect(posted?.headers.get(WIRE.actorHeader)).toBe(WIRE.boundScope.actor);
			expect(posted?.headers.get(WIRE.tenantHeader)).toBe(WIRE.boundScope.tenant);
			expect(
				[...(posted?.headers.keys() ?? [])].filter((name) => name.startsWith("x-rolebook")).sort(),
			).toEqual([WIRE.actorHeader, WIRE.tenantHeader]);
			expect(posted?.url).not.toContain("?");
			const body = JSON.parse(posted?.body ?? "null") as Record<string, unknown>;
			expect(JSON.stringify(body)).not.toContain("workspace_");
			expect(JSON.stringify(body)).not.toContain(WIRE.boundScope.actor);
		});

		test(`${route}: the server's exact 503 schema-unavailable envelope rejects once, without a 401 signal`, async () => {
			const { server, sharing, notified } = await boundClient();
			let served503 = 0;
			server.interceptOperation(() => {
				served503 += 1;
				return server.json(WIRE.unavailable, 503);
			});
			const before = server.requests.length;
			const error = await failureOf(() => call(sharing));
			expect(error).toBeInstanceOf(SharingHttpError);
			// The client normalizes a 5xx it did not expect: the exact envelope, not the server code.
			expect(envelopeOf(error)).toEqual(NORMALIZED_503);
			expect(served503).toBe(1);
			expect(notified()).toBe(0);
			expect(server.requests.length).toBe(before + 1);
			expect(server.requests.at(-1)?.url).toBe(`${BASE}/rolebook/v1/${route}`);
		});
	}

	test("a real SQLite-backed Better Auth handler with its kit closed: every route rejects once with the normalized 503", async () => {
		const reports: unknown[] = [];
		const setup = await sqliteSetup({ onInternalError: (error) => void reports.push(error) });
		await migrateSqlite(setup);
		const browser = createBrowser(setup.auth.handler, HARNESS_ORIGIN);
		const answers: { readonly url: string; readonly status: number; readonly code: unknown }[] = [];
		const client = createAuthClient({
			baseURL: HARNESS_BASE,
			fetchOptions: {
				customFetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
					const response = await browser.fetch(input, init);
					const url = input instanceof Request ? input.url : String(input);
					if (url.includes(WIRE.operationPrefix)) {
						const body = (await response.clone().json()) as { error?: { code?: unknown } };
						answers.push({ url, status: response.status, code: body.error?.code });
					}
					return response;
				},
			},
			plugins: [organizationClient(), rolebookClient()],
		});
		const signed = await client.signUp.email({
			email: "alice@example.test",
			password: "correct-horse-battery-staple",
			name: "Alice",
		});
		expect(signed.error).toBeNull();
		const created = await client.organization.create({ name: "Acme", slug: "acme" });
		if (created.error) throw new Error(JSON.stringify(created.error));
		expect(
			(await client.organization.setActive({ organizationId: created.data.id })).error,
		).toBeNull();
		const read = await client.rolebook.fetchScope();
		if (read.kind !== "ready") throw new Error(`not ready: ${read.kind}`);
		expect(read.scope.tenant).toBe(created.data.id);
		let notified = 0;
		const sharing = client.rolebook.sharingClientFor(read.scope, read.sharingBase, () => {
			notified += 1;
		});
		await setup.kit.close();
		for (const [, call] of DIRECT_ROUTES) {
			const error = await failureOf(() => call(sharing));
			expect(error).toBeInstanceOf(SharingHttpError);
			expect(envelopeOf(error)).toEqual(NORMALIZED_503);
		}
		// Each route reached the real handler once, which answered its exact 503 refusal.
		expect(answers).toEqual(
			DIRECT_ROUTES.map(([route]) => ({
				url: `${HARNESS_BASE}/rolebook/v1/${route}`,
				status: 503,
				code: WIRE.unavailable.error.code,
			})),
		);
		expect(notified).toBe(0);
		// The server reported each refusal once, through the kit's hook, and nothing else.
		expect(reports.map((report) => (report as Error).message)).toEqual(
			DIRECT_ROUTES.map(() => "Rolebook kit is closed; Sharing operations are refused"),
		);
	});

	test("discovery keeps the server's SHARING_SCHEMA_UNAVAILABLE code where every route normalizes the 503", async () => {
		const { server, sharing } = await boundClient();
		server.interceptDiscovery(() => server.json(WIRE.unavailable, 503));
		server.interceptOperation(() => server.json(WIRE.unavailable, 503));
		expect(await server.client.rolebook.fetchScope()).toEqual({
			kind: "unavailable",
			code: "SHARING_SCHEMA_UNAVAILABLE",
		});
		const envelopes: unknown[] = [];
		for (const [, call] of DIRECT_ROUTES)
			envelopes.push(envelopeOf(await failureOf(() => call(sharing))));
		expect(envelopes).toEqual(DIRECT_ROUTES.map(() => NORMALIZED_503));
	});

	test("without a tenant context every route is the server's exact 401, reported once each", async () => {
		const { server, sharing, notified } = await boundClient();
		server.set("none");
		for (const [, call] of DIRECT_ROUTES) {
			const error = await failureOf(() => call(sharing));
			expect(envelopeOf(error)).toEqual({ status: 401, ...WIRE.noTenantContext.error });
		}
		expect(notified()).toBe(DIRECT_ROUTES.length);
	});
});

describe("refreshScope", () => {
	test("the published actions object is the extension, keeping the base actions by identity", () => {
		const plugin = rolebookClient();
		const { rolebook } = plugin.getActions(async () => ({ data: null, error: null }), {}, {});
		expect(Object.keys(rolebook).sort()).toEqual([
			"fetchScope",
			"refreshScope",
			"register",
			"sharingClientFor",
		]);
		expect(Object.isFrozen(rolebook)).toBe(true);
		expect(typeof rolebook.refreshScope).toBe("function");
		const extended = tenancyActionsOf(rolebook);
		expect(extended).toBe(rolebook);
		expect(tenancyActionsOf(extended)).toBe(extended);
		expect(tenancyActionsOf({ rolebook })).toBe(extended);
	});

	test("found through Better Auth's per-read client proxies; old clients and fakes have none", () => {
		const server = served();
		// Every read of `client.rolebook` is a fresh proxy; the leaf actions are stable.
		expect(server.client.rolebook).not.toBe(server.client.rolebook);
		expect(server.client.rolebook.fetchScope).toBe(server.client.rolebook.fetchScope);
		expect(actionsIdentity(server.client.rolebook)).toBe(actionsIdentity(server.client.rolebook));
		const fromClient = tenancyActionsOf(server.client);
		expect(fromClient).toBeDefined();
		expect(tenancyActionsOf(server.client.rolebook)).toBe(fromClient);
		const fake = fakeActions();
		expect(tenancyActionsOf(fake.actions)).toBeUndefined();
		expect(tenancyActionsOf({ rolebook: fake.actions })).toBeUndefined();
		for (const value of [undefined, null, 1, "rolebook", {}, { rolebook: null }])
			expect(tenancyActionsOf(value)).toBeUndefined();
		const hostile = {
			get rolebook(): unknown {
				throw new Error("getter");
			},
		};
		expect(tenancyActionsOf(hostile)).toBeUndefined();
		const malformed = { fetchScope: 1 } as never;
		expect(actionsIdentity(malformed)).toBe(malformed);
	});

	test("identity needs the exact registered triple: mixed wrappers and shared prototype methods never collide", () => {
		const one = served();
		const two = served();
		const a = one.client.rolebook;
		const b = two.client.rolebook;
		const swapped = [
			{ fetchScope: a.fetchScope, sharingClientFor: b.sharingClientFor, register: b.register },
			{ fetchScope: a.fetchScope, sharingClientFor: a.sharingClientFor, register: b.register },
			{ fetchScope: a.fetchScope, sharingClientFor: b.sharingClientFor, register: a.register },
		];
		for (const wrapper of swapped) {
			expect(actionsIdentity(wrapper)).toBe(wrapper);
			expect(actionsIdentity(wrapper)).not.toBe(actionsIdentity(a));
			expect(tenancyActionsOf(wrapper)).toBeUndefined();
			expect(tenancyActionsOf({ rolebook: wrapper })).toBeUndefined();
		}
		// The exact triple, in a new plain object, is the same auth client.
		const copy = {
			fetchScope: a.fetchScope,
			sharingClientFor: a.sharingClientFor,
			register: a.register,
		};
		expect(actionsIdentity(copy)).toBe(actionsIdentity(a));
		expect(tenancyActionsOf(copy)).toBe(tenancyActionsOf(one.client));
		class Actions {
			fetchScope() {
				return Promise.resolve({ kind: "signed_out" as const });
			}
			sharingClientFor(): never {
				throw new Error("unused");
			}
			register() {
				return () => {};
			}
		}
		const first = new Actions();
		const second = new Actions();
		expect(first.fetchScope).toBe(second.fetchScope);
		expect(actionsIdentity(first)).toBe(first);
		expect(actionsIdentity(second)).toBe(second);
		const hostile = new Proxy(
			{},
			{
				get(_, key) {
					if (key === "fetchScope") return a.fetchScope;
					throw new Error(`hostile ${String(key)}`);
				},
			},
		) as never;
		expect(actionsIdentity(hostile)).toBe(hostile);
		expect(tenancyActionsOf(hostile)).toBeUndefined();
	});

	test("refreshScope() signals every controller on this auth client; one throwing does not stop the others", () => {
		const server = served();
		const extended = tenancyActionsOf(server.client);
		if (!extended) throw new Error("no extension");
		const calls: string[] = [];
		const off = [
			server.client.rolebook.register({ localChange: () => calls.push("first") }),
			server.client.rolebook.register({
				localChange: () => {
					calls.push("throws");
					throw new Error("controller failed");
				},
			}),
			server.client.rolebook.register({ localChange: () => calls.push("last") }),
		];
		extended.refreshScope();
		expect(calls).toEqual(["first", "throws", "last"]);
		for (const unregister of off) unregister();
		extended.refreshScope();
		expect(calls.length).toBe(3);
	});

	test("refreshScope() takes no workspace or tenant: any argument is refused before any signal", () => {
		const server = served();
		const extended = tenancyActionsOf(server.client);
		if (!extended) throw new Error("no extension");
		let signalled = 0;
		const off = server.client.rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		const refresh = extended.refreshScope as (...args: unknown[]) => void;
		for (const argument of ["workspace_20", { tenantId: "workspace_20" }, undefined])
			expect(() => refresh(argument)).toThrow(TypeError);
		expect(signalled).toBe(0);
		refresh();
		expect(signalled).toBe(1);
		off();
	});

	test("two auth clients are independent: one's refreshScope() never signals the other's controllers", () => {
		const one = served();
		const two = served();
		const seen: string[] = [];
		const offOne = one.client.rolebook.register({ localChange: () => seen.push("one") });
		const offTwo = two.client.rolebook.register({ localChange: () => seen.push("two") });
		tenancyActionsOf(one.client)?.refreshScope();
		expect(seen).toEqual(["one"]);
		tenancyActionsOf(two.client)?.refreshScope();
		expect(seen).toEqual(["one", "two"]);
		expect(tenancyActionsOf(one.client)).not.toBe(tenancyActionsOf(two.client));
		offOne();
		offTwo();
	});

	test("the auth client's own responses and refreshScope share one local-change mechanism", async () => {
		const plugin = rolebookClient();
		// No Better Auth atom listener: invalidation is the Better Fetch plugin's response hook.
		expect("atomListeners" in plugin).toBe(false);
		expect(changesScope("/organization/set-active")).toBe(true);
		expect(changesScope("/sign-out")).toBe(true);
		// The routes Better Auth's own client plugins signal as session changes.
		for (const path of [
			"/two-factor/verify-totp",
			"/two-factor/verify-otp",
			"/two-factor/verify-backup-code",
			"/admin/impersonate-user",
			"/admin/stop-impersonating",
			"/multi-session/set-active",
			"/multi-session/revoke",
			"/passkey/verify-authentication",
			"/passkey/verify-registration",
			"/phone-number/verify",
			"/email-otp/verify-email",
			"/verify-email",
		])
			expect([path, changesScope(path)]).toEqual([path, true]);
		// The routes that set or delete the session cookie without such a signal.
		for (const path of [
			"/siwe/verify",
			"/magic-link/verify",
			"/one-tap/callback",
			"/one-time-token/verify",
			"/delete-anonymous-user",
		])
			expect([path, changesScope(path)]).toEqual([path, true]);
		for (const path of [
			"/rolebook/scope",
			"/get-session",
			"/two-factor",
			"/admin/list-users",
			"/multi-session/list-device-sessions",
			"/passkey/generate-authenticate-options",
			"/passkey/generate-register-options",
			"/passkey/list-user-passkeys",
			"/passkey/update-passkey",
			"/siwe/nonce",
			"/one-time-token/generate",
			"/callback/google",
			"/delete-user/callback",
		])
			expect([path, changesScope(path)]).toEqual([path, false]);
		// Every `fetchPlugins` read is a fresh plugin for the next client.
		const fetchPlugins = plugin.fetchPlugins;
		expect(fetchPlugins.length).toBe(1);
		expect(fetchPlugins[0]?.id).toBe("rolebook-scope");
		plugin.getAtoms();
		const onResponse = fetchPlugins[0]?.hooks?.onResponse;
		if (onResponse === undefined) throw new Error("no response hook");
		// Pair both clients synchronously, just as Better Auth does.
		const own = plugin.fetchPlugins[0];
		expect(own).not.toBe(fetchPlugins[0]);
		const ownHook = own?.hooks?.onResponse;
		if (ownHook === undefined) throw new Error("no response hook");
		const atoms = plugin.getAtoms();
		const signal = atoms.$rolebookScopeSignal;
		// A plain Nano Stores atom: `get` and a numeric `lc`, nothing wrapped.
		expect(typeof signal.get).toBe("function");
		expect(typeof (signal as unknown as { readonly lc: unknown }).lc).toBe("number");
		expect(signal.get()).toBe(false);
		const { rolebook } = plugin.getActions(
			async () => ({ data: null, error: null }),
			{ atoms },
			{},
		);
		const seen: number[] = [];
		const off = rolebook.register({ localChange: () => seen.push(1) });
		const respond = (hook: typeof ownHook, path: string, ok = true, method = "POST") =>
			hook({
				response: new Response(null, { status: ok ? 200 : 500 }),
				request: { url: `${BASE}${path}`, baseURL: BASE, method },
			} as never);
		await respond(ownHook, "/sign-out");
		expect(seen).toEqual([1]);
		// The first client has no registered controllers.
		await respond(onResponse, "/sign-out");
		expect(seen).toEqual([1]);
		await respond(ownHook, "/rolebook/scope");
		await respond(ownHook, "/sign-out", false);
		await respond(ownHook, "/sign-out", true, "head");
		expect(seen).toEqual([1]);
		tenancyActionsOf(rolebook)?.refreshScope();
		expect(seen).toEqual([1, 1]);
		// Reading or flipping the signal atom signals nothing.
		signal.get();
		signal.set(!signal.get());
		await flush();
		expect(seen).toEqual([1, 1]);
		off();
		await respond(ownHook, "/sign-out");
		expect(seen).toEqual([1, 1]);
		signalLocalChange([]);
		const extended = extendActions(rolebook, new Set([{ localChange: () => seen.push(2) }]));
		extended.refreshScope();
		expect(seen).toEqual([1, 1, 2]);
		// `getAtoms` without a preceding `fetchPlugins` read gets its own empty set, never a guess.
		const bare = plugin.getAtoms();
		const lone = plugin.getActions(async () => ({ data: null, error: null }), { atoms: bare }, {});
		let stray = 0;
		const offLone = lone.rolebook.register({
			localChange: () => {
				stray += 1;
			},
		});
		await respond(ownHook, "/organization/set-active");
		expect(stray).toBe(0);
		expect(seen).toEqual([1, 1, 2]);
		tenancyActionsOf(lone.rolebook)?.refreshScope();
		expect(stray).toBe(1);
		offLone();
	});

	test("routePathOf: the route under the client's base URL, or nothing", () => {
		const custom = `${ORIGIN}/custom/auth`;
		for (const base of [custom, `${custom}/`, `${custom}//`]) {
			expect(routePathOf(`${custom}/sign-out`, base)).toBe("/sign-out");
			expect(routePathOf(new URL(`${custom}/sign-out?next=%2F#x`), base)).toBe("/sign-out");
			expect(routePathOf(`${custom}/organization/set-active?a=1&b=2`, base)).toBe(
				"/organization/set-active",
			);
			expect(routePathOf(custom, base)).toBe("/");
			expect(routePathOf(`${custom}/`, base)).toBe("/");
			// Another origin, a sibling prefix, a parent path or a dot-segment escape is not a route.
			expect(routePathOf(`https://elsewhere.example.test/custom/auth/sign-out`, base)).toBe(
				undefined,
			);
			expect(routePathOf(`http://tenancy.example.test/custom/auth/sign-out`, base)).toBe(undefined);
			expect(routePathOf(`${ORIGIN}/custom/auth-other/sign-out`, base)).toBe(undefined);
			expect(routePathOf(`${ORIGIN}/custom/authsign-out`, base)).toBe(undefined);
			expect(routePathOf(`${ORIGIN}/custom/sign-out`, base)).toBe(undefined);
			expect(routePathOf(`${custom}/../auth-other/sign-out`, base)).toBe(undefined);
			// A relative request under an absolute base is not this client's.
			expect(routePathOf("/custom/auth/sign-out", base)).toBe(undefined);
		}
		// A relative base compares paths alone.
		expect(routePathOf("/api/auth/sign-out?x=1", "/api/auth")).toBe("/sign-out");
		expect(routePathOf("/api/auth/sign-out", "/api/auth/")).toBe("/sign-out");
		expect(routePathOf("/api/auth-other/sign-out", "/api/auth")).toBe(undefined);
		expect(routePathOf("/sign-out", undefined)).toBe("/sign-out");
		expect(routePathOf("/sign-out", "")).toBe("/sign-out");
		// Malformed input never throws.
		const hostile = {
			toString(): string {
				throw new Error("hostile");
			},
		};
		for (const [url, base] of [
			["http://[", BASE],
			[`${BASE}/sign-out`, "http://["],
			[hostile, BASE],
			[`${BASE}/sign-out`, hostile],
		] as const) {
			expect(() => routePathOf(url, base)).not.toThrow();
			expect(routePathOf(url, base)).toBe(undefined);
		}
	});

	test("routePathOf: a relative base matches only relative requests; trailing slashes are stripped", () => {
		expect(routePathOf("https://app.test/api/auth/sign-out", "/api/auth")).toBe(undefined);
		expect(routePathOf("/api/auth/sign-out", "/api/auth")).toBe("/sign-out");
		expect(routePathOf("https://app.test/api/auth/sign-out/", "https://app.test/api/auth")).toBe(
			"/sign-out",
		);
		expect(routePathOf("https://app.test/api/auth/sign-out//", "https://app.test/api/auth/")).toBe(
			"/sign-out",
		);
		expect(routePathOf("/api/auth/organization/set-active/?x=1", "/api/auth")).toBe(
			"/organization/set-active",
		);
		expect(routePathOf("/api/auth//", "/api/auth")).toBe("/");
		// The stripped path is what `changesScope` sees; `changesScope` itself also strips.
		expect(changesScope("/sign-out/")).toBe(true);
		expect(changesScope("/sign-out//")).toBe(true);
		expect(changesScope("/organization/set-active/")).toBe(true);
		expect(changesScope("/sign-in/email/")).toBe(true);
		expect(changesScope("/")).toBe(false);
		expect(changesScope("/rolebook/scope/")).toBe(false);
	});

	test("routePathOf: placeholder hosts, network-path references and opaque origins are never routes", () => {
		// An absolute URL whose host matches a placeholder used internally is still absolute:
		// against a relative base it is not this client's route, whichever placeholder it names.
		for (const host of ["rolebook.invalid", "a.invalid", "b.invalid"])
			expect(routePathOf(`http://${host}/api/auth/sign-out`, "/api/auth")).toBe(undefined);
		expect(routePathOf("/api/auth/sign-out", "http://rolebook.invalid/api/auth")).toBe(undefined);
		expect(routePathOf("/api/auth/sign-out", "http://a.invalid/api/auth")).toBe(undefined);
		expect(routePathOf("/api/auth/sign-out", "http://b.invalid/api/auth")).toBe(undefined);
		// Network-path references adopt their own host: refused under relative and absolute bases.
		for (const url of [
			"//app.test/api/auth/sign-out",
			"//rolebook.invalid/api/auth/sign-out",
			"//a.invalid/api/auth/sign-out",
			"//b.invalid/api/auth/sign-out",
			"\\\\app.test\\api\\auth\\sign-out",
		])
			for (const base of ["/api/auth", "http://app.test/api/auth"])
				expect({ url, base, route: routePathOf(url, base) }).toEqual({
					url,
					base,
					route: undefined,
				});
		// Opaque-origin URLs are never routes, as target or as base.
		expect(routePathOf("mailto:user@example.com", "/api/auth")).toBe(undefined);
		expect(routePathOf("data:text/plain,hi", "/api/auth")).toBe(undefined);
		expect(routePathOf("/api/auth/sign-out", "mailto:user@example.com")).toBe(undefined);
		// The controls still resolve.
		expect(routePathOf("/api/auth/sign-out", "/api/auth")).toBe("/sign-out");
		expect(routePathOf("http://app.test/api/auth/sign-out", "http://app.test/api/auth")).toBe(
			"/sign-out",
		);
	});

	for (const base of [`${ORIGIN}/custom/auth`, `${ORIGIN}/custom/auth/`])
		test(`only an OK, non-HEAD scope-changing response under the base URL invalidates (${base})`, async () => {
			const server = served(WIRE.boundScope, rolebookClient(), base);
			let signalled = 0;
			const off = server.client.rolebook.register({
				localChange: () => {
					signalled += 1;
				},
			});
			const $fetch = server.client.$fetch as (
				url: string,
				options?: Record<string, unknown>,
			) => Promise<{ readonly error: unknown }>;
			const steps: readonly (readonly [string, () => Promise<unknown>, number])[] = [
				["signOut()", () => server.client.signOut(), 1],
				[
					"signOut() with disableSignal",
					() => server.client.signOut({ fetchOptions: { disableSignal: true } } as never),
					1,
				],
				["$fetch /sign-out", () => $fetch("/sign-out", { method: "POST" }), 1],
				["$fetch with a query", () => $fetch("/sign-out?next=%2Fhome", { method: "POST" }), 1],
				[
					"$fetch /organization/set-active",
					() => $fetch("/organization/set-active", { method: "POST", body: {} }),
					1,
				],
				["HEAD", () => $fetch("/sign-out", { method: "HEAD" }), 0],
				["400", () => $fetch("/sign-out?status=400", { method: "POST" }), 0],
				["500", () => $fetch("/sign-out?status=500", { method: "POST" }), 0],
				[
					"another origin",
					() => $fetch("https://elsewhere.example.test/custom/auth/sign-out", { method: "POST" }),
					0,
				],
				[
					"a sibling prefix",
					() => $fetch(`${ORIGIN}/custom/auth-other/sign-out`, { method: "POST" }),
					0,
				],
				["a route named in the query", () => $fetch("/rolebook/scope?then=/sign-out"), 0],
				["discovery", () => server.client.rolebook.fetchScope(), 0],
			];
			for (const [label, step, expected] of steps) {
				const before = signalled;
				await step();
				expect({ label, signalled: signalled - before }).toEqual({ label, signalled: expected });
			}
			const total = signalled;
			await Bun.sleep(30);
			expect(signalled).toBe(total);
			off();
		});

	test("reading any client's signal atom, succeeding or throwing, never invalidates any client", async () => {
		const shared = rolebookClient();
		const one = served(WIRE.boundScope, shared);
		const two = served(WIRE.boundScope, shared);
		const seen: string[] = [];
		const offOne = one.client.rolebook.register({ localChange: () => seen.push("one") });
		const offTwo = two.client.rolebook.register({ localChange: () => seen.push("two") });
		for (const lifecycle of [onStart, onMount])
			for (const server of [one, two])
				for (const name of ["$rolebookScopeSignal", "$activeOrgSignal", "$sessionSignal"]) {
					const signal = atomsOf(server.client)[name] as ReadableAtom<boolean>;
					signal.get();
					const boom = new Error(`${name} listener`);
					const off = lifecycle(signal, () => {
						atomsOf(one.client).$rolebookScopeSignal?.get();
						atomsOf(two.client).$rolebookScopeSignal?.get();
						throw boom;
					});
					let thrown: unknown;
					try {
						signal.get();
					} catch (error) {
						thrown = error;
					}
					off();
					expect(thrown === undefined || thrown === boom).toBe(true);
				}
		const unsubscribe = atomsOf(one.client).$rolebookScopeSignal?.subscribe(() => {});
		unsubscribe?.();
		await Bun.sleep(30);
		expect(seen).toEqual([]);
		offOne();
		offTwo();
	});

	test("a minimal, fake or hostile store has no signal; refreshScope still works", () => {
		const plugin = rolebookClient();
		const hostile = {
			get atoms(): unknown {
				throw new Error("getter");
			},
		};
		for (const store of [
			undefined,
			null,
			{},
			{ atoms: {} },
			{ atoms: { $rolebookScopeSignal: 1 } },
			hostile,
		]) {
			const { rolebook } = plugin.getActions(async () => ({ data: null, error: null }), store, {});
			let seen = 0;
			const off = rolebook.register({
				localChange: () => {
					seen += 1;
				},
			});
			tenancyActionsOf(rolebook)?.refreshScope();
			expect(seen).toBe(1);
			off();
		}
	});

	test("one rolebookClient() shared by two auth clients: each client's refresh and scope calls signal only its own controllers, at once", async () => {
		const shared = rolebookClient();
		const one = served(WIRE.boundScope, shared);
		const two = served(WIRE.boundScope, shared);
		const seen: string[] = [];
		const offOne = one.client.rolebook.register({ localChange: () => seen.push("one") });
		const offTwo = two.client.rolebook.register({ localChange: () => seen.push("two") });
		expect(actionsIdentity(one.client.rolebook)).not.toBe(actionsIdentity(two.client.rolebook));
		expect(tenancyActionsOf(one.client)).not.toBe(tenancyActionsOf(two.client));
		tenancyActionsOf(one.client)?.refreshScope();
		expect(seen).toEqual(["one"]);
		tenancyActionsOf(two.client)?.refreshScope();
		expect(seen).toEqual(["one", "two"]);
		// Signalled before the call's promise resolves: no wait for Better Auth's 10 ms flip.
		const signedOut = await one.client.signOut();
		expect(signedOut.error).toBeNull();
		expect(seen).toEqual(["one", "two", "one"]);
		const switched = await one.client.organization.setActive({ organizationId: "org_2" });
		expect(switched.error).toBeNull();
		expect(seen).toEqual(["one", "two", "one", "one"]);
		// And the other way round: client two's own calls reach only client two.
		await two.client.organization.setActive({ organizationId: "org_2" });
		expect(seen).toEqual(["one", "two", "one", "one", "two"]);
		await two.client.signOut();
		expect(seen).toEqual(["one", "two", "one", "one", "two", "two"]);
		// The delayed flips that follow signal nothing more, to either client.
		await Bun.sleep(30);
		expect(seen).toEqual(["one", "two", "one", "one", "two", "two"]);
		offOne();
		offTwo();
	});

	test("two rapid setActive() calls are two synchronous invalidations", async () => {
		const server = served();
		let signalled = 0;
		const off = server.client.rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		await server.client.organization.setActive({ organizationId: "org_2" });
		expect(signalled).toBe(1);
		await server.client.organization.setActive({ organizationId: "org_3" });
		expect(signalled).toBe(2);
		await Promise.all([
			server.client.organization.setActive({ organizationId: "org_4" }),
			server.client.organization.setActive({ organizationId: "org_5" }),
		]);
		expect(signalled).toBe(4);
		await Bun.sleep(30);
		expect(signalled).toBe(4);
		off();
	});

	test("a controller is verifying the moment signOut() or setActive() resolves, and only its own", async () => {
		const shared = rolebookClient();
		const server = served(WIRE.boundScope, shared);
		const other = served(WIRE.boundScope, shared);
		const controller = createScopeController({
			rolebook: server.client.rolebook,
			env: environment().env,
		});
		const bystander = createScopeController({
			rolebook: other.client.rolebook,
			env: environment().env,
		});
		controller.start();
		bystander.start();
		await Bun.sleep(5);
		expect(controller.getSnapshot().status).toBe("ready");
		expect(bystander.getSnapshot().status).toBe("ready");
		await server.client.signOut();
		expect(controller.getSnapshot().status).toBe("verifying");
		expect(bystander.getSnapshot().status).toBe("ready");
		await Bun.sleep(5);
		expect(controller.getSnapshot().status).toBe("ready");
		await server.client.organization.setActive({ organizationId: "org_2" });
		expect(controller.getSnapshot().status).toBe("verifying");
		expect(bystander.getSnapshot().status).toBe("ready");
		await other.client.organization.setActive({ organizationId: "org_2" });
		expect(bystander.getSnapshot().status).toBe("verifying");
		controller.stop();
		bystander.stop();
		await flush();
	});

	/** Two started controllers, A and B, on two auth clients built from one shared plugin. */
	async function startedPair(optionsA: Parameters<typeof served>[3] = {}) {
		const shared = rolebookClient();
		const a = served(WIRE.boundScope, shared, BASE, optionsA);
		const b = served(WIRE.boundScope, shared);
		const controllerA = createScopeController({
			rolebook: a.client.rolebook,
			env: environment().env,
		});
		const controllerB = createScopeController({
			rolebook: b.client.rolebook,
			env: environment().env,
		});
		const statusesB: string[] = [];
		const offB = controllerB.subscribe(() => statusesB.push(controllerB.getSnapshot().status));
		controllerA.start();
		controllerB.start();
		await Bun.sleep(5);
		expect(controllerA.getSnapshot().status).toBe("ready");
		expect(controllerB.getSnapshot().status).toBe("ready");
		statusesB.length = 0;
		return {
			a,
			b,
			controllerA,
			controllerB,
			statusesB,
			stop() {
				offB();
				controllerA.stop();
				controllerB.stop();
			},
		};
	}

	function call(
		client: ReturnType<typeof served>["client"],
		trigger: "signOut" | "setActive",
		onSuccess?: () => void,
	): Promise<unknown> {
		const fetchOptions = onSuccess === undefined ? undefined : { onSuccess };
		return trigger === "signOut"
			? client.signOut(fetchOptions === undefined ? undefined : { fetchOptions })
			: client.organization.setActive({
					organizationId: "org_2",
					...(fetchOptions === undefined ? {} : { fetchOptions }),
				});
	}

	async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
		try {
			await promise;
		} catch (error) {
			return error;
		}
		return undefined;
	}

	/**
	 * Better Auth's own signals that `signOut()` and `setActive()` read in their `onSuccess`, and
	 * whether a lifecycle listener on them can run there. Better Auth 1.7 subscribes to
	 * `$sessionSignal` permanently (`getSessionAtom`), so its reads start nothing and its lifecycle
	 * listeners never run inside the call; `$activeOrgSignal` has no subscriber until one mounts.
	 */
	const BETTER_AUTH_SIGNALS = [
		["$activeOrgSignal", true],
		["$sessionSignal", false],
	] as const;

	for (const trigger of ["signOut", "setActive"] as const) {
		for (const lifecycle of ["onStart", "onMount"] as const)
			for (const [name, fires] of BETTER_AUTH_SIGNALS)
				test(`a throwing ${lifecycle} listener on Better Auth's ${name} during ${trigger}(): A is already verifying, reads once, B is untouched`, async () => {
					const pair = await startedPair();
					const signal = atomsOf(pair.a.client)[name] as ReadableAtom<boolean>;
					const boom = new Error(`${lifecycle} ${name} failed`);
					let ran = 0;
					const off = (lifecycle === "onStart" ? onStart : onMount)(signal, () => {
						ran += 1;
						// Reads of both clients' signals inside the listener change nothing.
						atomsOf(pair.b.client).$rolebookScopeSignal?.get();
						atomsOf(pair.b.client).$activeOrgSignal?.get();
						atomsOf(pair.a.client).$rolebookScopeSignal?.get();
						throw boom;
					});
					const rejected = await rejectionOf(call(pair.a.client, trigger));
					expect(rejected).toBe(fires ? boom : undefined);
					expect(ran).toBe(fires ? 1 : 0);
					expect(pair.controllerA.getSnapshot().status).toBe("verifying");
					expect(pair.controllerB.getSnapshot().status).toBe("ready");
					await Bun.sleep(30);
					expect(pair.controllerA.getSnapshot().status).toBe("ready");
					expect(pair.controllerB.getSnapshot().status).toBe("ready");
					expect(discoveries(pair.a)).toBe(2);
					expect(discoveries(pair.b)).toBe(1);
					expect(pair.statusesB).toEqual([]);
					off();
					pair.stop();
					await flush();
				});

		test(`a throwing per-request onSuccess during ${trigger}(): A is already verifying, reads once, B is untouched`, async () => {
			const pair = await startedPair();
			const boom = new Error("onSuccess failed");
			let ran = 0;
			const rejected = await rejectionOf(
				call(pair.a.client, trigger, () => {
					ran += 1;
					// The response hook ran before any onSuccess: A already left `ready`.
					expect(pair.controllerA.getSnapshot().status).toBe("verifying");
					atomsOf(pair.b.client).$rolebookScopeSignal?.get();
					throw boom;
				}),
			);
			expect(rejected).toBe(boom);
			expect(ran).toBe(1);
			expect(pair.controllerA.getSnapshot().status).toBe("verifying");
			expect(pair.controllerB.getSnapshot().status).toBe("ready");
			await Bun.sleep(30);
			expect(pair.controllerA.getSnapshot().status).toBe("ready");
			expect(discoveries(pair.a)).toBe(2);
			expect(discoveries(pair.b)).toBe(1);
			expect(pair.statusesB).toEqual([]);
			pair.stop();
			await flush();
		});
	}

	for (const trigger of ["signOut", "setActive"] as const)
		for (const lifecycle of ["onStart", "onMount"] as const)
			for (const name of ["$rolebookScopeSignal", "$activeOrgSignal"] as const)
				for (const via of ["listener", "subscriber"] as const)
					test(`a throwing nested read of bystander B's ${name} from A's ${via} (${lifecycle}, ${trigger}()) refreshes only A`, async () => {
						const pair = await startedPair();
						const signalB = atomsOf(pair.b.client)[name] as ReadableAtom<boolean>;
						const boom = new Error(`B's ${name} ${lifecycle} failed`);
						let nested = 0;
						const offB = (lifecycle === "onStart" ? onStart : onMount)(signalB, () => {
							nested += 1;
							throw boom;
						});
						let off: () => void;
						if (via === "listener") {
							off = (lifecycle === "onStart" ? onStart : onMount)(
								atomsOf(pair.a.client).$activeOrgSignal as ReadableAtom<boolean>,
								() => {
									signalB.get();
								},
							);
						} else {
							off = pair.controllerA.subscribe(() => {
								if (pair.controllerA.getSnapshot().status === "verifying") signalB.get();
							});
						}
						const rejected = await rejectionOf(call(pair.a.client, trigger));
						// Through a Better Auth listener the nested error is the call's; a subscriber's is not.
						expect(rejected).toBe(via === "listener" ? boom : undefined);
						expect(nested).toBe(1);
						expect(pair.controllerA.getSnapshot().status).toBe("verifying");
						expect(pair.controllerB.getSnapshot().status).toBe("ready");
						await Bun.sleep(30);
						expect(pair.controllerA.getSnapshot().status).toBe("ready");
						expect(pair.controllerB.getSnapshot().status).toBe("ready");
						expect(discoveries(pair.a)).toBe(2);
						expect(discoveries(pair.b)).toBe(1);
						expect(pair.statusesB).toEqual([]);
						off();
						offB();
						pair.stop();
						await flush();
					});

	for (const trigger of ["signOut", "setActive", "refreshScope"] as const)
		test(`a throwing subscriber on A while verifying (${trigger}): later subscribers run, the timeout is armed, the read runs and settles; B is untouched`, async () => {
			const shared = rolebookClient();
			const a = served(WIRE.boundScope, shared);
			const b = served(WIRE.boundScope, shared);
			// A's actions, with a switch that holds A's next scope reads forever.
			let hold = false;
			let attempts = 0;
			const real = a.client.rolebook;
			const actionsA = {
				fetchScope: (signal?: AbortSignal) => {
					attempts += 1;
					return hold ? new Promise<never>(() => {}) : real.fetchScope(signal);
				},
				sharingClientFor: real.sharingClientFor,
				register: real.register,
			};
			const controllerA = createScopeController({
				rolebook: actionsA,
				env: environment().env,
				timeoutMs: 20,
			});
			const controllerB = createScopeController({
				rolebook: b.client.rolebook,
				env: environment().env,
			});
			controllerA.start();
			controllerB.start();
			await Bun.sleep(5);
			expect(controllerA.getSnapshot().status).toBe("ready");
			expect(controllerB.getSnapshot().status).toBe("ready");
			const statusesB: string[] = [];
			const offStatusB = controllerB.subscribe(() =>
				statusesB.push(controllerB.getSnapshot().status),
			);
			const signalB = atomsOf(b.client).$rolebookScopeSignal as ReadableAtom<boolean>;
			const offThrow = onStart(signalB, () => {
				throw new Error("B's signal failed");
			});
			const order: string[] = [];
			const offs = [
				controllerA.subscribe(() => {
					order.push("first");
					throw new Error("subscriber failed");
				}),
				controllerA.subscribe(() => {
					order.push("reads B");
					signalB.get();
				}),
				controllerA.subscribe(() => order.push(`last:${controllerA.getSnapshot().status}`)),
			];
			const trip = async () => {
				if (trigger === "refreshScope") tenancyActionsOf(a.client)?.refreshScope();
				else expect(await rejectionOf(call(a.client, trigger))).toBeUndefined();
			};

			// The read runs and settles.
			await trip();
			expect(order).toEqual(["first", "reads B", "last:verifying"]);
			expect(controllerA.getSnapshot().status).toBe("verifying");
			expect(attempts).toBe(2);
			await Bun.sleep(30);
			expect(controllerA.getSnapshot().status).toBe("ready");
			expect(order).toEqual([
				"first",
				"reads B",
				"last:verifying",
				"first",
				"reads B",
				"last:ready",
			]);
			expect(discoveries(a)).toBe(2);

			// A read that never answers: the timeout was armed, so A is never stranded in verifying.
			hold = true;
			order.length = 0;
			await trip();
			expect(order).toEqual(["first", "reads B", "last:verifying"]);
			expect(attempts).toBe(3);
			await Bun.sleep(50);
			const timedOut = controllerA.getSnapshot();
			expect(timedOut.status === "unavailable" && timedOut.code).toBe("NETWORK");
			expect(order).toEqual([
				"first",
				"reads B",
				"last:verifying",
				"first",
				"reads B",
				"last:unavailable",
			]);

			expect(controllerB.getSnapshot().status).toBe("ready");
			expect(discoveries(b)).toBe(1);
			expect(statusesB).toEqual([]);
			for (const off of offs) off();
			offThrow();
			offStatusB();
			controllerA.stop();
			controllerB.stop();
			await flush();
		});

	/** A started controller on `server`, and its scope reads so far. */
	async function startedOn(server: ReturnType<typeof served>) {
		const controller = createScopeController({
			rolebook: server.client.rolebook,
			env: environment().env,
		});
		controller.start();
		await Bun.sleep(5);
		expect(controller.getSnapshot().status).toBe("ready");
		return controller;
	}

	for (const trigger of ["signOut", "setActive"] as const)
		for (const where of ["per-request", "global"] as const)
			test(`a throwing ${where} onResponse during ${trigger}(): A is verifying the moment the transport resolves, reads once, B is untouched`, async () => {
				const boom = new Error(`${where} onResponse failed`);
				let armed = false;
				let ran = 0;
				let pair: Awaited<ReturnType<typeof startedPair>> | undefined;
				const throwing = () => {
					if (!armed) return;
					armed = false;
					ran += 1;
					// Every onResponse runs after the transport resolved: A already left `ready`.
					expect(pair?.controllerA.getSnapshot().status).toBe("verifying");
					expect(pair?.controllerB.getSnapshot().status).toBe("ready");
					atomsOf(pair?.b.client).$rolebookScopeSignal?.get();
					throw boom;
				};
				pair = await startedPair(
					where === "global" ? { fetchOptions: { onResponse: throwing } } : {},
				);
				const fetchOptions = where === "per-request" ? { onResponse: throwing } : undefined;
				armed = true;
				const rejected = await rejectionOf(
					trigger === "signOut"
						? pair.a.client.signOut(fetchOptions === undefined ? undefined : { fetchOptions })
						: pair.a.client.organization.setActive({
								organizationId: "org_2",
								...(fetchOptions === undefined ? {} : { fetchOptions }),
							}),
				);
				expect(rejected).toBe(boom);
				expect(ran).toBe(1);
				expect(pair.controllerA.getSnapshot().status).toBe("verifying");
				expect(pair.controllerB.getSnapshot().status).toBe("ready");
				await Bun.sleep(30);
				expect(pair.controllerA.getSnapshot().status).toBe("ready");
				expect(pair.controllerB.getSnapshot().status).toBe("ready");
				expect(discoveries(pair.a)).toBe(2);
				expect(discoveries(pair.b)).toBe(1);
				expect(pair.statusesB).toEqual([]);
				pair.stop();
				await flush();
			});

	test("the transport wrapper calls the custom fetch detached, else globalThis.fetch, else window.fetch, as methods", async () => {
		const plugin = rolebookClient();
		const [fetchPlugin] = plugin.fetchPlugins;
		const { rolebook } = plugin.getActions(
			async () => ({ data: null, error: null }),
			{ atoms: plugin.getAtoms() },
			{},
		);
		let signalled = 0;
		const off = rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		const init = fetchPlugin?.init;
		if (init === undefined) throw new Error("no init");
		const receivers: unknown[] = [];
		const answer = function (this: unknown) {
			receivers.push(this);
			return Promise.resolve(new Response(null, { status: 200 }));
		};
		const transportOf = async (options: Record<string, unknown>) => {
			const prepared = await init(`${BASE}/sign-out`, options as never);
			const impl = prepared.options?.customFetchImpl;
			if (impl === undefined) throw new Error("no transport");
			expect(prepared.url).toBe(`${BASE}/sign-out`);
			return impl;
		};
		// Better Auth's own default: a detached custom implementation, never bound to the options.
		const custom = await transportOf({ baseURL: BASE, customFetchImpl: answer });
		await custom(`${BASE}/sign-out`, { method: "POST" });
		expect(receivers).toEqual([undefined]);
		expect(signalled).toBe(1);
		const originalFetch = globalThis.fetch;
		const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
		try {
			globalThis.fetch = answer as unknown as typeof fetch;
			const global = await transportOf({ baseURL: BASE, method: "POST" });
			await global(new Request(`${BASE}/organization/set-active`, { method: "POST" }));
			expect(receivers.at(-1)).toBe(globalThis);
			expect(signalled).toBe(2);
			const fakeWindow = { fetch: answer };
			Object.defineProperty(globalThis, "window", { value: fakeWindow, configurable: true });
			(globalThis as { fetch?: unknown }).fetch = undefined;
			const fallback = await transportOf({ baseURL: BASE });
			await fallback(`${BASE}/sign-out`, { method: "POST" });
			expect(receivers.at(-1)).toBe(fakeWindow);
			expect(signalled).toBe(3);
			Object.defineProperty(globalThis, "window", { value: undefined, configurable: true });
			const none = await transportOf({ baseURL: BASE });
			const missing = await rejectionOf(none(`${BASE}/sign-out`));
			expect(missing instanceof Error && missing.message).toBe("No fetch implementation found");
			expect(signalled).toBe(3);
		} finally {
			globalThis.fetch = originalFetch;
			if (windowDescriptor === undefined) delete (globalThis as { window?: unknown }).window;
			else Object.defineProperty(globalThis, "window", windowDescriptor);
		}
		off();
	});

	/**
	 * Better Fetch 1.3.3 clones the response for `onSuccess` and `onError` after it has read the
	 * body when `hookOptions.cloneResponse` is set, so such a call rejects with a `TypeError` once
	 * the response hooks have run. That rejection is Better Fetch's own; the invalidation precedes it.
	 */
	function clonedRejection(rejected: unknown, cloned: boolean): boolean {
		return rejected === undefined || (cloned && rejected instanceof TypeError);
	}

	test("each scope-changing response invalidates exactly once, with or without hookOptions.cloneResponse", async () => {
		// Per request only: a client-wide `cloneResponse` fails every successful read in Better Fetch.
		const server = served();
		const $fetch = server.client.$fetch as (
			url: string,
			options?: Record<string, unknown>,
		) => Promise<{ readonly error: unknown }>;
		let signalled = 0;
		const off = server.client.rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		const controller = await startedOn(server);
		const clone = { hookOptions: { cloneResponse: true } };
		const steps: readonly (readonly [string, () => Promise<unknown>])[] = [
			["signOut()", () => server.client.signOut()],
			["signOut() cloned", () => server.client.signOut({ fetchOptions: clone })],
			["setActive()", () => server.client.organization.setActive({ organizationId: "org_2" })],
			[
				"setActive() cloned",
				() =>
					server.client.organization.setActive({ organizationId: "org_2", fetchOptions: clone }),
			],
			["$fetch", () => $fetch("/sign-out", { method: "POST" })],
			["$fetch cloned", () => $fetch("/sign-out", { method: "POST", ...clone })],
		];
		for (const [label, step] of steps) {
			const before = signalled;
			const reads = discoveries(server);
			const dispatched = deferred<undefined>();
			server.interceptDiscovery(() => {
				dispatched.resolve(undefined);
				return undefined;
			});
			const cloned = label.endsWith("cloned");
			expect({ label, rejected: clonedRejection(await rejectionOf(step()), cloned) }).toEqual({
				label,
				rejected: true,
			});
			expect({ label, signalled: signalled - before }).toEqual({ label, signalled: 1 });
			expect(controller.getSnapshot().status).toBe("verifying");
			// Better Fetch awaits each onRequest hook before dispatching the read.
			await dispatched.promise;
			expect({ label, reads: discoveries(server) - reads }).toEqual({ label, reads: 1 });
			await Bun.sleep(5);
			expect({ label, reads: discoveries(server) - reads }).toEqual({ label, reads: 1 });
			expect(controller.getSnapshot().status).toBe("ready");
		}
		controller.stop();
		off();
		await flush();
	});

	test("an onResponse hook that replaces the transport's answer: a 500 made OK invalidates once; an OK made 500 was already signalled once", async () => {
		const server = served();
		const $fetch = server.client.$fetch as (
			url: string,
			options?: Record<string, unknown>,
		) => Promise<{ readonly error: unknown }>;
		let signalled = 0;
		const off = server.client.rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		const ok = () => server.json({ success: true });
		const refused = () => server.json({ error: { code: "REFUSED", message: "Refused" } }, 500);
		const steps: readonly (readonly [string, Record<string, unknown>, number, boolean])[] = [
			["500 made OK", { onResponse: () => ok() }, 1, false],
			[
				"500 made OK, cloned",
				{ onResponse: () => ok(), hookOptions: { cloneResponse: true } },
				1,
				false,
			],
			["500 made OK as context", { onResponse: () => ({ response: ok() }) }, 1, false],
			["OK made 500", { onResponse: () => refused() }, 1, true],
			["500 kept", {}, 0, true],
		];
		for (const [label, options, expected, failed] of steps) {
			const before = signalled;
			const status = label.startsWith("OK") ? "200" : "500";
			const cloned = "hookOptions" in options;
			let result: { readonly error: unknown } | undefined;
			const rejected = await rejectionOf(
				$fetch(`/sign-out?status=${status}`, { method: "POST", ...options }).then((answer) => {
					result = answer;
				}),
			);
			expect({ label, rejected: clonedRejection(rejected, cloned) }).toEqual({
				label,
				rejected: true,
			});
			if (result !== undefined)
				expect({ label, failed: result.error !== null }).toEqual({ label, failed });
			expect({ label, signalled: signalled - before }).toEqual({ label, signalled: expected });
		}
		off();
	});

	/**
	 * A client plugin whose `getAtoms()` builds `depth` more nested auth clients, each sharing
	 * `shared` and placed `order` relative to it; every built server lands in `built`, outermost first.
	 */
	function nesting(
		shared: ReturnType<typeof rolebookClient>,
		depth: number,
		order: "before" | "after",
		built: ReturnType<typeof served>[],
	): unknown {
		return {
			id: `nested-sibling-${depth}`,
			getAtoms: () => {
				const index = built.length;
				built.push(undefined as never);
				const inner =
					depth > 1 ? [nesting(shared, depth - 1, order, built)] : ([] as readonly unknown[]);
				built[index] = served(WIRE.boundScope, shared, BASE, { [order]: inner });
				return {};
			},
		};
	}

	for (const order of ["before", "after"] as const)
		test(`reentrant client initialization (sibling ${order} the shared plugin): every nested client invalidates only its own controllers`, async () => {
			const shared = rolebookClient();
			const inner: ReturnType<typeof served>[] = [];
			const outer = served(WIRE.boundScope, shared, BASE, {
				[order]: [nesting(shared, 2, order, inner)],
			});
			const servers = [outer, ...inner];
			expect(servers.length).toBe(3);
			const atoms = servers.map((server) => atomsOf(server.client).$rolebookScopeSignal);
			expect(new Set(atoms).size).toBe(3);
			const seen: number[][] = servers.map(() => []);
			const offs = servers.map((server, index) =>
				server.client.rolebook.register({ localChange: () => seen[index]?.push(1) }),
			);
			const controllers = await Promise.all(servers.map((server) => startedOn(server)));
			for (const [index, server] of servers.entries())
				for (const trigger of ["signOut", "setActive"] as const) {
					const before = seen.map((list) => list.length);
					const reads = servers.map((each) => discoveries(each));
					expect(await rejectionOf(call(server.client, trigger))).toBeUndefined();
					for (const [other, controller] of controllers.entries()) {
						const own = other === index;
						expect({
							index,
							other,
							trigger,
							signalled: (seen[other]?.length ?? 0) - (before[other] ?? 0),
						}).toEqual({ index, other, trigger, signalled: own ? 1 : 0 });
						expect({
							index,
							other,
							trigger,
							reads: discoveries(servers[other] as ReturnType<typeof served>) - (reads[other] ?? 0),
						}).toEqual({ index, other, trigger, reads: own ? 1 : 0 });
						expect(controller.getSnapshot().status).toBe(own ? "verifying" : "ready");
					}
					await Bun.sleep(5);
					for (const controller of controllers)
						expect(controller.getSnapshot().status).toBe("ready");
				}
			for (const controller of controllers) controller.stop();
			for (const off of offs) off();
			await flush();
		});

	/**
	 * A sibling placed before the shared plugin whose `getAtoms()` breaks the pairing between
	 * `fetchPlugins` reads and `getAtoms` calls: either a nested `createAuthClient()` that reads
	 * the shared plugin's `fetchPlugins` and then throws before its `getAtoms` runs (the error is
	 * caught here), or a stray read of the shared plugin's `fetchPlugins`. Either way an abandoned
	 * controller set is what the outer client's `getAtoms` adopts; the runtime scope-read binding
	 * must still wire the outer client's transport to its own controllers.
	 */
	function pairingSaboteur(
		shared: ReturnType<typeof rolebookClient>,
		mode: "throwing" | "stray",
		probe: { nestedThrew: number },
	): unknown {
		return {
			id: `pairing-saboteur-${mode}`,
			getAtoms: () => {
				if (mode === "stray") void shared.fetchPlugins;
				else
					try {
						createAuthClient({
							baseURL: BASE,
							plugins: [
								{
									id: "throws-before-shared",
									getAtoms: () => {
										throw new Error("nested client failed");
									},
								},
								shared,
							] as never,
						});
					} catch {
						probe.nestedThrew += 1;
					}
				return {};
			},
		};
	}

	/** Two started controllers on an explicit shared plugin, A built with `optionsA`. */
	async function startedPairOn(
		shared: ReturnType<typeof rolebookClient>,
		a: ReturnType<typeof served>,
	) {
		const b = served(WIRE.boundScope, shared);
		const controllerA = createScopeController({
			rolebook: a.client.rolebook,
			env: environment().env,
		});
		const controllerB = createScopeController({
			rolebook: b.client.rolebook,
			env: environment().env,
		});
		const statusesB: string[] = [];
		const offB = controllerB.subscribe(() => statusesB.push(controllerB.getSnapshot().status));
		controllerA.start();
		controllerB.start();
		await Bun.sleep(5);
		expect(controllerA.getSnapshot().status).toBe("ready");
		expect(controllerB.getSnapshot().status).toBe("ready");
		statusesB.length = 0;
		return {
			a,
			b,
			controllerA,
			controllerB,
			statusesB,
			stop() {
				offB();
				controllerA.stop();
				controllerB.stop();
			},
		};
	}

	for (const mode of ["throwing", "stray"] as const)
		for (const trigger of ["signOut", "setActive"] as const)
			test(`a ${mode} mispairing of the shared plugin during client construction: ${trigger}() still invalidates the outer client at once, reads once, B is untouched`, async () => {
				const shared = rolebookClient();
				const probe = { nestedThrew: 0 };
				const a = served(WIRE.boundScope, shared, BASE, {
					before: [pairingSaboteur(shared, mode, probe)],
				});
				expect(probe.nestedThrew).toBe(mode === "throwing" ? 1 : 0);
				const pair = await startedPairOn(shared, a);
				expect(await rejectionOf(call(pair.a.client, trigger))).toBeUndefined();
				expect(pair.controllerA.getSnapshot().status).toBe("verifying");
				expect(pair.controllerB.getSnapshot().status).toBe("ready");
				expect(discoveries(pair.a)).toBe(2);
				expect(discoveries(pair.b)).toBe(1);
				await Bun.sleep(30);
				expect(pair.controllerA.getSnapshot().status).toBe("ready");
				expect(pair.controllerB.getSnapshot().status).toBe("ready");
				expect(discoveries(pair.a)).toBe(2);
				expect(discoveries(pair.b)).toBe(1);
				expect(pair.statusesB).toEqual([]);
				pair.stop();
				await flush();
			});

	/** A client plugin whose single fetch plugin rewrites the request after `rolebook-scope`. */
	function laterFetchPlugin(
		id: string,
		init: (
			url: string,
			opts: Record<string, unknown>,
		) => { url: string; options: Record<string, unknown> },
	): unknown {
		return { id, fetchPlugins: [{ id, name: id, init }] };
	}

	for (const mode of ["replaces transport", "rewrites baseURL"] as const)
		for (const trigger of ["signOut", "setActive"] as const)
			test(`a later fetch plugin that ${mode}, with a throwing per-request onResponse during ${trigger}(): A is verifying before onResponse throws, reads once, B is untouched`, async () => {
				const shared = rolebookClient();
				let transport:
					| ((input: string | URL | Request, init?: RequestInit) => Promise<Response>)
					| undefined;
				const later =
					mode === "replaces transport"
						? laterFetchPlugin("replaces-transport", (url, opts) => ({
								url,
								options: {
									...opts,
									customFetchImpl: (input: string | URL | Request, init?: RequestInit) => {
										if (transport === undefined) throw new Error("transport not set");
										return transport(input, init);
									},
								},
							}))
						: laterFetchPlugin("rewrites-base", (url, opts) => ({
								url,
								options: { ...opts, baseURL: BASE },
							}));
				const a = served(
					WIRE.boundScope,
					shared,
					mode === "rewrites baseURL" ? `${ORIGIN}/other` : BASE,
					{
						after: [later],
					},
				);
				transport = a.fetch;
				const pair = await startedPairOn(shared, a);
				const boom = new Error("per-request onResponse failed");
				let ran = 0;
				const throwing = () => {
					ran += 1;
					expect(pair.controllerA.getSnapshot().status).toBe("verifying");
					expect(pair.controllerB.getSnapshot().status).toBe("ready");
					throw boom;
				};
				const rejected = await rejectionOf(
					trigger === "signOut"
						? pair.a.client.signOut({ fetchOptions: { onResponse: throwing } })
						: pair.a.client.organization.setActive({
								organizationId: "org_2",
								fetchOptions: { onResponse: throwing },
							}),
				);
				expect(rejected).toBe(boom);
				expect(ran).toBe(1);
				expect(pair.controllerA.getSnapshot().status).toBe("verifying");
				expect(pair.controllerB.getSnapshot().status).toBe("ready");
				await Bun.sleep(30);
				expect(pair.controllerA.getSnapshot().status).toBe("ready");
				expect(discoveries(pair.a)).toBe(2);
				expect(discoveries(pair.b)).toBe(1);
				expect(pair.statusesB).toEqual([]);
				pair.stop();
				await flush();
			});

	test("a later fetch plugin that rewrites baseURL signals exactly once when onResponse returns normally, untagged signals bind nothing", async () => {
		const shared = rolebookClient();
		const a = served(WIRE.boundScope, shared, `${ORIGIN}/other`, {
			after: [
				laterFetchPlugin("rewrites-base-once", (url, opts) => ({
					url,
					options: { ...opts, baseURL: BASE },
				})),
			],
		});
		const pair = await startedPairOn(shared, a);
		let signalled = 0;
		const off = pair.a.client.rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		const $fetch = pair.a.client.$fetch as (
			url: string,
			options?: Record<string, unknown>,
		) => Promise<{ readonly error: unknown }>;
		const untagged = new AbortController();
		const result = await $fetch("/sign-out", {
			method: "POST",
			signal: untagged.signal,
			onRequest: () => {},
		});
		expect(result.error).toBeNull();
		expect(signalled).toBe(1);
		expect(pair.controllerA.getSnapshot().status).toBe("verifying");
		await Bun.sleep(30);
		expect(pair.controllerA.getSnapshot().status).toBe("ready");
		expect(discoveries(pair.a)).toBe(2);
		expect(discoveries(pair.b)).toBe(1);
		off();
		pair.stop();
		await flush();
	});

	for (const mode of ["throwing", "stray", "both"] as const)
		for (const rejectFirst of [false, true])
			test(`nested ${mode} mispairing: inner signOut leaves outer alone (first read rejected: ${rejectFirst})`, async () => {
				const shared = rolebookClient();
				const probe = { nestedThrew: 0 };
				let nested: ReturnType<typeof served> | undefined;
				let attempts = 0;
				const outer = served(WIRE.boundScope, shared, BASE, {
					before: [
						laterFetchPlugin("before-scope", (url, options) => {
							if (url === WIRE.discoveryPath && ++attempts === 1 && rejectFirst)
								throw new Error("scope init failed");
							return { url, options };
						}),
						{
							id: "build-inner",
							getAtoms() {
								if (mode === "both") void shared.fetchPlugins;
								nested = served(WIRE.boundScope, shared, BASE, {
									before: [pairingSaboteur(shared, mode === "stray" ? "stray" : "throwing", probe)],
								});
								return {};
							},
						},
					],
				});
				if (!nested) throw new Error("inner client was not constructed");
				const inner = nested;
				expect(probe.nestedThrew).toBe(mode === "stray" ? 0 : 1);
				const a = createScopeController({
					rolebook: outer.client.rolebook,
					env: environment().env,
				});
				a.start();
				await flush();
				const initial = rejectFirst ? "unavailable" : "ready";
				expect(a.getSnapshot().status).toBe(initial);
				const reads = discoveries(outer);
				const signals: string[] = [];
				const offA = outer.client.rolebook.register({ localChange: () => signals.push("outer") });
				await inner.client.signOut();
				await flush();
				expect(signals).toEqual([]);
				expect(a.getSnapshot().status).toBe(initial);
				expect([attempts, discoveries(outer) - reads, discoveries(inner)]).toEqual([1, 0, 0]);
				if (rejectFirst) {
					offA();
					a.stop();
					return;
				}
				const b = await startedOn(inner);
				const offB = inner.client.rolebook.register({ localChange: () => signals.push("inner") });
				await inner.client.signOut();
				expect(signals).toEqual(["inner"]);
				expect([discoveries(outer), discoveries(inner)]).toEqual([1, 2]);
				await outer.client.signOut();
				expect(signals).toEqual(["inner", "outer"]);
				expect([discoveries(outer), discoveries(inner)]).toEqual([2, 2]);
				offA();
				offB();
				a.stop();
				b.stop();
				await flush();
			});

	for (const mismatch of ["orphaned read", "extra getAtoms"] as const)
		test(`${mismatch} disables unbound notifications even after the pairing stack empties`, async () => {
			const shared = rolebookClient();
			const server = served(WIRE.boundScope, shared);
			const signals: string[] = [];
			const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
			if (mismatch === "orphaned read") {
				void shared.fetchPlugins;
				await Promise.resolve();
			}
			shared.getAtoms();
			await server.client.signOut();
			expect(signals).toEqual([]);
			await server.client.rolebook.fetchScope();
			await server.client.signOut();
			expect(signals).toEqual(["change"]);
			off();
		});

	const thirdParty = "https://third.example.test/external";
	for (const [label, url, params, baseURL, rewrite, expected] of [
		["leading slashes", "//report/sign-out", undefined, `${BASE}/report`, undefined, 0],
		[
			"literal hash",
			"/report#archive/sign-out",
			undefined,
			`${BASE}/report%23archive`,
			undefined,
			0,
		],
		["auth metadata", "/organization/set-active", undefined, thirdParty, undefined, 1],
		["third-party metadata", `${thirdParty}/sign-out`, undefined, thirdParty, undefined, 0],
		[
			"method and params",
			"@post/organization/:action?x=1",
			{ action: "set-active" },
			thirdParty,
			undefined,
			1,
		],
		["positional params", "/:action", ["sign-out"], thirdParty, undefined, 1],
		["both rewritten", "/other", undefined, thirdParty, `${thirdParty}/sign-out`, 1],
		["rewritten to original base", "/other", undefined, thirdParty, `${BASE}/sign-out`, 1],
		[
			"query and fragment only",
			"/sign-out",
			undefined,
			thirdParty,
			`${BASE}/sign-out/?q=1#test`,
			1,
		],
	] as const)
		test(`onRequest destination: ${label} is classified before response hooks and on fallback`, async () => {
			const server = served();
			let count = 0;
			const off = server.client.rolebook.register({
				localChange: () => {
					count += 1;
				},
			});
			const send = server.client.$fetch as (
				url: string,
				options: Record<string, unknown>,
			) => Promise<unknown>;
			for (const fallback of [false, true]) {
				count = 0;
				let beforeHook = -1;
				await send(url, {
					method: "POST",
					params,
					customFetchImpl: () => server.json({}, fallback ? 500 : 200),
					onRequest(context: { url: string; baseURL: string }) {
						context.baseURL = baseURL;
						if (rewrite !== undefined) context.url = rewrite;
					},
					onResponse() {
						beforeHook = count;
						return server.json({});
					},
				});
				expect([beforeHook, count]).toEqual([fallback ? 0 : expected, expected]);
			}
			off();
		});

	test("reserved path params are refused before dispatch, and base query and hash stay out of the endpoint", async () => {
		const server = served();
		const signals: string[] = [];
		const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
		for (const value of [".", ".."]) {
			const error = await rejectionOf(
				server.client.$fetch("/:part/sign-out", {
					params: { part: value },
					method: "POST",
				}),
			);
			expect(error).toBeInstanceOf(TypeError);
		}
		expect(server.requests).toHaveLength(0);
		await server.client.$fetch("/report/sign-out", {
			baseURL: `${BASE}///?tag=1#fragment`,
			method: "POST",
			onRequest(ctx) {
				expect(String(ctx.url)).toBe(`${BASE}/report/sign-out?tag=1`);
				ctx.baseURL = `${BASE}/report`;
			},
		});
		expect(signals).toEqual([]);
		off();
	});

	function earlier(mode: "copy" | "freeze") {
		return laterFetchPlugin(mode, (url, opts) => {
			const plugins = opts.plugins as unknown[];
			return {
				url,
				options: { ...opts, plugins: mode === "copy" ? [...plugins] : Object.freeze(plugins) },
			};
		});
	}

	for (const mode of ["copy", "freeze"] as const)
		for (const where of ["client", "request", "frozen request"] as const)
			test(`earlier ${mode} with ${where} transport replacement signals before throwing onResponse and restores init`, async () => {
				let replacements = 0;
				const replacement = {
					id: "replace",
					name: "replace",
					init(url: string, options?: Record<string, unknown>) {
						if (url !== "/sign-out") return { url };
						replacements += 1;
						return {
							url,
							options: {
								...options,
								customFetchImpl: async () => Response.json({ success: true }),
							},
						};
					},
				};
				Object.defineProperty(replacement, "init", { writable: false, enumerable: false });
				if (where === "frozen request") Object.freeze(replacement);
				const original = Object.getOwnPropertyDescriptor(replacement, "init");
				const server = served(WIRE.boundScope, rolebookClient(), BASE, {
					before: [
						earlier(mode),
						laterFetchPlugin("string-keys", (url, options) => ({
							url,
							options: Object.fromEntries(Object.entries(options)),
						})),
					],
					after: where === "client" ? [{ id: "later", fetchPlugins: [replacement] }] : [],
				});
				const controller = await startedOn(server);
				server.set("signed_out");
				const boom = new Error("response");
				let status: string | undefined;
				const rejected = await rejectionOf(
					server.client.signOut({
						fetchOptions: {
							plugins: where === "client" ? [] : [replacement],
							onResponse() {
								status = controller.getSnapshot().status;
								throw boom;
							},
						},
					}),
				);
				expect(rejected).toBe(boom);
				expect(replacements).toBe(1);
				expect(Object.getOwnPropertyDescriptor(replacement, "init")).toEqual(original);
				expect(status).toBe("verifying");
				await flush();
				expect(discoveries(server)).toBe(2);
				expect(controller.getSnapshot().status).toBe("signed_out");
				controller.stop();
			});

	for (const mode of ["copy", "freeze"] as const)
		test(`earlier ${mode}: a mutable request replacement signals on the first request`, async () => {
			const server = served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier(mode)] });
			const signals: string[] = [];
			const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
			const boom = new Error("response");
			const rejected = await rejectionOf(
				server.client.$fetch("/sign-out", {
					method: "POST",
					plugins: [
						{
							id: "replace",
							name: "replace",
							init: (url, options) => ({
								url,
								options: { ...options, customFetchImpl: async () => Response.json({}) },
							}),
						},
					],
					onResponse() {
						expect(signals).toEqual(["change"]);
						throw boom;
					},
				}),
			);
			expect(rejected).toBe(boom);
			expect(server.requests).toHaveLength(0);
			off();
		});

	for (const mode of ["freeze", "seal", "lock length", "lock tail"] as const)
		test(`later plugin can ${mode} after tail registration`, async () => {
			const server = served(WIRE.boundScope, rolebookClient(), BASE, {
				after: [
					laterFetchPlugin(mode, (url, options) => {
						const plugins = options.plugins as unknown[];
						if (mode === "freeze") Object.freeze(plugins);
						if (mode === "seal") Object.seal(plugins);
						if (mode === "lock length")
							Object.defineProperty(plugins, "length", { writable: false });
						if (mode === "lock tail")
							Object.defineProperty(plugins, plugins.length - 1, { configurable: false });
						return { url, options };
					}),
				],
			});
			let count = 0;
			const off = server.client.rolebook.register({
				localChange: () => {
					count += 1;
				},
			});
			await server.client.signOut();
			expect(count).toBe(1);
			off();
		});

	for (const mode of ["same", "copy", "fresh"] as const)
		for (const cloneResponse of [false, true])
			test(`decorated transport forwards ${mode} init, cloneResponse=${cloneResponse}: one signal and one read`, async () => {
				const server = served(WIRE.boundScope, rolebookClient(), BASE, {
					after: [
						laterFetchPlugin("decorate", (url, options) => {
							const forward = options.customFetchImpl as ReturnType<typeof served>["fetch"];
							return {
								url,
								options: {
									...options,
									customFetchImpl: (input: string | URL | Request, init: RequestInit) =>
										forward(
											input,
											mode === "same"
												? init
												: mode === "copy"
													? { ...init }
													: { method: init.method ?? "GET", headers: init.headers ?? {} },
										),
								},
							};
						}),
					],
				});
				const controller = await startedOn(server);
				let count = 0;
				const off = server.client.rolebook.register({
					localChange: () => {
						count += 1;
					},
				});
				const rejected = await rejectionOf(
					server.client.signOut({ fetchOptions: { hookOptions: { cloneResponse } } }),
				);
				expect(clonedRejection(rejected, cloneResponse)).toBe(true);
				expect(controller.getSnapshot().status).toBe("verifying");
				await flush();
				expect([count, discoveries(server)]).toEqual([1, 2]);
				off();
				controller.stop();
			});

	for (const cloneResponse of [false, true])
		for (const delayed of [false, true])
			test(`cached transport delegates with a fresh init, delayed=${delayed}, cloneResponse=${cloneResponse}: one signal`, async () => {
				let cached: ReturnType<typeof served>["fetch"] | undefined;
				const server = served(WIRE.boundScope, rolebookClient(), BASE, {
					after: [
						laterFetchPlugin("cache", (url, options) => {
							cached ??= options.customFetchImpl as ReturnType<typeof served>["fetch"];
							const forward = cached;
							return {
								url,
								options: {
									...options,
									customFetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
										if (delayed) await Promise.resolve();
										return forward(input, { method: init?.method ?? "GET" });
									},
								},
							};
						}),
					],
				});
				const signals: string[] = [];
				const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
				await server.client.$fetch("/health");
				expect(signals).toEqual([]);
				const rejected = await rejectionOf(
					server.client.$fetch("/sign-out", {
						method: "POST",
						hookOptions: { cloneResponse },
					}),
				);
				expect(clonedRejection(rejected, cloneResponse)).toBe(true);
				expect(signals).toEqual(["change"]);
				expect(server.requests.map(({ url }) => url)).toEqual([
					`${BASE}/health`,
					`${BASE}/sign-out`,
				]);
				off();
			});

	for (const shared of [false, true])
		for (const wrapHealth of [false, true])
			for (const format of ["original", "string", "URL"] as const)
				for (const cloneResponse of [false, true])
					test(`async cached delegate: shared=${shared}, wrapHealth=${wrapHealth}, ${format}, cloneResponse=${cloneResponse}`, async () => {
						let cached: ReturnType<typeof served>["fetch"] | undefined;
						const cache = laterFetchPlugin("cache", (url, options) => {
							cached ??= options.customFetchImpl as ReturnType<typeof served>["fetch"];
							if (!wrapHealth && url === "/health") return { url, options };
							const forward = cached;
							return {
								url,
								options: {
									...options,
									async customFetchImpl(input: string | URL | Request, init?: RequestInit) {
										await Promise.resolve();
										if (format === "original") return forward(input, init);
										return forward(format === "string" ? String(input) : new URL(String(input)), {
											method: init?.method ?? "GET",
										});
									},
								},
							};
						});
						const makeClient = () =>
							served(WIRE.boundScope, rolebookClient(), BASE, { after: [cache] }).client;
						const a = makeClient();
						const b = shared ? makeClient() : a;
						const signals: string[] = [];
						const offA = a.rolebook.register({ localChange: () => signals.push("a") });
						const offB = shared && b.rolebook.register({ localChange: () => signals.push("b") });
						const customFetchImpl = async () => new Response(null, { status: 204 });
						const send = () =>
							b.$fetch("/sign-out", {
								method: "POST",
								customFetchImpl,
								hookOptions: { cloneResponse },
							});
						await a.$fetch("/health", { method: "GET", customFetchImpl });
						expect(signals).toEqual([]);
						const owner = shared ? "b" : "a";
						await send();
						expect(signals).toEqual([owner]);
						await send();
						expect(signals).toEqual([owner, owner]);
						signals.length = 0;
						await Promise.all([send(), send()]);
						expect(signals).toEqual([owner, owner]);
						offA();
						if (offB) offB();
					});

	for (const format of ["string", "URL"] as const)
		for (const stage of [
			"onRequest",
			"init",
			"headers",
			"later hook",
			"frozen list",
			"frozen later hook",
			"sign-out",
			"pending",
			"same client",
		] as const)
			test(`cached transport before dispatch: ${stage}, ${format}`, async () => {
				let cached: ReturnType<typeof served>["fetch"] | undefined;
				const cache = laterFetchPlugin("cache", (url, options) => {
					if (!cached) {
						cached = options.customFetchImpl as ReturnType<typeof served>["fetch"];
						return { url, options };
					}
					const forward = cached;
					return {
						url,
						options: {
							...options,
							async customFetchImpl(input: string | URL | Request, init?: RequestInit) {
								await Promise.resolve();
								return forward(format === "string" ? String(input) : new URL(String(input)), {
									method: init?.method ?? "GET",
								});
							},
						},
					};
				});
				const a = served(WIRE.boundScope, rolebookClient(), BASE, {
					before: stage.startsWith("frozen") ? [earlier("freeze")] : [],
					after: [cache],
				}).client;
				const b =
					stage === "same client"
						? a
						: served(WIRE.boundScope, rolebookClient(), BASE, { after: [cache] }).client;
				const signals: string[] = [];
				const offA = a.rolebook.register({ localChange: () => signals.push("a") });
				const offB = b !== a && b.rolebook.register({ localChange: () => signals.push("b") });
				const boom = new Error("request stopped");
				const fail = () => {
					throw boom;
				};
				const entered = deferred<undefined>();
				const release = deferred<undefined>();
				const dispatched: string[] = [];
				const laterHook = stage === "later hook" || stage === "frozen later hook";
				const first = rejectionOf(
					a.$fetch(stage === "sign-out" ? "/sign-out" : "/health", {
						method: stage === "sign-out" ? "POST" : "GET",
						async customFetchImpl(input) {
							dispatched.push(String(input));
							return new Response(null, { status: 204 });
						},
						...(stage === "headers" ? { auth: { type: "Bearer" as const, token: fail } } : {}),
						plugins:
							stage === "init"
								? [{ id: "stop", name: "stop", init: fail }]
								: laterHook
									? [{ id: "stop", name: "stop", hooks: { onRequest: fail } }]
									: [],
						async onRequest() {
							if (stage === "pending") {
								entered.resolve(undefined);
								await release.promise;
								return;
							}
							if (!laterHook) fail();
						},
					}),
				);
				if (stage === "pending") await entered.promise;
				else expect(await first).toBe(boom);
				expect(cached).toBeDefined();
				expect(dispatched).toEqual([]);
				try {
					await b.$fetch("/sign-out", { method: "POST" });
					expect(dispatched).toEqual([`${BASE}/sign-out`]);
					expect(signals).toEqual([a === b ? "a" : "b"]);
				} finally {
					release.resolve(undefined);
					if (stage === "pending") expect(await first).toBeUndefined();
					offA();
					if (offB) offB();
				}
			});

	for (const format of ["string", "URL"] as const)
		for (const outcome of ["abort", 500, 200, "sign-out"] as const)
			test(`frozen delegate with string-only options: ${outcome}, ${format}`, async () => {
				const a = served(WIRE.boundScope, rolebookClient(), BASE, {
					before: [earlier("freeze")],
				}).client;
				const b = served().client;
				const signals: string[] = [];
				const offA = a.rolebook.register({ localChange: () => signals.push("a") });
				const offB = b.rolebook.register({ localChange: () => signals.push("b") });
				const stopped = new Error("hook stopped");
				const visits: string[] = [];
				let cached: ReturnType<typeof served>["fetch"] | undefined;
				const delegate = async (input: string | URL | Request, init?: RequestInit) => {
					await Promise.resolve();
					if (!cached) throw new Error("missing transport");
					return cached(format === "string" ? String(input) : new URL(String(input)), {
						method: init?.method ?? "GET",
					});
				};
				const strip = Object.freeze({
					id: "strip",
					name: "strip",
					init(url: string, opts?: Record<string, unknown>) {
						const options = Object.fromEntries(Object.entries(opts ?? {}));
						cached = options.customFetchImpl as typeof delegate;
						// A synthetic success settles through onSuccess alone.
						options.customFetchImpl = outcome === 200 ? async () => Response.json({}) : delegate;
						return { url, options };
					},
					hooks: {
						onRequest() {
							if (outcome === "abort") throw stopped;
						},
					},
				});
				const signOut = outcome === "sign-out";
				const first = a.$fetch(signOut ? "/sign-out" : "/health", {
					method: signOut ? "POST" : "GET",
					plugins: [strip],
					async customFetchImpl(input) {
						visits.push(String(input));
						return Response.json({}, { status: String(input).endsWith("/health") ? 500 : 200 });
					},
					onResponse({ request }) {
						expect("pipeTo" in request || "duplex" in request).toBe(false);
						if (signOut) {
							expect(signals).toEqual(["a"]);
							throw stopped;
						}
					},
				});
				if (signOut || outcome === "abort") expect(await rejectionOf(first)).toBe(stopped);
				else expect((await first).error?.status ?? 200).toBe(outcome);
				if (!signOut) await b.$fetch("/sign-out", { method: "POST", customFetchImpl: delegate });
				expect(visits).toEqual(
					outcome === 500 ? [`${BASE}/health`, `${BASE}/sign-out`] : [`${BASE}/sign-out`],
				);
				expect(signals).toEqual([signOut ? "a" : "b"]);
				offA();
				offB();
			});

	for (const shape of [
		"mutable hooks",
		"frozen no-init",
		"frozen init",
		"frozen hooks",
		"inherited hooks",
		"both frozen",
		"locked hook",
	] as const)
		for (const format of ["string", "URL"] as const)
			for (const mode of ["read pipeTo", "freeze context", "lock pipeTo", "untouched"] as const)
				for (const abort of [true, false]) {
					// An unwrappable init can reject before its hook is collected. Only a
					// primed client has a live tail to observe aborts with a locked context.
					const locked =
						shape === "both frozen" || shape === "locked hook" || shape === "frozen init";
					const primed = shape === "frozen init" && mode !== "untouched" && abort;
					if (locked && mode !== "untouched" && abort && !primed) continue;
					test(`frozen list final request hook: ${shape}, ${format}, ${mode}, abort=${abort}, primed=${primed}`, async () => {
						const a = served(WIRE.boundScope, rolebookClient(), BASE, {
							before: [earlier("freeze")],
						}).client;
						if (primed) await a.$fetch("/health");
						const b = served().client;
						const notices: string[] = [];
						const offA = a.rolebook.register({ localChange: () => notices.push("A") });
						const offB = b.rolebook.register({ localChange: () => notices.push("B") });
						const stopped = new Error("request stopped");
						const responded = new Error("response stopped");
						let saved: ReturnType<typeof served>["fetch"] | undefined;
						let state: { readyToDispatch: boolean } | undefined;
						let beforeHook: string[] | undefined;
						const delegate = async (input: string | URL | Request) => {
							await Promise.resolve();
							if (!saved) throw new Error("missing transport");
							return saved(format === "string" ? String(input) : new URL(String(input)), {
								method: "POST",
							});
						};
						const hooks = {
							async onRequest(context: object) {
								if (mode === "read pipeTo")
									expect(typeof Reflect.get(context, "pipeTo")).toBe("undefined");
								await Promise.resolve();
								if (abort) throw stopped;
							},
						};
						Object.defineProperty(hooks, "onRequest", { enumerable: false, writable: false });
						if (shape === "locked hook")
							Object.defineProperty(hooks, "onRequest", { configurable: false });
						else if (
							shape === "frozen hooks" ||
							shape === "inherited hooks" ||
							shape === "both frozen"
						)
							Object.freeze(hooks);
						const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
						const plugin = {
							id: "final",
							name: "final",
							init(url: string, opts?: Record<string, unknown>) {
								expect(Object.isFrozen(opts?.plugins)).toBe(true);
								saved = opts?.customFetchImpl as typeof delegate;
								return { url, options: { ...opts, customFetchImpl: delegate } };
							},
						};
						const last: {
							id: string;
							name: string;
							init?: typeof plugin.init;
							hooks: typeof hooks;
						} =
							shape === "frozen no-init"
								? { id: "final", name: "final", hooks }
								: shape === "inherited hooks"
									? Object.assign(Object.create({ hooks }), plugin)
									: { ...plugin, hooks };
						if (locked || shape === "frozen no-init") Object.freeze(last);
						const hooksDescriptor = Object.getOwnPropertyDescriptor(last, "hooks");
						const error = await rejectionOf(
							a.$fetch("/sign-out", {
								method: "POST",
								plugins: [last],
								onRequest(context) {
									const tag = Object.getOwnPropertySymbols(context).find(
										(key) => key.description === "rolebook.request",
									);
									if (!tag) throw new Error("missing state");
									state = Reflect.get(context, tag);
									if (shape === "frozen no-init") {
										saved = context.customFetchImpl as typeof delegate;
										Reflect.deleteProperty(context, tag);
									}
									if (mode === "freeze context") Object.freeze(context);
									if (mode === "lock pipeTo")
										Object.defineProperty(context, "pipeTo", { value: undefined });
								},
								onResponse() {
									beforeHook = [...notices];
									throw responded;
								},
							}),
						);
						expect(error).toBe(abort ? stopped : responded);
						if (abort) await b.$fetch("/sign-out", { method: "POST", customFetchImpl: delegate });
						expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
						expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual(hooksDescriptor);
						expect(last.hooks).toBe(hooks);
						expect({ notices, aReady: state?.readyToDispatch, beforeHook }).toEqual({
							notices: abort ? ["B"] : ["A"],
							aReady: !abort,
							beforeHook: abort ? undefined : ["A"],
						});
						offA();
						offB();
					});
				}

	const hookShapes = [
		"own onRequest",
		"inherited onRequest",
		"frozen hooks",
		"inherited hooks",
		"non-extensible hooks",
	] as const;

	function sharedHook(
		shape: (typeof hookShapes)[number],
		original: { onRequest(context: { url: string | URL }): Promise<void> },
		withInit = false,
	) {
		Object.defineProperty(original, "onRequest", { enumerable: false, writable: false });
		const hooks: typeof original =
			shape === "inherited onRequest" ? Object.create(original) : original;
		if (shape === "non-extensible hooks") Object.preventExtensions(hooks);
		const shadow = shape === "frozen hooks" || shape === "inherited hooks";
		if (shadow) Object.freeze(hooks);
		const plugin = {
			id: "last",
			name: "last",
			...(withInit ? { init: (url: string) => ({ url }) } : {}),
		};
		const last: typeof plugin & { hooks: typeof hooks } =
			shape === "inherited hooks"
				? Object.assign(Object.create({ hooks }), plugin)
				: { ...plugin, hooks };
		if (!shadow && !withInit) Object.freeze(last);
		const initDescriptor = Object.getOwnPropertyDescriptor(last, "init");
		const onRequest = original.onRequest;
		const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
		const hooksDescriptor = Object.getOwnPropertyDescriptor(last, "hooks");
		function expectRestored() {
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
			expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual(hooksDescriptor);
			expect(last.hooks).toBe(hooks);
			expect(hooks.onRequest).toBe(onRequest);
			expect(Object.getOwnPropertyDescriptor(last, "init")).toEqual(initDescriptor);
		}

		return { last, expectRestored };
	}

	for (const shape of hookShapes)
		for (const mode of ["freeze", "copy"] as const)
			for (const withInit of [false, true])
				test(`foreign reads cannot consume a final hook: ${shape}, ${mode}, init=${withInit}`, async () => {
					const foreign = createAuthClient({
						baseURL: BASE,
						fetchOptions: { customFetchImpl: async () => Response.json({}) },
					});
					for (const delay of [0, 1, 2, 3, "burst"] as const) {
						// Only the first request precedes the installation of the live tail.
						const { client, requests } = served(WIRE.boundScope, rolebookClient(), BASE, {
							before: [earlier(mode)],
						});
						let calls = 0;
						const { last, expectRestored } = sharedHook(
							shape,
							{
								async onRequest() {
									calls++;
								},
							},
							withInit,
						);
						let notices = 0;
						const off = client.rolebook.register({
							localChange: () => {
								notices++;
							},
						});
						const stopped = new Error("response stopped");
						let state: { readyToDispatch: boolean; hasTailOnRequest: boolean } | undefined;
						let beforeHook = -1;
						const pending = rejectionOf(
							client.$fetch("/sign-out", {
								method: "POST",
								plugins: [last],
								onRequest(context) {
									expectRestored();
									const tag = Object.getOwnPropertySymbols(context).find(
										(key) => key.description === "rolebook.request",
									);
									if (!tag) throw new Error("missing state");
									state = Reflect.get(context, tag);
									Reflect.deleteProperty(context, tag);
								},
								onResponse() {
									beforeHook = notices;
									throw stopped;
								},
							}),
						);
						// A plain client also collects the same hook, but owns no registration.
						const readers = (delay === "burst" ? [0, 1, 1, 2, 3, 4, 5] : [delay]).map(
							async (ticks) => {
								for (let i = 0; i < ticks; i++) await Promise.resolve();
								await foreign.$fetch("/sign-out", { method: "POST", plugins: [last] });
							},
						);
						await Promise.all(readers);
						expect(await pending).toBe(stopped);
						off();
						expectRestored();
						expect(calls).toBe(readers.length + 1);
						expect({
							delay,
							armed: state?.hasTailOnRequest,
							ready: state?.readyToDispatch,
							beforeHook,
							notices,
						}).toEqual({ delay, armed: true, ready: true, beforeHook: 1, notices: 1 });
						expect(requests).toHaveLength(1);
					}
				});

	for (const shape of hookShapes)
		for (const pauseA of [true, false])
			test(`same-turn sign-outs share a final hook: ${shape}, pauseA=${pauseA}`, async () => {
				const make = () =>
					served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("freeze")] }).client;
				const a = make();
				const b = make();
				const entered = deferred<undefined>();
				const resume = deferred<undefined>();
				const notices: string[] = [];
				const offA = a.rolebook.register({ localChange: () => notices.push("A") });
				const offB = b.rolebook.register({ localChange: () => notices.push("B") });
				const stopped = new Error("response stopped");
				const states: Record<string, { readyToDispatch: boolean; hasTailOnRequest: boolean }> = {};
				const beforeHook: Record<string, string[]> = {};
				const original = {
					async onRequest(context: { url: string | URL }) {
						if (pauseA && new URL(context.url).search === "?call=A") {
							entered.resolve(undefined);
							await resume.promise;
						}
					},
				};
				const { last, expectRestored } = sharedHook(shape, original);
				const send = (client: typeof a, id: string) =>
					rejectionOf(
						client.$fetch(`/sign-out?call=${id}`, {
							method: "POST",
							plugins: [last],
							onRequest(context) {
								const tag = Object.getOwnPropertySymbols(context).find(
									(key) => key.description === "rolebook.request",
								);
								if (!tag) throw new Error("missing state");
								states[id] = Reflect.get(context, tag);
								// Force dispatch to rely on hook completion and the request's own schema.
								Reflect.deleteProperty(context, tag);
							},
							onResponse() {
								beforeHook[id] = [...notices];
								throw stopped;
							},
						}),
					);
				const first = send(a, "A");
				const second = send(b, "B");
				try {
					if (pauseA) {
						await entered.promise;
						expect(await second).toBe(stopped);
						expectRestored();
						expect(states.A?.readyToDispatch).toBe(false);
						expect(states.B?.readyToDispatch).toBe(true);
						expect(notices).toEqual(["B"]);
						expect(beforeHook.B).toEqual(["B"]);
					}
				} finally {
					resume.resolve(undefined);
				}
				expect(await Promise.all([first, second])).toEqual([stopped, stopped]);
				expectRestored();
				expect(states.A?.hasTailOnRequest).toBe(true);
				expect(states.B?.hasTailOnRequest).toBe(true);
				expect(states.A?.readyToDispatch).toBe(true);
				expect(states.B?.readyToDispatch).toBe(true);
				expect(beforeHook.A).toContain("A");
				expect(beforeHook.B).toContain("B");
				expect(notices.sort()).toEqual(["A", "B"]);
				offA();
				offB();
			});

	// This frozen initializer runs after hook collection. Only the original
	// transport can signal, and it receives neither the tag nor the context.
	const delegate = Object.freeze({
		id: "delegate",
		name: "delegate",
		init(url: string, opts?: Record<string, unknown>) {
			const forward = opts?.customFetchImpl as ReturnType<typeof served>["fetch"];
			return {
				url,
				options: {
					...opts,
					customFetchImpl: (input: string | URL | Request, init?: RequestInit) =>
						forward(String(input), { method: init?.method ?? "GET" }),
				},
			};
		},
	});

	for (const mode of ["copy", "freeze"] as const)
		for (const shape of [
			"own",
			"sealed target",
			"accessor",
			"inherited accessor",
			"inherited",
			"deleted",
			"undefined",
			"retained sealed",
			"retained non-configurable",
			"retained accessor",
			"retained inherited",
		] as const)
			for (const overlap of [true, false])
				test(`hook container during collection: ${mode}, ${shape}, overlap=${overlap}`, async () => {
					const calls: string[] = [];
					const record =
						(name: string) =>
						({ url }: { url: string | URL }) => {
							calls.push(name + new URL(url).search);
						};
					const original = record("original");
					const replacement = record("replacement");
					const source = { onRequest: original };
					const hooks: typeof source =
						shape === "retained inherited"
							? Object.preventExtensions(Object.create(source))
							: source;
					let current = original;
					if (shape === "retained accessor")
						Object.defineProperty(hooks, "onRequest", {
							get: () => current,
							set(value) {
								expect(this).toBe(hooks);
								current = value;
							},
						});
					if (shape === "retained sealed" || shape === "retained accessor") Object.seal(hooks);
					if (shape === "retained non-configurable")
						Object.defineProperty(hooks, "onRequest", { configurable: false });
					const retained = shape.startsWith("retained");
					const missing = shape === "deleted" || shape === "undefined";
					const replacementHooks = { onRequest: replacement };
					const holder = { id: "last", name: "last", hooks };
					const last: typeof holder = shape.startsWith("inherited")
						? Object.create(holder)
						: holder;
					let value = hooks;
					if (shape === "accessor" || shape === "inherited accessor")
						Object.defineProperty(holder, "hooks", {
							get: () => value,
							set(next) {
								expect(this).toBe(last);
								value = next;
							},
						});
					if (shape === "sealed target") Object.seal(last);
					const container = Object.getOwnPropertyDescriptor(last, "hooks");
					const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
					const make = () =>
						served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier(mode)] }).client;
					const after = {
						id: "after",
						name: "after",
						init(url: string) {
							expect(last.hooks.onRequest).not.toBe(original);
							if (shape === "deleted") expect(Reflect.deleteProperty(last, "hooks")).toBe(true);
							else if (shape === "undefined")
								expect(Reflect.set(last, "hooks", undefined)).toBe(true);
							else if (shape === "retained inherited") {
								// No own slot can be created. Change the writable property on its owner.
								expect(() => {
									hooks.onRequest = replacement;
								}).toThrow(TypeError);
								source.onRequest = replacement;
							} else if (retained) hooks.onRequest = replacement;
							else last.hooks = replacementHooks;
							return { url };
						},
					};
					const first = make().$fetch("/sign-out?call=A", {
						method: "POST",
						plugins: [last, after],
					});
					const stopped = new Error("response stopped");
					const send = async (id: string) => {
						const client = make();
						let notices = 0;
						const off = client.rolebook.register({ localChange: () => notices++ });
						let before = -1;
						const error = await rejectionOf(
							client.$fetch(`/sign-out?call=${id}`, {
								method: "POST",
								plugins: [last, delegate],
								onResponse() {
									before = notices;
									throw stopped;
								},
							}),
						);
						off();
						expect(error).toBe(stopped);
						return { before, notices };
					};
					const second = send("B");
					await Promise.resolve();
					if (!overlap) await Promise.resolve();
					const third = send("C");
					await first;
					expect(await Promise.all([second, third])).toEqual([
						{ before: 1, notices: 1 },
						{ before: 1, notices: 1 },
					]);
					expect(calls.sort()).toEqual(
						missing
							? ["original?call=A"]
							: ["original?call=A", "replacement?call=B", "replacement?call=C"],
					);
					if (missing) expect(last.hooks).toBeUndefined();
					else expect(last.hooks).toBe(retained ? hooks : replacementHooks);
					expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual(
						shape === "deleted" || shape === "inherited accessor"
							? undefined
							: shape === "accessor"
								? container
								: {
										configurable: true,
										enumerable: true,
										writable: true,
										...container,
										value: last.hooks,
									},
					);
					expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(
						retained && descriptor && "value" in descriptor
							? { ...descriptor, value: replacement }
							: descriptor,
					);
					expect(hooks.onRequest).toBe(retained ? replacement : original);
					expect(replacementHooks.onRequest).toBe(replacement);
				});

	test("detaching one plugin preserves a second plugin sharing its hook", async () => {
		const make = () =>
			served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("copy")] }).client;
		const original = () => {};
		const hooks = { onRequest: original };
		const last = { id: "last", name: "last", hooks };
		const other = { ...last, id: "other" };
		const after = {
			id: "after",
			name: "after",
			init(url: string) {
				last.hooks = { onRequest() {} };
				return { url };
			},
		};
		const first = make().$fetch("/sign-out", { method: "POST", plugins: [last, after] });
		const detached = make().$fetch("/sign-out", { method: "POST", plugins: [last, delegate] });
		let armed = false;
		const shared = make().$fetch("/sign-out", {
			method: "POST",
			plugins: [other, delegate],
			onRequest(context) {
				const tag = Object.getOwnPropertySymbols(context).find(
					(key) => key.description === "rolebook.request",
				);
				if (!tag) throw new Error("missing state");
				armed = Reflect.get(context, tag).hasTailOnRequest;
			},
		});
		await Promise.all([first, detached, shared]);
		expect(armed).toBe(true);
		expect(other.hooks.onRequest).toBe(original);
	});

	type FetchPlugin = NonNullable<BetterAuthClientPlugin["fetchPlugins"]>[number];
	async function sendCapturedRequest(
		mode: "copy" | "freeze",
		id: string,
		last: FetchPlugin,
		after: FetchPlugin = delegate,
		frozen = false,
	) {
		const stopped = new Error("response stopped");
		const { client, requests } = served(WIRE.boundScope, rolebookClient(), BASE, {
			before: [earlier(mode)],
		});
		let notices = 0;
		const off = client.rolebook.register({ localChange: () => notices++ });
		let before = -1;
		const error = await rejectionOf(
			client.$fetch(`/sign-out?call=${id}`, {
				method: "POST",
				plugins: [last, after],
				onRequest(context) {
					if (frozen) Object.freeze(context);
				},
				onResponse() {
					before = notices;
					throw stopped;
				},
			}),
		);
		off();
		if (error !== stopped) throw error ?? new Error("missing response hook");
		expect(requests).toHaveLength(1);
		expect({ before, notices }).toEqual({ before: 1, notices: 1 });
	}

	function unreadableView(target: FetchPlugin, key: "revoked" | "hooks" | "id" | "init") {
		if (key === "revoked") {
			const view = Proxy.revocable(target, {});
			view.revoke();
			return view.proxy;
		}
		return new Proxy(target, {
			get(plugin, property, receiver) {
				if (property === key) throw new Error(`unreadable ${key}`);
				return Reflect.get(plugin, property, receiver);
			},
		});
	}

	for (const position of ["earlier", "later", "head"] as const)
		for (const key of ["revoked", "id", "init"] as const)
			test(`unreadable client plugin: ${position}, ${key}`, async () => {
				const server = served();
				const calls: string[] = [];
				const level = {
					// Exercise the init check before the real schema in the original list.
					id: position === "later" && key === "init" ? "apply-schema" : "level",
					name: "level",
					init(url: string) {
						calls.push("init");
						return { url };
					},
				};
				const swap = laterFetchPlugin("swap", (url, opts) => {
					const plugins = (opts.plugins as FetchPlugin[]).map((p, index) => {
						if (position === "head" ? index !== 0 : p !== level) return p;
						return unreadableView(p, key);
					});
					return { url, options: { ...opts, plugins } };
				}) as BetterAuthClientPlugin;
				const sibling = { id: "level", fetchPlugins: [level] };
				const before = position === "earlier" ? [sibling, swap] : [swap];
				const after = position === "earlier" ? [] : [sibling];
				const options = { baseURL: BASE, fetchOptions: { customFetchImpl: server.fetch } };
				const control = createAuthClient({ ...options, plugins: [...before, ...after] });
				expect((await control.$fetch("/sign-out", { method: "POST" })).error).toBeNull();
				expect(server.requests).toHaveLength(1);
				expect(calls).toEqual(["init"]);
				const client = createAuthClient({
					...options,
					plugins: [...before, rolebookClient(), ...after],
				});
				const off = client.rolebook.register({ localChange: () => calls.push("notice") });
				try {
					expect((await client.$fetch("/sign-out", { method: "POST" })).error).toBeNull();
					expect(server.requests).toHaveLength(2);
					expect(calls).toEqual(["init", "init", "notice"]);
				} finally {
					off();
				}
			});

	test("unreadable client plugin during string-only state lookup", async () => {
		const revoked = unreadableView({ id: "view", name: "view" }, "revoked");
		const strip = laterFetchPlugin("strip", (url, opts) => ({
			url,
			options: {
				...Object.fromEntries(Object.entries(opts)),
				plugins: [null, revoked, ...(opts.plugins as FetchPlugin[])],
			},
		}));
		const { client, requests } = served(WIRE.boundScope, rolebookClient(), BASE, {
			after: [strip],
		});
		let notices = 0;
		const off = client.rolebook.register({ localChange: () => notices++ });
		try {
			expect((await client.$fetch("/sign-out", { method: "POST" })).error).toBeNull();
			expect(requests).toHaveLength(1);
			expect(notices).toBe(1);
		} finally {
			off();
		}
	});

	for (const mode of ["copy", "freeze"] as const)
		for (const key of ["revoked", "hooks"] as const)
			for (const outcome of ["abort tracked", "abort untracked", "success"] as const)
				test(`unreadable tail hook: ${mode}, ${key}, ${outcome}`, async () => {
					const stopped = new Error("request stopped");
					const responded = new Error("response stopped");
					const calls: string[] = [];
					const readable = {
						id: "readable",
						name: "readable",
						hooks: {
							onRequest() {
								calls.push("first");
							},
						},
					};
					const tail = {
						id: "tail",
						name: "tail",
						hooks: {
							onRequest() {
								calls.push("last");
								if (outcome !== "success") throw stopped;
							},
						},
					};
					const swap = laterFetchPlugin("swap", (url, opts) => {
						const plugins = (opts.plugins as FetchPlugin[]).map((p) =>
							p === tail ? unreadableView(p, key) : p,
						);
						return {
							url,
							options: { ...opts, plugins: mode === "freeze" ? Object.freeze(plugins) : plugins },
						};
					});
					const a = served(WIRE.boundScope, rolebookClient(), BASE, { before: [swap] });
					const off = a.client.rolebook.register({ localChange: () => calls.push("A") });
					let state: { readyToDispatch: boolean } | undefined;
					let shared: typeof a.fetch | undefined;
					try {
						const error = await rejectionOf(
							a.client.$fetch("/sign-out", {
								method: "POST",
								plugins: [readable, tail, delegate],
								onRequest(context) {
									const tag = Object.getOwnPropertySymbols(context).find(
										(key) => key.description === "rolebook.request",
									);
									if (!tag) throw new Error("missing state");
									state = Reflect.get(context, tag);
									shared = context.customFetchImpl as typeof a.fetch;
								},
								onResponse() {
									calls.push("response");
									throw responded;
								},
							}),
						);
						if (outcome === "success") {
							expect(error).toBe(responded);
							expect(state?.readyToDispatch).toBe(true);
							expect(a.requests).toHaveLength(1);
							expect(calls).toEqual(["first", "last", "A", "response"]);
							return;
						}
						expect(error).toBe(stopped);
						expect(a.requests).toHaveLength(0);
						const ready = state?.readyToDispatch;
						if (!shared) throw new Error("missing delegate");
						const b =
							outcome === "abort tracked" ? served().client : createAuthClient({ baseURL: BASE });
						expect(
							(await b.$fetch("/sign-out", { method: "POST", customFetchImpl: shared })).error,
						).toBeNull();
						expect(a.requests).toHaveLength(1);
						expect({ ready, calls }).toEqual({ ready: false, calls: ["first", "last"] });
					} finally {
						off();
					}
				});

	for (const mode of ["copy", "freeze"] as const) {
		for (const phase of ["own init", "earlier init", "scan", "iterated"] as const)
			for (const tracked of [false, true])
				test(`revoked plugin view: ${mode}, ${phase}, tracked=${tracked}`, async () => {
					const calls: string[] = [];
					const hook = () => {
						calls.push("request");
					};
					const target = {
						id: "target",
						name: "target",
						init(url: string) {
							calls.push("init");
							if (phase === "earlier init") expect(tail.hooks.onRequest).toBe(hook);
							if (phase === "own init" || phase === "iterated") view.revoke();
							return { url };
						},
						...(phase === "earlier init" ? {} : { hooks: { onRequest: hook } }),
					};
					const view = Proxy.revocable(target, {});
					const before = laterFetchPlugin("view", (url, opts) => {
						// Only the options list changes. Better Fetch keeps iterating the originals.
						const plugins = (opts.plugins as unknown[]).map((p) => (p === target ? view.proxy : p));
						if (phase === "scan") view.revoke();
						return {
							url,
							options: { ...opts, plugins: mode === "freeze" ? Object.freeze(plugins) : plugins },
						};
					});
					const tail = { id: "tail", name: "tail", hooks: { onRequest: hook } };
					const first = {
						id: "first",
						name: "first",
						init(url: string) {
							view.revoke();
							return { url };
						},
					};
					const plugins =
						phase === "earlier init"
							? [first, target, tail]
							: [phase === "iterated" ? view.proxy : target];
					const server = served(WIRE.boundScope, rolebookClient(), BASE, { before: [before] });
					const client = tracked
						? server.client
						: createAuthClient({
								baseURL: BASE,
								plugins: [before as BetterAuthClientPlugin],
								fetchOptions: { customFetchImpl: server.fetch },
							});
					const off = server.client.rolebook.register({ localChange: () => calls.push("notice") });
					try {
						const pending = client.$fetch("/sign-out", {
							method: "POST",
							plugins: phase === "scan" ? [...plugins, delegate] : plugins,
							onResponse() {
								if (tracked) expect(calls.at(-1)).toBe("notice");
							},
						});
						if (phase === "iterated") {
							expect(await rejectionOf(pending)).toBeInstanceOf(TypeError);
							expect(server.requests).toHaveLength(0);
							expect(calls).toEqual(["init"]);
							return;
						}
						expect((await pending).error).toBeNull();
						expect(server.requests).toHaveLength(1);
						expect(calls).toEqual(tracked ? ["init", "request", "notice"] : ["init", "request"]);
					} finally {
						off();
					}
				});

		for (const lock of ["freeze", "pipeTo"] as const)
			test(`unchanged tail aborts before dispatch: ${mode}, ${lock}`, async () => {
				const a = served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier(mode)] });
				const b = served().client;
				const calls: string[] = [];
				const offA = a.client.rolebook.register({ localChange: () => calls.push("A") });
				const offB = b.rolebook.register({ localChange: () => calls.push("B") });
				const stopped = new Error("request stopped");
				let forward: typeof a.fetch | undefined;
				let state: { readyToDispatch: boolean } | undefined;
				const tail = {
					id: "tail",
					name: "tail",
					hooks: {
						onRequest() {
							throw stopped;
						},
					},
				};
				try {
					const error = await rejectionOf(
						a.client.$fetch("/sign-out", {
							method: "POST",
							plugins: [tail],
							onRequest(context) {
								forward = context.customFetchImpl as typeof a.fetch;
								const tag = Object.getOwnPropertySymbols(context).find(
									(key) => key.description === "rolebook.request",
								);
								if (!tag) throw new Error("missing state");
								state = Reflect.get(context, tag);
								if (lock === "freeze") Object.freeze(context);
								else Object.defineProperty(context, "pipeTo", { value: undefined });
							},
						}),
					);
					expect(error).toBe(stopped);
					expect(state?.readyToDispatch).toBe(false);
					expect(a.requests).toHaveLength(0);
					await b.$fetch("/sign-out", {
						method: "POST",
						customFetchImpl: (input) => {
							if (!forward) throw new Error("missing transport");
							return forward(String(input), { method: "POST" });
						},
					});
					expect(calls).toEqual(["B"]);
				} finally {
					offA();
					offB();
				}
			});

		test(`revoked hooks after collection with frozen context: ${mode}`, async () => {
			let calls = 0;
			const hooks = Proxy.revocable(
				{
					onRequest() {
						calls++;
					},
				},
				{},
			);
			const after = Object.freeze({
				...delegate,
				init(url: string, opts?: Record<string, unknown>) {
					hooks.revoke();
					return delegate.init(url, opts);
				},
			});
			await sendCapturedRequest(
				mode,
				"A",
				{ id: "last", name: "last", hooks: hooks.proxy },
				after,
				true,
			);
			expect(calls).toBe(1);
		});

		for (const [contextMode, concurrent] of [
			["normal", false],
			["abort", false],
			["freeze", false],
			["freeze", true],
			["lock", false],
			["lock", true],
		] as const)
			test(`replacement during hook collection: ${mode}, ${contextMode}, concurrent=${concurrent}`, async () => {
				const abort = contextMode === "abort";
				const server = served("signed_out", rolebookClient(), BASE, { before: [earlier(mode)] });
				const { client } = server;
				const stale = deferred<Awaited<ReturnType<typeof client.rolebook.fetchScope>>>();
				let reads = 0;
				// Hold an older discovery without priming the client's live tail.
				const controller = createScopeController({
					rolebook: {
						register: client.rolebook.register,
						sharingClientFor: client.rolebook.sharingClientFor,
						fetchScope: (signal) =>
							++reads === 1 ? stale.promise : client.rolebook.fetchScope(signal),
					},
					env: environment().env,
				});
				const stopped = new Error("response stopped");
				const aborted = new Error("request stopped");
				const calls: string[] = [];
				const source = {
					onRequest() {
						calls.push("original");
					},
				};
				const descriptor = Object.getOwnPropertyDescriptor(source, "onRequest");
				let switched = false;
				const replacement = ({ url }: { url: string | URL }) => {
					if (new URL(url).pathname.endsWith("/health")) return;
					calls.push("replacement");
					if (abort) throw aborted;
				};
				let restore: PropertyDescriptor | undefined;
				const hooks = new Proxy(source, {
					// Keep the shared capture visible until the overlapping request finishes.
					defineProperty(target, key, desc) {
						if (concurrent && key === "onRequest" && desc.value === descriptor?.value) {
							restore = desc;
							return true;
						}
						return Reflect.defineProperty(target, key, desc);
					},
					get(target, key, receiver) {
						return switched && key === "onRequest"
							? replacement
							: Reflect.get(target, key, receiver);
					},
				});
				const before = {
					id: "before",
					name: "before",
					hooks: {
						get onRetry() {
							expect(source.onRequest).not.toBe(descriptor?.value);
							switched = true;
							return () => {};
						},
					},
				};
				const off = client.rolebook.register({ localChange: () => calls.push("notice") });
				controller.start();
				try {
					const last = { id: "last", name: "last", hooks };
					const pending = rejectionOf(
						client.$fetch("/sign-out", {
							method: "POST",
							plugins: [before, last, delegate],
							onRequest(context) {
								expect(source.onRequest !== descriptor?.value).toBe(concurrent);
								if (contextMode === "freeze") Object.freeze(context);
								if (contextMode === "lock")
									Object.defineProperty(context, "pipeTo", { value: undefined });
							},
							onResponse() {
								calls.push("response");
								throw stopped;
							},
						}),
					);
					const peer =
						concurrent &&
						served(WIRE.boundScope, rolebookClient(), BASE, {
							before: [earlier(mode)],
						}).client.$fetch("/health", { plugins: [last] });
					const [error] = await Promise.all([pending, peer]);
					if (restore) Object.defineProperty(source, "onRequest", restore);
					stale.resolve({ kind: "ready", scope: WIRE.boundScope, sharingBase: BASE });
					await flush();
					expect(error).toBe(abort ? aborted : stopped);
					expect(server.requests.filter(({ url }) => url.endsWith("/sign-out"))).toHaveLength(
						abort ? 0 : 1,
					);
					expect(Object.getOwnPropertyDescriptor(source, "onRequest")).toEqual(descriptor);
					expect({ calls, reads, status: controller.getSnapshot().status }).toEqual(
						abort
							? { calls: ["replacement"], reads: 1, status: "ready" }
							: { calls: ["replacement", "notice", "response"], reads: 2, status: "signed_out" },
					);
				} finally {
					controller.stop();
					off();
				}
			});

		for (const frozen of [false, true])
			test(`detached peer during hook collection: ${mode}, frozen context=${frozen}`, async () => {
				const calls: string[] = [];
				const record =
					(name: string) =>
					({ url }: { url: string | URL }) => {
						calls.push(name + new URL(url).search);
					};
				const original = record("original");
				const hooks = { onRequest: original };
				const a = { id: "a", name: "a", hooks };
				const b = { id: "b", name: "b", hooks };
				const after = {
					id: "after",
					name: "after",
					init(url: string) {
						expect(hooks.onRequest).not.toBe(original);
						b.hooks = { onRequest: record("replacement") };
						return { url };
					},
				};
				await Promise.all([
					sendCapturedRequest(mode, "A", a, after, frozen),
					sendCapturedRequest(mode, "B", b, delegate, frozen),
				]);
				expect(calls.sort()).toEqual(["original?call=A", "replacement?call=B"]);
				expect(hooks.onRequest).toBe(original);
			});

		for (const path of ["direct", "shadow", "init"] as const)
			for (const trap of ["revoke", "getOwnPropertyDescriptor", "defineProperty"] as const)
				test(`capture cleanup after ${trap}: ${mode}, ${path}`, async () => {
					let closed = false;
					let calls = 0;
					let blocked = 0;
					function check(key: string) {
						if (closed && trap === key) {
							blocked++;
							throw new Error(key);
						}
					}
					function capture<T extends object>(owner: T) {
						return Proxy.revocable(owner, {
							getOwnPropertyDescriptor(target, key) {
								check("getOwnPropertyDescriptor");
								return Reflect.getOwnPropertyDescriptor(target, key);
							},
							defineProperty(target, key, desc) {
								check("defineProperty");
								return Reflect.defineProperty(target, key, desc);
							},
						});
					}
					const hooks = {
						onRequest() {
							calls++;
						},
					};
					const target = {
						id: "last",
						name: "last",
						...(path === "init"
							? {
									init(url: string) {
										calls++;
										close();
										return { url };
									},
								}
							: { hooks: Object.freeze(hooks) }),
					};
					const direct = capture({ ...hooks });
					const plugin = capture(target);
					function close() {
						closed = true;
						if (trap === "revoke") (path === "direct" ? direct : plugin).revoke();
					}
					// Better Fetch still reads hooks after init. Give the scope plugin a revocable
					// view of the same init slot while the iterator keeps the original target.
					const view = laterFetchPlugin("view", (url, opts) => {
						const plugins = (opts.plugins as unknown[]).map((p) =>
							p === target ? plugin.proxy : p,
						);
						return {
							url,
							options: { ...opts, plugins: mode === "freeze" ? Object.freeze(plugins) : plugins },
						};
					});
					const last =
						path === "direct"
							? { ...target, hooks: direct.proxy }
							: path === "init"
								? target
								: plugin.proxy;
					const after = Object.freeze({
						...delegate,
						init(url: string, opts?: Record<string, unknown>) {
							if (path !== "init") close();
							return delegate.init(url, opts);
						},
					});
					await successfulDispatch(path === "init" ? view : earlier(mode), [last, after]);
					expect(calls).toBe(1);
					expect(closed).toBe(true);
					if (trap !== "revoke") expect(blocked).toBeGreaterThan(0);
				});

		for (const path of ["direct", "shadow", "init"] as const)
			for (const trap of [
				"getOwnPropertyDescriptor",
				"defineProperty",
				"getPrototypeOf",
				"isExtensible",
			] as const) {
				if (trap === "isExtensible" && path !== "direct") continue;
				test(`capture setup forbids ${trap}: ${mode}, ${path}`, async () => {
					let blocked = 0;
					let calls = 0;
					function forbid<T extends object>(target: T) {
						return new Proxy(target, {
							[trap]() {
								blocked++;
								throw new Error(trap);
							},
						});
					}
					const hooks = {
						onRequest() {
							calls++;
						},
					};
					const base = { id: "last", name: "last" };
					const last =
						path === "init"
							? forbid({
									...base,
									init(url: string) {
										calls++;
										return { url };
									},
								})
							: path === "shadow"
								? forbid({ ...base, hooks: Object.freeze(hooks) })
								: {
										...base,
										hooks: forbid(trap === "isExtensible" ? Object.create(hooks) : hooks),
									};
					await successfulDispatch(earlier(mode), [last, delegate]);
					expect(calls).toBe(1);
					expect(blocked).toBeGreaterThan(0);
				});
			}
	}

	async function successfulDispatch(before: unknown, plugins: FetchPlugin[]) {
		const { client, requests } = served(WIRE.boundScope, rolebookClient(), BASE, {
			before: [before],
		});
		let notices = 0;
		const off = client.rolebook.register({ localChange: () => notices++ });
		const errors: unknown[] = [];
		const onError = (event: ErrorEvent) => errors.push(event.error);
		globalThis.window?.addEventListener("error", onError);
		try {
			const result = await client.$fetch("/sign-out", {
				method: "POST",
				plugins,
				onResponse() {
					expect(notices).toBe(1);
				},
			});
			expect(result.error).toBeNull();
			// Let queued cleanup and any unhandled errors surface before the test ends.
			await flush();
			expect(errors).toEqual([]);
			expect(requests).toHaveLength(1);
			expect(notices).toBe(1);
		} finally {
			globalThis.window?.removeEventListener("error", onError);
			off();
		}
	}

	async function sendConcurrentRequests(
		mode: "copy" | "freeze",
		last: FetchPlugin,
		after: FetchPlugin,
		startB?: Promise<void>,
	) {
		// By default B has registered on the shared hook when A enters its trailing init.
		const sendB = () => sendCapturedRequest(mode, "B", last);
		await Promise.all([
			sendCapturedRequest(mode, "A", last, after),
			startB ? startB.then(sendB) : sendB(),
		]);
	}

	for (const mode of ["copy", "freeze"] as const) {
		for (const property of ["onRequest", "hooks", "init"] as const)
			for (const throws of [false, true])
				test(`hidden proxy capture: ${mode}, ${property}, throws=${throws}`, async () => {
					let calls = 0;
					let inits = 0;
					let hidden = 0;
					const original = () => {
						calls++;
					};
					const init = (url: string) => {
						inits++;
						return { url };
					};
					function hide<T extends object>(owner: T) {
						const value = Reflect.get(owner, property);
						return new Proxy(owner, {
							get(target, key, receiver) {
								const live = Reflect.get(target, key, receiver);
								if (key !== property || live === value) return live;
								hidden++;
								if (throws) throw new Error("invisible capture");
								return value;
							},
						});
					}
					const source = { onRequest: original };
					const hooks = property === "onRequest" ? hide(source) : Object.freeze(source);
					const target = {
						id: "last",
						name: "last",
						hooks,
						...(property === "init" ? { init } : {}),
					};
					const last = property === "onRequest" ? target : hide(target);
					const owner = property === "onRequest" ? source : target;
					const descriptor = Object.getOwnPropertyDescriptor(owner, property);
					await sendCapturedRequest(mode, "A", last);
					expect({ calls, inits, hidden }).toEqual({
						calls: 1,
						inits: property === "init" ? 1 : 0,
						hidden: 1,
					});
					expect(Object.getOwnPropertyDescriptor(owner, property)).toEqual(descriptor);
				});

		for (const timing of ["before registration", "before collection"] as const)
			test(`configurable proxy replacement: ${mode}, ${timing}`, async () => {
				const calls: string[] = [];
				const original = () => {
					calls.push("original");
				};
				const replacement = () => {
					calls.push("replacement");
				};
				const source = { onRequest: original };
				let changed = false;
				let hidden = 0;
				const hooks = new Proxy(source, {
					get(target, key, receiver) {
						if (key !== "onRequest" || !changed) return Reflect.get(target, key, receiver);
						if (target.onRequest !== original) hidden++;
						return replacement;
					},
				});
				const last = { id: "last", name: "last", hooks };
				const after = Object.freeze({
					...delegate,
					init(url: string, opts?: Record<string, unknown>) {
						expect(source.onRequest).not.toBe(original);
						changed = true;
						return delegate.init(url, opts);
					},
				});
				// Stagger B's schema scan into the gap between A's collection and cleanup.
				await sendConcurrentRequests(
					mode,
					last,
					after,
					timing === "before registration" ? Promise.resolve() : undefined,
				);
				expect(hidden).toBeGreaterThan(0);
				expect(calls.sort()).toEqual(["original", "replacement"]);
				expect(source.onRequest).toBe(original);
			});

		for (const path of ["direct", "shadow", "shared"] as const)
			for (const concurrent of path === "shared" ? [true] : [false, true])
				test(`hook cleanup reads: ${mode}, ${path}, concurrent=${concurrent}`, async () => {
					let calls = 0;
					let collected = 0;
					let lateReads = 0;
					const original = () => {
						calls++;
					};
					const hooks = { onRequest: original };
					// onRetry is the final hook Better Fetch collects for each plugin.
					Object.defineProperty(hooks, "onRetry", {
						get() {
							collected++;
						},
					});
					function checkRead() {
						if (collected < (concurrent && path !== "shared" ? 2 : 1)) return;
						lateReads++;
						throw new Error("hook read after collection");
					}
					if (path === "shadow")
						Object.defineProperty(hooks, "onRequest", {
							configurable: false,
							get() {
								checkRead();
								return original;
							},
						});
					const last = { id: "last", name: "last", hooks };
					if (path !== "shadow")
						Object.defineProperty(last, "hooks", {
							get() {
								checkRead();
								return hooks;
							},
						});
					const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
					const container = Object.getOwnPropertyDescriptor(last, "hooks");
					const first = sendCapturedRequest(mode, "A", last);
					const other = path === "shared" ? { id: "other", name: "other", hooks } : last;
					await Promise.all([first, concurrent && sendCapturedRequest(mode, "B", other)]);
					await Promise.resolve();
					expect(collected).toBe(concurrent ? 2 : 1);
					expect(calls).toBe(collected);
					// Only a second pending request on this same direct plugin needs a liveness check.
					expect(lateReads).toBe(concurrent && path === "direct" ? 1 : 0);
					expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
					expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual(container);
				});
	}

	for (const mode of ["copy", "freeze"] as const) {
		for (const timing of [
			"start after mutation",
			"already registered",
			"read shadow",
			"inspect descriptor",
		] as const)
			test(`live proxy hook: ${mode}, ${timing}`, async () => {
				const calls: string[] = [];
				const record =
					(name: string) =>
					({ url }: { url: string | URL }) => {
						calls.push(name + new URL(url).search);
					};
				const original = record("original");
				const replacement = record("replacement");
				const source = { onRequest: original };
				Object.defineProperty(source, "onRequest", { configurable: false, writable: true });
				let current = original;
				let reads = 0;
				const hooks = new Proxy(source, {
					get(target, key, receiver) {
						if (key !== "onRequest") return Reflect.get(target, key, receiver);
						reads++;
						return current;
					},
					set(target, key, value, receiver) {
						if (key !== "onRequest") return Reflect.set(target, key, value, receiver);
						current = value;
						return true;
					},
				});
				const last = { id: "last", name: "last", hooks };
				const mutated = deferred<undefined>();
				const after = Object.freeze({
					id: "after",
					name: "after",
					init(url: string) {
						const shadow = last.hooks;
						expect(shadow).not.toBe(hooks);
						expect(Reflect.set(hooks, "onRequest", replacement)).toBe(true);
						mutated.resolve(undefined);
						if (timing === "read shadow") {
							const before = reads;
							expect(shadow.onRequest).toBe(replacement);
							expect(reads - before).toBe(1);
						} else if (timing === "inspect descriptor") {
							// The backing value stays original, but the live hook changed.
							expect(Object.getOwnPropertyDescriptor(shadow, "onRequest")?.value).toBe(original);
							expect(last.hooks).toBe(hooks);
						}
						return { url };
					},
				});
				await sendConcurrentRequests(
					mode,
					last,
					after,
					timing === "start after mutation" ? mutated.promise : undefined,
				);
				expect(calls.sort()).toEqual(["original?call=A", "replacement?call=B"]);
				expect(last.hooks).toBe(hooks);
				expect(hooks.onRequest).toBe(replacement);
				expect(source.onRequest).toBe(original);
			});

		test(`live proxy plugin: ${mode}`, async () => {
			const calls: string[] = [];
			const record =
				(name: string) =>
				({ url }: { url: string | URL }) => {
					calls.push(name + new URL(url).search);
				};
			const original = record("original");
			const hooks = { onRequest: original };
			const swapped = { onRequest: record("replacement") };
			const target = { id: "last", name: "last", hooks };
			let current = hooks;
			const last = new Proxy(target, {
				get(plugin, key, receiver) {
					return key === "hooks" ? current : Reflect.get(plugin, key, receiver);
				},
			});
			const after = Object.freeze({
				id: "after",
				name: "after",
				init(url: string) {
					expect(hooks.onRequest).not.toBe(original);
					current = swapped;
					return { url };
				},
			});
			await sendConcurrentRequests(mode, last, after);
			expect(calls.sort()).toEqual(["original?call=A", "replacement?call=B"]);
			expect(last.hooks).toBe(swapped);
			expect(target.hooks).toBe(hooks);
			expect(hooks.onRequest).toBe(original);
		});
	}

	for (const mode of ["copy", "freeze"] as const)
		for (const frozenInit of [false, true])
			for (const shape of ["sealed", "frozen", "extensible", "sealed accessor"] as const)
				for (const operation of [
					"freeze",
					"seal",
					"prevent extensions",
					"retained prevent extensions",
					"lock request",
					"replace request",
					"extra",
				] as const)
					test(`shadow hook integrity: ${mode}, frozen init=${frozenInit}, ${shape}, ${operation}`, async () => {
						const calls: string[] = [];
						const record =
							(name: string) =>
							({ url }: { url: string | URL }) => {
								calls.push(name + new URL(url).search);
							};
						const original = record("original");
						const replacement = record("replacement");
						const marker = Symbol("marker");
						const hooks: { onRequest: typeof original; [marker]: number; extra?: number } = {
							onRequest: original,
							[marker]: 0,
						};
						const extensible = shape === "extensible";
						if (shape === "sealed accessor")
							Object.defineProperty(hooks, "onRequest", { get: () => original });
						if (extensible) Object.defineProperty(hooks, "onRequest", { configurable: false });
						else if (shape === "frozen") Object.freeze(hooks);
						else Object.seal(hooks);
						const last = { id: "last", name: "last", hooks };
						const container = Object.getOwnPropertyDescriptor(last, "hooks");
						const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
						const replaced = operation === "replace request" && Boolean(descriptor?.writable);
						const after = {
							id: "after",
							name: "after",
							init(url: string) {
								const shadow = last.hooks;
								expect(shadow).not.toBe(hooks);
								if (operation === "freeze") {
									Object.freeze(shadow);
									expect(Object.isFrozen(shadow)).toBe(true);
								} else if (operation === "seal") {
									Object.seal(shadow);
									expect(Object.isSealed(shadow)).toBe(true);
								} else if (operation === "prevent extensions") Object.preventExtensions(shadow);
								else if (operation === "retained prevent extensions") {
									expect(Object.isExtensible(shadow)).toBe(extensible);
									if (extensible) hooks.extra = 2;
									Object.preventExtensions(hooks);
									expect(Object.isExtensible(shadow)).toBe(false);
									if (extensible) delete hooks.extra;
								} else if (operation === "lock request") {
									expect(Reflect.defineProperty(shadow, "onRequest", { configurable: false })).toBe(
										true,
									);
									expect(shadow.onRequest).toBe(original);
									expect(last.hooks).toBe(hooks);
								} else if (operation === "replace request") {
									expect(Reflect.defineProperty(shadow, "onRequest", { value: replacement })).toBe(
										replaced,
									);
									expect(last.hooks).toBe(replaced ? hooks : shadow);
								} else {
									expect(
										Reflect.defineProperty(shadow, "extra", {
											configurable: true,
											enumerable: true,
											value: 2,
										}),
									).toBe(extensible);
									if (extensible) {
										expect(hooks.extra).toBe(2);
										delete shadow.extra;
										expect(Object.hasOwn(hooks, "extra")).toBe(false);
										shadow.extra = 1;
										expect(hooks.extra).toBe(1);
									}
								}
								expect(Object.keys(shadow)).toEqual(Object.keys(hooks));
								expect(Reflect.ownKeys(shadow)).toEqual(Reflect.ownKeys(hooks));
								const copy = { ...shadow };
								expect(copy[marker]).toBe(0);
								expect(copy.onRequest).toBe(shadow.onRequest);
								expect(copy.extra).toBe(hooks.extra);
								expect(Object.isExtensible(shadow)).toBe(Object.isExtensible(hooks));
								return { url };
							},
						};
						if (frozenInit) Object.freeze(after);
						const init = Object.getOwnPropertyDescriptor(after, "init");
						await sendConcurrentRequests(mode, last, after);
						expect(calls.sort()).toEqual([
							"original?call=A",
							replaced ? "replacement?call=B" : "original?call=B",
						]);
						expect(last.hooks).toBe(hooks);
						expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual(container);
						expect(Object.getOwnPropertyDescriptor(after, "init")).toEqual(init);
						expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(
							replaced
								? { ...descriptor, value: replacement }
								: operation === "freeze" && descriptor && "value" in descriptor
									? { ...descriptor, writable: false }
									: descriptor,
						);
						expect(Object.isFrozen(hooks)).toBe(shape === "frozen" || operation === "freeze");
						expect(Object.isSealed(hooks)).toBe(
							!extensible || operation === "seal" || operation === "freeze",
						);
						expect(Object.isExtensible(hooks)).toBe(
							extensible && ["lock request", "replace request", "extra"].includes(operation),
						);
					});

	for (const mode of ["copy", "freeze"] as const)
		for (const operation of [
			"delete before has",
			"delete before hasOwn",
			"delete before descriptor",
			"retained prevent extensions",
			"shadow prevent extensions",
			"tighten through shadow",
			"tighten before descriptor",
			"tighten before read",
			"set prototype",
			"retained prototype",
			"inherited request",
		] as const)
			test(`shadow hook synchronization: ${mode}, ${operation}`, async () => {
				const calls: string[] = [];
				const record =
					(name: string) =>
					({ url }: { url: string | URL }) => {
						calls.push(name + new URL(url).search);
					};
				const original = record("original");
				const replacement = record("replacement");
				const inherited = operation === "inherited request";
				const proto = { onRequest: original };
				const hooks: { onRequest: typeof original; onSuccess?: () => void; marker?: number } =
					inherited ? Object.create(proto) : { onRequest: original, onSuccess() {} };
				if (!inherited) Object.defineProperty(hooks, "onRequest", { configurable: false });
				if (inherited || operation.startsWith("delete")) Object.preventExtensions(hooks);
				const last = { id: "last", name: "last", hooks };
				const container = Object.getOwnPropertyDescriptor(last, "hooks");
				const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
				const after = {
					id: "after",
					name: "after",
					init(url: string) {
						const shadow = last.hooks;
						expect(shadow).not.toBe(hooks);
						if (inherited) {
							// A non-extensible object accepts only its current prototype.
							// Its inherited hook can still change through the retained prototype.
							proto.onRequest = replacement;
							Object.setPrototypeOf(shadow, proto);
							expect(last.hooks).toBe(hooks);
							expect(shadow.onRequest).toBe(replacement);
						} else if (operation === "set prototype" || operation === "retained prototype") {
							const next = { marker: 1 };
							if (operation === "set prototype") Object.setPrototypeOf(shadow, next);
							else Object.setPrototypeOf(hooks, next);
							expect(Object.getPrototypeOf(hooks)).toBe(next);
							expect(Object.getPrototypeOf(shadow)).toBe(next);
							expect(hooks.marker).toBe(1);
							expect(shadow.marker).toBe(1);
							const final = { marker: 2 };
							Object.setPrototypeOf(hooks, final);
							Object.preventExtensions(hooks);
							expect(Object.getPrototypeOf(shadow)).toBe(final);
							expect(Reflect.setPrototypeOf(shadow, next)).toBe(false);
							expect(Reflect.setPrototypeOf(shadow, final)).toBe(true);
							expect(shadow.marker).toBe(2);
						} else if (operation.startsWith("tighten")) {
							expect(Reflect.defineProperty(shadow, "onSuccess", { configurable: false })).toBe(
								true,
							);
							const next = () => {};
							if (operation === "tighten through shadow") {
								expect(Reflect.defineProperty(shadow, "onSuccess", { writable: false })).toBe(true);
							} else {
								Object.preventExtensions(shadow);
								Object.defineProperty(hooks, "onSuccess", { writable: false, value: next });
								if (operation === "tighten before read") expect(shadow.onSuccess).toBe(next);
							}
							const value = operation === "tighten through shadow" ? hooks.onSuccess : next;
							expect(Object.getOwnPropertyDescriptor(shadow, "onSuccess")).toEqual({
								configurable: false,
								enumerable: true,
								writable: false,
								value,
							});
							expect(shadow.onSuccess).toBe(value);
						} else {
							if (operation === "retained prevent extensions") {
								expect(Object.isExtensible(shadow)).toBe(true);
								Object.preventExtensions(hooks);
								expect(Object.isExtensible(shadow)).toBe(false);
							} else if (operation === "shadow prevent extensions")
								Object.preventExtensions(shadow);
							expect(Object.isExtensible(hooks)).toBe(false);
							expect(Object.isSealed(hooks)).toBe(false);
							delete hooks.onSuccess;
							if (operation === "delete before hasOwn")
								expect(Object.hasOwn(shadow, "onSuccess")).toBe(false);
							if (operation === "delete before descriptor")
								expect(Object.getOwnPropertyDescriptor(shadow, "onSuccess")).toBeUndefined();
							expect("onSuccess" in shadow).toBe(false);
							expect(Object.hasOwn(shadow, "onSuccess")).toBe(false);
							expect(Object.getOwnPropertyDescriptor(shadow, "onSuccess")).toBeUndefined();
						}
						return { url };
					},
				};
				const init = Object.getOwnPropertyDescriptor(after, "init");
				await sendConcurrentRequests(mode, last, after);
				expect(calls.sort()).toEqual([
					"original?call=A",
					inherited ? "replacement?call=B" : "original?call=B",
				]);
				expect(last.hooks).toBe(hooks);
				expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual(container);
				expect(Object.getOwnPropertyDescriptor(after, "init")).toEqual(init);
				expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
			});

	test("a hook container can refuse preventExtensions and accept a definition without storing it", async () => {
		const source = { onRequest() {} };
		Object.defineProperty(source, "onRequest", { configurable: false });
		const hooks = new Proxy(source, {
			preventExtensions: () => false,
			defineProperty: (_target, key) => key === "extra",
		});
		const last = { id: "last", name: "last", hooks };
		const after = Object.freeze({
			id: "after",
			name: "after",
			init(url: string) {
				const shadow = last.hooks;
				expect(shadow).not.toBe(hooks);
				expect(Reflect.preventExtensions(shadow)).toBe(false);
				expect(Object.isExtensible(shadow)).toBe(true);
				expect(Reflect.defineProperty(shadow, "extra", { configurable: true })).toBe(true);
				expect(Object.hasOwn(shadow, "extra")).toBe(false);
				expect(Reflect.ownKeys(shadow)).toEqual(["onRequest"]);
				return { url };
			},
		});
		const { client, requests } = served(WIRE.boundScope, rolebookClient(), BASE, {
			before: [earlier("copy")],
		});
		await client.$fetch("/sign-out", { method: "POST", plugins: [last, after] });
		expect(requests).toHaveLength(1);
		expect(last.hooks).toBe(hooks);
	});

	for (const shape of ["sealed", "frozen", "sealed accessor"] as const)
		test(`hook reflection during collection: ${shape}`, async () => {
			const original = () => {};
			const replacement = () => {};
			const hooks = { onRequest: original, onResponse() {} };
			let current = original;
			if (shape === "sealed accessor")
				Object.defineProperty(hooks, "onRequest", {
					get: () => current,
					set(value) {
						current = value;
					},
				});
			if (shape === "frozen") Object.freeze(hooks);
			else Object.seal(hooks);
			const last = { id: "last", name: "last", hooks };
			const after = {
				id: "after",
				name: "after",
				init(url: string) {
					const shadow = last.hooks;
					expect(shadow).not.toBe(hooks);
					expect(Object.keys(shadow)).toEqual(Object.keys(hooks));
					expect("onResponse" in shadow).toBe(true);
					expect("missing" in shadow).toBe(false);
					expect(Object.getOwnPropertyDescriptor(shadow, "missing")).toBeUndefined();
					const copy = { ...shadow };
					expect(copy.onResponse).toBe(hooks.onResponse);
					expect(copy.onRequest).not.toBe(original);
					expect(Object.getOwnPropertyDescriptor(shadow, "onResponse")).toEqual({
						...Object.getOwnPropertyDescriptor(hooks, "onResponse"),
						configurable: true,
					});
					const desc = Object.getOwnPropertyDescriptor(shadow, "onRequest");
					expect(desc?.configurable).toBe(true);
					expect(shape === "sealed accessor" ? desc?.get?.() : desc?.value).toBe(copy.onRequest);
					expect(() => {
						delete (shadow as Partial<typeof hooks>).onResponse;
					}).toThrow(TypeError);
					if (shape !== "frozen") {
						hooks.onRequest = replacement;
						const live = Object.getOwnPropertyDescriptor(shadow, "onRequest");
						expect(shape === "sealed accessor" ? live?.get?.() : live?.value).toBe(replacement);
						expect(last.hooks).toBe(hooks);
					}
					return { url };
				},
			};
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("copy")],
			});
			await client.$fetch("/sign-out", { method: "POST", plugins: [last, Object.freeze(after)] });
			expect(last.hooks).toBe(hooks);
		});

	for (const mode of ["freeze", "copy"] as const)
		for (const shape of [
			"writable",
			"inherited",
			"sealed",
			"replace hooks",
			"accessor",
			"inherited accessor",
			"inherited read-only",
			"inherited getter",
			"frozen",
			"read-only",
		] as const)
			for (const overlap of [true, false])
				test(`shared hook assignment during collection: ${mode}, ${shape}, overlap=${overlap}`, async () => {
					const make = () =>
						served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier(mode)] }).client;
					const a = make();
					const b = make();
					const c = make();
					const notices: string[] = [];
					const offA = a.rolebook.register({ localChange: () => notices.push("A") });
					const offB = b.rolebook.register({ localChange: () => notices.push("B") });
					const offC = c.rolebook.register({ localChange: () => notices.push("C") });
					const calls: string[] = [];
					const original = ({ url }: { url: string | URL }) => {
						calls.push(`original${new URL(url).search}`);
					};
					const replacement: typeof original = ({ url }) => {
						calls.push(`replacement${new URL(url).search}`);
					};
					const source = { onRequest: original };
					const inherited = shape.startsWith("inherited");
					const hooks: typeof source = inherited ? Object.create(source) : source;
					const accessor = shape === "accessor" || shape === "inherited accessor";
					let current = original;
					let writes = 0;
					if (accessor)
						Object.defineProperty(source, "onRequest", {
							enumerable: false,
							get: () => current,
							set(value: typeof original) {
								expect(this).toBe(hooks);
								writes++;
								current = value;
							},
						});
					if (shape === "sealed") Object.seal(hooks);
					if (shape === "frozen" || shape === "replace hooks") Object.freeze(hooks);
					if (shape === "read-only" || shape === "inherited read-only")
						Object.defineProperty(source, "onRequest", { writable: false });
					if (shape === "inherited getter")
						Object.defineProperty(source, "onRequest", { get: () => original });
					const last = { id: "last", name: "last", hooks };
					const replacementHooks = { onRequest: replacement };
					const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
					const container = Object.getOwnPropertyDescriptor(last, "hooks");
					const locked =
						shape === "frozen" || shape.endsWith("read-only") || shape === "inherited getter";
					const after = {
						id: "after",
						name: "after",
						init(url: string) {
							// A has collected its wrapper, but B still needs the shared property.
							expect(last.hooks.onRequest).not.toBe(original);
							if (shape === "inherited accessor")
								expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")?.enumerable).toBe(false);
							if (locked) {
								expect(() => {
									last.hooks.onRequest = replacement;
								}).toThrow(TypeError);
								expect(last.hooks.onRequest).not.toBe(original);
							} else {
								if (shape === "replace hooks") last.hooks = replacementHooks;
								else if (shape === "sealed") last.hooks.onRequest = replacement;
								else hooks.onRequest = replacement;
								expect(last.hooks.onRequest).toBe(replacement);
							}
							return { url };
						},
					};
					const first = a.$fetch("/sign-out?call=A", { method: "POST", plugins: [last, after] });
					const stopped = new Error("response stopped");
					const before: string[] = [];
					const send = (client: typeof b, id: string) =>
						rejectionOf(
							client.$fetch(`/sign-out?call=${id}`, {
								method: "POST",
								plugins: [last, delegate],
								onResponse({ request }) {
									const tag = Object.getOwnPropertySymbols(request).find(
										(key) => key.description === "rolebook.request",
									);
									if (!tag) throw new Error("missing state");
									expect(Reflect.get(request, tag)).toMatchObject({
										hasTailOnRequest: locked || id === "C",
										readyToDispatch: true,
									});
									before.push(...notices.filter((item) => item === id));
									throw stopped;
								},
							}),
						);
					const second = send(b, "B");
					// C reaches the schema after A's write, either just before B's
					// queued release or just after it.
					await Promise.resolve();
					if (!overlap) await Promise.resolve();
					const third = send(c, "C");
					await first;
					expect(await second).toBe(stopped);
					expect(await third).toBe(stopped);
					expect(before.sort()).toEqual(["B", "C"]);
					expect(calls.sort()).toEqual([
						"original?call=A",
						locked ? "original?call=B" : "replacement?call=B",
						locked ? "original?call=C" : "replacement?call=C",
					]);
					expect(notices.sort()).toEqual(["A", "B", "C"]);
					expect(writes).toBe(accessor ? 1 : 0);
					expect(last.hooks).toBe(shape === "replace hooks" ? replacementHooks : hooks);
					expect(last.hooks.onRequest).toBe(locked ? original : replacement);
					expect(Object.getOwnPropertyDescriptor(last, "hooks")).toEqual({
						...container,
						value: last.hooks,
					});
					expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(
						locked || accessor || shape === "replace hooks"
							? descriptor
							: {
									configurable: true,
									enumerable: true,
									writable: true,
									...descriptor,
									value: replacement,
								},
					);
					offA();
					offB();
					offC();
				});

	for (const shape of ["read-only", "getter", "accessor", "writable"] as const)
		test(`inherited init during collection: ${shape}`, async () => {
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("copy")],
			});
			const original = (url: string) => ({ url });
			let calls = 0;
			const replacement = (url: string) => {
				calls++;
				return { url };
			};
			let current = original;
			const receivers: unknown[] = [];
			const proto = Object.defineProperty(
				{},
				"init",
				shape === "getter" || shape === "accessor"
					? {
							get: () => current,
							...(shape === "accessor"
								? {
										set(this: unknown, value: typeof original) {
											receivers.push(this);
											current = value;
										},
									}
								: {}),
						}
					: { value: original, writable: shape === "writable" },
			);
			const last: { id: string; name: string; init: typeof original } = Object.assign(
				Object.create(proto),
				{ id: "last", name: "last" },
			);
			const first = Object.freeze({
				id: "first",
				name: "first",
				init(url: string) {
					expect(last.init).not.toBe(original);
					const descriptor = Object.getOwnPropertyDescriptor(last, "init");
					if (shape === "accessor") last.init = replacement;
					else if (shape !== "writable")
						expect(() => {
							last.init = replacement;
						}).toThrow(TypeError);
					expect(descriptor?.enumerable).toBe(false);
					return { url };
				},
			});
			await client.$fetch("/health", { plugins: [first, last] });
			expect(Object.hasOwn(last, "init")).toBe(false);
			expect(receivers).toHaveLength(shape === "accessor" ? 1 : 0);
			if (shape === "accessor") expect(receivers[0]).toBe(last);
			expect(calls).toBe(receivers.length);
			expect(last.init).toBe(current);
		});

	for (const frozen of [false, true])
		test(`shadow hook writes during collection, frozen=${frozen}`, async () => {
			const make = () =>
				served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("freeze")] }).client;
			const calls: string[] = [];
			const original = () => {
				calls.push("request");
			};
			const response = () => {
				calls.push("replacement");
			};
			const hooks = {
				onRequest: original,
				onResponse() {
					calls.push("response");
				},
			};
			if (frozen) Object.freeze(hooks);
			else Object.seal(hooks);
			const last = { id: "last", name: "last", hooks };
			const after = {
				id: "after",
				name: "after",
				init(url: string) {
					const captured = last.hooks.onRequest;
					expect(captured).not.toBe(original);
					if (frozen) {
						expect(() => {
							last.hooks.onRequest = response;
						}).toThrow(TypeError);
						// Function bodies default to sloppy mode even in an ES module.
						const assign = new Function("hooks", "fn", "hooks.onRequest = fn");
						assign(last.hooks, response);
						expect(Reflect.set(last.hooks, "onRequest", response)).toBe(false);
					} else {
						last.hooks.onResponse = response;
						expect(hooks.onResponse).toBe(response);
					}
					expect(last.hooks.onRequest).toBe(captured);
					return { url };
				},
			};
			await Promise.all([
				make().$fetch("/health", { plugins: [last, after] }),
				make().$fetch("/health", { plugins: [last] }),
			]);
			expect(last.hooks).toBe(hooks);
			expect(hooks.onRequest).toBe(original);
			if (!frozen) expect(hooks.onResponse).toBe(response);
			expect(calls.sort()).toEqual(
				frozen
					? ["request", "request", "response", "response"]
					: ["replacement", "request", "request", "response"],
			);
		});

	for (const shape of ["own", "inherited", "sealed"] as const)
		test(`a cold client preserves init attributes and restores an untouched hook accessor, ${shape}`, async () => {
			const inherited = shape === "inherited";
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("copy")],
			});
			const original = () => {};
			const hooks = {
				get onRequest() {
					return original;
				},
				set onRequest(_value: typeof original) {
					throw new Error("collecting a hook must not call its setter");
				},
			};
			const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
			const init = (url: string) => ({ url });
			const plugin = { id: "last", name: "last", hooks };
			const last: typeof plugin & { init: typeof init } = inherited
				? Object.assign(Object.create({ init }), plugin)
				: { ...plugin, init };
			if (!inherited) Object.defineProperty(last, "init", { enumerable: false });
			if (shape === "sealed") Object.seal(last);
			const before = Object.getOwnPropertyDescriptor(last, "init");
			const first = Object.freeze({
				id: "first",
				name: "first",
				init(url: string) {
					expect(last.init).not.toBe(init);
					expect(Object.getOwnPropertyDescriptor(last, "init")).toEqual({
						configurable: shape !== "sealed",
						enumerable: inherited,
						writable: true,
						value: last.init,
					});
					return { url };
				},
			});
			await client.$fetch("/health", { plugins: [first, last] });
			expect(Object.getOwnPropertyDescriptor(last, "init")).toEqual(before);
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
		});

	for (const asyncInit of [false, true])
		test(`a frozen final initializer fails without patching its own hook, async=${asyncInit}`, async () => {
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("freeze")],
			});
			const hooks = { onRequest() {} };
			Object.defineProperty(hooks, "onRequest", { enumerable: false, writable: false });
			const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
			const stopped = new Error("init failed");
			let during: PropertyDescriptor | undefined;
			const last = Object.freeze({
				id: "last-throws",
				name: "last-throws",
				hooks,
				init() {
					during = Object.getOwnPropertyDescriptor(hooks, "onRequest");
					if (asyncInit) return Promise.reject(stopped);
					throw stopped;
				},
			});
			expect(
				await rejectionOf(client.$fetch("/sign-out", { method: "POST", plugins: [last] })),
			).toBe(stopped);
			expect(during).toEqual(descriptor);
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
		});

	for (const stage of ["request hook", "trailing init", "frozen trailing init"] as const)
		test(`a throwing ${stage} leaves the captured final hook untouched`, async () => {
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("freeze")],
			});
			const hookError = new Error("foreign hook");
			const hooks = {
				onRequest() {
					throw hookError;
				},
			};
			Object.defineProperty(hooks, "onRequest", { enumerable: false, writable: false });
			const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
			const last = { id: "last", name: "last", hooks };
			const stopped = new Error(stage);
			const fail = () => {
				if (stage !== "frozen trailing init")
					expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
				throw stopped;
			};
			const after = { id: "after", name: "after", init: fail };
			if (stage === "frozen trailing init") Object.freeze(after);
			const pending = rejectionOf(
				stage === "request hook"
					? client.$fetch("/health", { plugins: [last], onRequest: fail })
					: client.$fetch("/health", { plugins: [last, after] }),
			);
			await Promise.resolve();
			const foreign = createAuthClient({ baseURL: BASE });
			const reader = rejectionOf(
				foreign.$fetch("/health", {
					plugins: [last],
					customFetchImpl: async () => Response.json({}),
				}),
			);
			const error = await pending;
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
			expect(await reader).toBe(hookError);
			expect(error).toBe(stopped);
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
		});

	for (const headers of ["fresh", "omitted", "borrowed"] as const)
		test(`a concurrent client omitting plugins cannot claim a waiting request with ${headers} headers`, async () => {
			const server = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("freeze")],
			});
			const a = server.client;
			const b = createAuthClient({ baseURL: BASE });
			const entered = deferred<undefined>();
			const resume = deferred<undefined>();
			const notices: string[] = [];
			const off = a.rolebook.register({ localChange: () => notices.push("A") });
			const stopped = new Error("response stopped");
			let savedA: ReturnType<typeof served>["fetch"] | undefined;
			let headersA: unknown;
			const waiting = Object.freeze({
				id: "waiting",
				name: "waiting",
				async init(url: string, opts?: Record<string, unknown>) {
					const options = Object.fromEntries(Object.entries(opts ?? {}));
					expect(Object.isFrozen(options.plugins)).toBe(true);
					savedA = options.customFetchImpl as ReturnType<typeof served>["fetch"];
					headersA = options.headers;
					entered.resolve(undefined);
					await resume.promise;
					delete options.plugins;
					return { url, options };
				},
			});
			const omitList = {
				id: "omit",
				name: "omit",
				init(url: string, opts?: Record<string, unknown>) {
					const options = Object.fromEntries(Object.entries(opts ?? {}));
					expect(options.headers).toBeDefined();
					expect(options.headers).not.toBe(headersA);
					if (headers === "omitted") delete options.headers;
					if (headers === "borrowed") options.headers = headersA;
					delete options.plugins;
					return { url, options };
				},
			};
			const mutable = {
				id: "mutable",
				name: "mutable",
				init(url: string, opts?: Record<string, unknown>) {
					return { url, options: { ...opts, customFetchImpl: async () => Response.json({}) } };
				},
			};
			Object.defineProperty(mutable, "init", { enumerable: false, writable: false });
			const descriptor = Object.getOwnPropertyDescriptor(mutable, "init");
			let beforeHook: string[] | undefined;
			const pending = rejectionOf(
				a.$fetch("/sign-out", {
					method: "POST",
					plugins: [waiting, mutable],
					onResponse() {
						beforeHook = [...notices];
						throw stopped;
					},
				}),
			);
			await entered.promise;
			// Start discovery only after the first request enters the frozen list path.
			const controller = await startedOn(server);
			let duringB: string[];
			let restoredDuringB: boolean;
			try {
				if (!savedA) throw new Error("missing transport");
				expect(mutable.init).not.toBe(descriptor?.value);
				let wrappedB: typeof savedA | undefined;
				if (headers === "borrowed") {
					await served().client.$fetch("/health", {
						onRequest(context) {
							wrappedB = context.customFetchImpl as typeof savedA;
						},
					});
					expect(wrappedB).toBeFunction();
					expect(wrappedB).not.toBe(savedA);
				}
				await b.$fetch("/sign-out", {
					method: "POST",
					plugins: [omitList, mutable],
					customFetchImpl: wrappedB ?? savedA,
				});
				duringB = [...notices];
				restoredDuringB = mutable.init === descriptor?.value;
				await flush();
				expect(controller.getSnapshot().status).toBe("ready");
				server.set("signed_out");
			} finally {
				resume.resolve(undefined);
			}
			expect(await pending).toBe(stopped);
			await flush();
			expect(Object.getOwnPropertyDescriptor(mutable, "init")).toEqual(descriptor);
			expect({
				duringB,
				restoredDuringB,
				beforeHook,
				afterA: notices,
				status: controller.getSnapshot().status,
			}).toEqual({
				duringB: [],
				restoredDuringB: false,
				beforeHook: ["A"],
				afterA: ["A"],
				status: "signed_out",
			});
			controller.stop();
			off();
		});

	for (const inherited of [false, true])
		test(`concurrent frozen lists restore the final hook on capture, inherited=${inherited}`, async () => {
			const make = () =>
				served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("freeze")] }).client;
			const a = make();
			const b = make();
			const entered = deferred<undefined>();
			const resume = deferred<undefined>();
			const notices: string[] = [];
			const offA = a.rolebook.register({ localChange: () => notices.push("A") });
			const offB = b.rolebook.register({ localChange: () => notices.push("B") });
			const calls: string[] = [];
			const original = {
				async onRequest(context: { url: string | URL }) {
					const url = new URL(context.url);
					calls.push(url.search);
					if (url.search === "?call=hold") {
						entered.resolve(undefined);
						await resume.promise;
					}
				},
			};
			const hooks: typeof original = inherited ? Object.create(original) : original;
			const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
			const onRequest = hooks.onRequest;
			const first = {
				id: "first",
				name: "first",
				init: (url: string) => ({ url }),
				hooks: { onRequest() {} },
			};
			const last = { id: "last", name: "last", hooks, init: (url: string) => ({ url }) };
			const plugins = [first, last, { id: "after", name: "after" }];
			const pending = a.$fetch("/sign-out?call=hold", { method: "POST", plugins });
			await entered.promise;
			try {
				expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
				expect(hooks.onRequest).toBe(onRequest);
				await createAuthClient({ baseURL: BASE }).$fetch("/health?call=other", {
					plugins: [last],
					customFetchImpl: async () => Response.json({}),
				});
				expect(notices).toEqual([]);
				await b.$fetch("/sign-out?call=second", { method: "POST", plugins });
				expect(notices).toEqual(["B"]);
				expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
				expect(hooks.onRequest).toBe(onRequest);
			} finally {
				resume.resolve(undefined);
			}
			await pending;
			expect(calls).toEqual(["?call=hold", "?call=other", "?call=second"]);
			expect(notices).toEqual(["B", "A"]);
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
			expect(hooks.onRequest).toBe(onRequest);
			offA();
			offB();
		});

	for (const frozen of [false, true])
		test(`a rejected initializer leaves the final request hook untouched, frozen=${frozen}`, async () => {
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("freeze")],
			});
			const hooks = { onRequest() {} };
			const descriptor = Object.getOwnPropertyDescriptor(hooks, "onRequest");
			const stopped = new Error("init failed");
			const first = {
				id: "first",
				name: "first",
				init() {
					expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
					throw stopped;
				},
			};
			if (frozen) Object.freeze(first);
			const last = Object.freeze({ id: "last", name: "last", hooks });
			expect(await rejectionOf(client.$fetch("/health", { plugins: [first, last] }))).toBe(stopped);
			expect(Object.getOwnPropertyDescriptor(hooks, "onRequest")).toEqual(descriptor);
		});

	test("request state prefers the schema and headers to a borrowed transport", async () => {
		const plugin = rolebookClient().fetchPlugins[0];
		const onRequest = plugin?.hooks?.onRequest;
		if (!plugin?.init || !onRequest) throw new Error("missing request hooks");
		const headers = {};
		const { options } = await plugin.init("/health", { headers });
		const customFetchImpl = options?.customFetchImpl;
		expect(customFetchImpl).toBeDefined();
		for (const [context, tracked] of [
			[{ headers, customFetchImpl, plugins: [{ id: "apply-schema" }] }, false],
			[{ headers: {}, customFetchImpl }, false],
			[{ headers: null, customFetchImpl }, false],
			[{ headers, customFetchImpl: fetch }, true],
			[{ customFetchImpl }, true],
		] as const) {
			await onRequest(context as never);
			expect("pipeTo" in context).toBe(tracked);
		}
		const bare = await plugin.init("/health", {});
		const context = { customFetchImpl: bare.options?.customFetchImpl, headers: {} };
		await onRequest(context as never);
		expect("pipeTo" in context).toBe(true);
	});

	for (const mode of ["copy", "replace transport", "omit plugins", "concurrent"] as const)
		test(`waiting string-only initializer before a mutable replacement: ${mode}`, async () => {
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("freeze")],
			});
			const entered = deferred<undefined>();
			const resume = deferred<undefined>();
			let cached: ReturnType<typeof served>["fetch"] | undefined;
			const waiting = Object.freeze({
				id: "waiting",
				name: "waiting",
				async init(url: string, opts?: Record<string, unknown>) {
					const options = Object.fromEntries(Object.entries(opts ?? {}));
					expect(Object.isFrozen(options.plugins)).toBe(true);
					cached = options.customFetchImpl as ReturnType<typeof served>["fetch"];
					entered.resolve(undefined);
					await resume.promise;
					if (mode === "omit plugins") delete options.plugins;
					if (mode === "replace transport") options.customFetchImpl = async () => Response.error();
					return { url, options };
				},
			});
			const visits: string[] = [];
			const mutable = {
				id: "mutable",
				name: "mutable",
				init(url: string, opts?: Record<string, unknown>) {
					expect(this).toBe(mutable);
					return {
						url,
						options: {
							...opts,
							baseURL: `${BASE}/moved`,
							async customFetchImpl(input: string | URL | Request) {
								visits.push(String(input));
								return Response.json({});
							},
						},
					};
				},
			};
			Object.defineProperty(mutable, "init", { writable: false, enumerable: false });
			const descriptor = Object.getOwnPropertyDescriptor(mutable, "init");
			const signals: string[] = [];
			const off = client.rolebook.register({ localChange: () => signals.push("change") });
			const stopped = new Error("response stopped");
			let beforeHook = -1;
			const pending = rejectionOf(
				client.$fetch("/sign-out", {
					method: "POST",
					plugins: [waiting, mutable],
					onRequest(ctx) {
						ctx.baseURL = thirdParty;
					},
					onResponse() {
						beforeHook = signals.length;
						throw stopped;
					},
				}),
			);
			await entered.promise;
			try {
				expect(mutable.init).not.toBe(descriptor?.value);
				if (mode === "concurrent") {
					if (!cached) throw new Error("missing transport");
					const unrelated = createAuthClient({ baseURL: BASE });
					await unrelated.$fetch("/sign-out", {
						method: "POST",
						plugins: [mutable],
						customFetchImpl: cached,
					});
					expect(visits).toEqual([`${BASE}/moved/sign-out`]);
					expect(signals).toEqual([]);
					expect(mutable.init).not.toBe(descriptor?.value);
				}
			} finally {
				resume.resolve(undefined);
			}
			expect(await pending).toBe(stopped);
			expect(visits.at(-1)).toBe(`${BASE}/moved/sign-out`);
			expect({ beforeHook, signals, restored: mutable.init === descriptor?.value }).toEqual({
				beforeHook: 1,
				signals: ["change"],
				restored: true,
			});
			expect(Object.getOwnPropertyDescriptor(mutable, "init")).toEqual(descriptor);
			off();
		});

	for (const mode of ["frozen", "pipeTo"] as const)
		test(`dispatch preserves an earlier hook's ${mode} context`, async () => {
			const { client } = served();
			const signals: string[] = [];
			const off = client.rolebook.register({ localChange: () => signals.push("change") });
			const pipeTo = () => {};
			await client.$fetch("/sign-out", {
				method: "POST",
				onRequest(context) {
					if (mode === "frozen") Object.freeze(context);
					else Object.defineProperty(context, "pipeTo", { value: pipeTo });
				},
				onResponse({ request }) {
					if (mode === "frozen") expect(Object.isFrozen(request)).toBe(true);
					else expect(request).toMatchObject({ pipeTo, duplex: "half" });
					expect(signals).toEqual(["change"]);
				},
			});
			off();
		});

	test("untracked options leave request contexts alone", async () => {
		const onRequest = rolebookClient().fetchPlugins[0]?.hooks?.onRequest;
		if (!onRequest) throw new Error("missing request hook");
		for (const context of [
			null,
			undefined,
			{},
			{ plugins: [null, 1, {}] },
			{ customFetchImpl: fetch },
		]) {
			await onRequest(context as never);
			if (context) expect("pipeTo" in context).toBe(false);
		}
	});

	for (const wrap of [false, true])
		test(`frozen list and string-only options preserve early notification, wrap=${wrap}`, async () => {
			const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
				before: [earlier("freeze")],
			});
			const strip = Object.freeze({
				id: "string-only",
				name: "string-only",
				init(url: string, opts?: Record<string, unknown>) {
					const options = Object.fromEntries(Object.entries(opts ?? {}));
					const forward = options.customFetchImpl as ReturnType<typeof served>["fetch"];
					if (wrap)
						options.customFetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
							await Promise.resolve();
							return forward(String(input), { method: init?.method ?? "GET" });
						};
					return { url, options };
				},
			});
			const signals: string[] = [];
			const off = client.rolebook.register({ localChange: () => signals.push("change") });
			const stopped = new Error("response hook stopped");
			expect(
				await rejectionOf(
					client.$fetch("/sign-out", {
						method: "POST",
						plugins: [strip],
						customFetchImpl: async () => new Response(null, { status: 204 }),
						onResponse() {
							expect(signals).toEqual(["change"]);
							throw stopped;
						},
					}),
				),
			).toBe(stopped);
			expect(signals).toEqual(["change"]);
			off();
		});

	for (const count of [1, 2])
		for (const timing of ["sync", "microtask", "timer"] as const)
			for (const change of ["throw", "transport", "baseURL"] as const)
				test(`frozen init chain: count=${count}, ${timing}, ${change}`, async () => {
					const server = served(WIRE.boundScope, rolebookClient(), BASE, {
						before: [earlier("freeze")],
					});
					const boom = new Error("frozen init failed");
					const stopped = new Error("response hook stopped");
					const frozen = Array.from({ length: count }, (_, index) => {
						const init = (url: string) => {
							if (change === "throw" && index === count - 1) throw boom;
							return { url };
						};
						return Object.freeze({
							id: `frozen-${index}`,
							name: "frozen",
							init:
								timing === "sync"
									? init
									: async (url: string) => {
											if (timing === "timer")
												await new Promise((resolve) => setTimeout(resolve, 0));
											else await Promise.resolve();
											return init(url);
										},
						});
					});
					let calls = 0;
					const mutable = {
						id: "mutable",
						name: "mutable",
						init(url: string, options?: Record<string, unknown>) {
							calls++;
							const replacement =
								change === "baseURL"
									? { baseURL: `${BASE}/moved` }
									: { customFetchImpl: async () => new Response(null, { status: 204 }) };
							return { url, options: { ...options, ...replacement } };
						},
					};
					Object.defineProperty(mutable, "init", { writable: false, enumerable: false });
					const descriptor = Object.getOwnPropertyDescriptor(mutable, "init");
					const signals: string[] = [];
					const off = server.client.rolebook.register({
						localChange: () => signals.push("change"),
					});
					let beforeHook = -1;
					const error = await rejectionOf(
						server.client.$fetch("/sign-out", {
							method: "POST",
							plugins: [...frozen, mutable],
							onRequest(ctx) {
								ctx.baseURL = thirdParty;
							},
							onResponse() {
								beforeHook = signals.length;
								throw stopped;
							},
						}),
					);
					if (change === "throw") {
						expect(error).toBe(boom);
						expect(calls).toBe(0);
						expect(signals).toHaveLength(0);
						expect(beforeHook).toBe(-1);
						for (const path of ["/health", "/sign-out"]) {
							expect(mutable.init(path).url).toBe(path);
						}
						expect(calls).toBe(2);
						expect(signals).toHaveLength(0);
					} else {
						expect(error).toBe(stopped);
						expect(calls).toBe(1);
						expect(beforeHook).toBe(1);
						expect(signals).toHaveLength(1);
						expect(Object.getOwnPropertyDescriptor(mutable, "init")).toEqual(descriptor);
					}
					off();
				});

	test("a primed client with a frozen list leaves an unreached initializer untouched", async () => {
		const { client } = served(WIRE.boundScope, rolebookClient(), BASE, {
			before: [earlier("freeze")],
		});
		await client.$fetch("/health");
		const boom = new Error("init failed");
		const frozen = Object.freeze({
			id: "stop",
			name: "stop",
			init() {
				throw boom;
			},
		});
		const mutable = { id: "mutable", name: "mutable", init: (url: string) => ({ url }) };
		const descriptor = Object.getOwnPropertyDescriptor(mutable, "init");
		expect(
			await rejectionOf(client.$fetch("/sign-out", { method: "POST", plugins: [frozen, mutable] })),
		).toBe(boom);
		expect(Object.getOwnPropertyDescriptor(mutable, "init")).toEqual(descriptor);
	});

	test("followed redirects invalidate on either auth endpoint and preserve HEAD", async () => {
		const visits: string[] = [];
		let signedOut = false;
		const server = createServer((request, response) => {
			const path = request.url;
			if (path === "/api/auth/rolebook/scope") {
				response.writeHead(signedOut ? 401 : 200, { "content-type": "application/json" });
				response.end(
					JSON.stringify(signedOut ? WIRE.unauthenticated : WIRE.ready(WIRE.boundScope)),
				);
				return;
			}
			visits.push(`${request.method} ${path}`);
			if (path === "/api/auth/shortcut") {
				response.writeHead(307, { location: "/api/auth/sign-out" });
			} else if (path === "/api/auth/sign-out?leave=1") {
				response.writeHead(303, { location: "/goodbye" });
			} else {
				if (path === "/api/auth/sign-out" && request.method === "POST") signedOut = true;
				response.writeHead(204);
			}
			response.end();
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing loopback address");
			const client = createAuthClient({
				baseURL: `http://127.0.0.1:${address.port}/api/auth`,
				plugins: [rolebookClient()],
			});
			const controller = createScopeController({
				rolebook: client.rolebook,
				env: environment().env,
			});
			const statuses: string[] = [];
			const ready = deferred<undefined>();
			const done = deferred<undefined>();
			const unsubscribe = controller.subscribe(() => {
				const status = controller.getSnapshot().status;
				statuses.push(status);
				if (status === "ready") ready.resolve(undefined);
				if (status === "signed_out") done.resolve(undefined);
			});
			try {
				controller.start();
				await ready.promise;
				statuses.length = 0;
				await client.$fetch("/shortcut", { method: "HEAD" });
				expect(statuses).toEqual([]);
				await client.$fetch("/shortcut", {
					method: "POST",
					onRequest(ctx) {
						ctx.baseURL = thirdParty;
					},
					onResponse() {
						expect(controller.getSnapshot().status).toBe("verifying");
					},
				});
				await done.promise;
				expect(statuses).toEqual(["verifying", "signed_out"]);
			} finally {
				unsubscribe();
				controller.stop();
			}
			const signals: string[] = [];
			const off = client.rolebook.register({ localChange: () => signals.push("change") });
			await client.$fetch("/sign-out?leave=1", { method: "POST" });
			expect(signals).toEqual(["change"]);
			off();
			expect(visits).toEqual([
				"HEAD /api/auth/shortcut",
				"HEAD /api/auth/sign-out",
				"POST /api/auth/shortcut",
				"POST /api/auth/sign-out",
				"POST /api/auth/sign-out?leave=1",
				"GET /goodbye",
			]);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	test("response URL fallback respects metadata-only edits and genuine request moves", async () => {
		const server = served();
		const signals: string[] = [];
		const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
		for (const moved of [false, true]) {
			for (const destination of [thirdParty, BASE]) {
				signals.length = 0;
				const response = new Response(null, { status: 204 });
				Object.defineProperty(response, "url", { value: `${destination}/sign-out` });
				await server.client.$fetch("/shortcut", {
					method: "POST",
					customFetchImpl: async () => new Response(null, { status: 204 }),
					onRequest(ctx) {
						ctx.baseURL = thirdParty;
						if (moved) ctx.url = new URL(`${thirdParty}/shortcut`);
					},
					onResponse() {
						expect(signals).toEqual([]);
						return response;
					},
				});
				expect(signals).toHaveLength(moved || destination === BASE ? 1 : 0);
			}
		}
		off();
	});

	test("locked plugin arrays survive a retry on a primed client", async () => {
		const server = served();
		const controller = await startedOn(server);
		try {
			for (const mode of ["freeze", "seal", "length"]) {
				let attempts = 0;
				const result = await server.client.$fetch("/retry-check", {
					method: "GET",
					retry: 1,
					plugins: [
						{
							id: "lock",
							name: "lock",
							init(url, options) {
								const plugins = options?.plugins;
								if (mode === "freeze") Object.freeze(plugins);
								else if (mode === "seal") Object.seal(plugins);
								else Object.defineProperty(plugins, "length", { writable: false });
								return { url };
							},
						},
					],
					customFetchImpl: async () => Response.json({}, { status: ++attempts === 1 ? 503 : 200 }),
				});
				expect(result.error).toBeNull();
				expect(attempts).toBe(2);
			}
		} finally {
			controller.stop();
		}
	});

	test("a shared bodyless response signals once per distinct sign-out", async () => {
		const response = new Response(null, { status: 204 });
		for (const cloneResponse of [false, true]) {
			for (const concurrent of [false, true]) {
				const server = served();
				const signals: number[] = [];
				const off = server.client.rolebook.register({
					localChange: () => signals.push(signals.length + 1),
				});
				const send = () =>
					server.client.$fetch("/sign-out", {
						method: "POST",
						hookOptions: { cloneResponse },
						customFetchImpl: async () => response,
					});
				if (concurrent) await Promise.all([send(), send()]);
				else {
					await send();
					await send();
				}
				expect(signals).toEqual([1, 2]);
				off();
			}
		}
	});

	test("a colon-bearing relative path ignores base metadata but follows a URL rewrite", async () => {
		const base = "https://round11.invalid/v2/auth";
		const server = served(WIRE.boundScope, rolebookClient(), base);
		const signals: string[] = [];
		const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
		for (const rewrite of [false, true]) {
			await server.client.$fetch("reports:archive/sign-out", {
				method: "POST",
				onRequest(ctx) {
					ctx.baseURL = `${base}/reports:archive`;
					if (rewrite) ctx.url = new URL(`${base}/sign-out`);
				},
			});
			expect(signals).toHaveLength(rewrite ? 1 : 0);
		}
		expect(server.requests.map(({ url }) => url)).toEqual([
			`${base}/reports:archive/sign-out`,
			`${base}/sign-out`,
		]);
		off();
	});

	test("a throwing frozen initializer never patches an unreached plugin", async () => {
		const boom = new Error("init failed");
		const first = Object.freeze({
			id: "first",
			name: "first",
			init() {
				throw boom;
			},
		});
		const last = { id: "last", name: "last", init: (url: string) => ({ url }) };
		const descriptor = Object.getOwnPropertyDescriptor(last, "init");
		for (const prime of [true, false]) {
			const server = served();
			if (prime) await server.client.$fetch("/health");
			for (let i = 0; i < 3; i++) {
				expect(
					await rejectionOf(server.client.$fetch("/sign-out", { plugins: [first, last] })),
				).toBe(boom);
				expect(Object.getOwnPropertyDescriptor(last, "init")).toEqual(descriptor);
			}
		}
	});

	test("a Request-only delegate respects an onRequest rewrite from POST to HEAD", async () => {
		const server = served(WIRE.boundScope, rolebookClient(), BASE, {
			after: [
				laterFetchPlugin("request-only", (url, options) => {
					const forward = options.customFetchImpl as ReturnType<typeof served>["fetch"];
					return {
						url,
						options: {
							...options,
							customFetchImpl: (input: string | URL | Request, init?: RequestInit) =>
								forward(new Request(input, init)),
						},
					};
				}),
			],
		});
		const signals: string[] = [];
		const off = server.client.rolebook.register({ localChange: () => signals.push("change") });
		await server.client.$fetch("/sign-out", {
			method: "POST",
			onRequest(ctx) {
				ctx.method = "HEAD";
			},
		});
		expect(server.requests.map(({ method }) => method)).toEqual(["HEAD"]);
		expect(signals).toEqual([]);
		off();
	});

	test("a shared request plugin restores its descriptor after concurrent clients, an unrelated call and a throwing init", async () => {
		const a = served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("copy")] });
		const b = served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("freeze")] });
		const entered = deferred<undefined>();
		const release = deferred<undefined>();
		const boom = new Error("init failed");
		const signals: string[] = [];
		const offA = a.client.rolebook.register({ localChange: () => signals.push("a") });
		const offB = b.client.rolebook.register({ localChange: () => signals.push("b") });
		const shared = {
			id: "shared",
			name: "shared",
			async init(url: string, options?: Record<string, unknown>) {
				expect(this).toBe(shared);
				if (url.endsWith("?hold")) {
					entered.resolve(undefined);
					await release.promise;
				}
				if (url.endsWith("?fail")) throw boom;
				return { url, options: { ...options, customFetchImpl: async () => Response.json({}) } };
			},
		};
		const frozen = Object.freeze({
			id: "frozen",
			name: "frozen",
			init: (url: string) => ({ url }),
		});
		const original = Object.getOwnPropertyDescriptor(shared, "init");
		const send = (server: typeof a, suffix: string) =>
			server.client.$fetch(`/sign-out${suffix}`, {
				method: "POST",
				plugins: [shared, frozen],
				onResponse() {
					throw boom;
				},
			});
		const pending = rejectionOf(send(a, "?hold"));
		await entered.promise;
		expect(shared.init).not.toBe(original?.value);
		const unrelated = createAuthClient({ baseURL: BASE });
		await unrelated.$fetch("/sign-out", { method: "POST", plugins: [shared] });
		expect(signals).toEqual([]);
		expect(await rejectionOf(send(b, ""))).toBe(boom);
		expect(signals).toEqual(["b"]);
		expect(shared.init).not.toBe(original?.value);
		release.resolve(undefined);
		expect(await pending).toBe(boom);
		expect(signals).toEqual(["b", "a"]);
		expect(Object.getOwnPropertyDescriptor(shared, "init")).toEqual(original);
		expect(await rejectionOf(send(a, "?fail"))).toBe(boom);
		expect(Object.getOwnPropertyDescriptor(shared, "init")).toEqual(original);
		await unrelated.$fetch("/sign-out", { method: "POST", plugins: [shared] });
		expect(signals).toEqual(["b", "a"]);
		offA();
		offB();
	});

	test("an earlier request init that throws leaves the trailing plugin untouched, even on a copied list", async () => {
		const server = served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("copy")] });
		const boom = new Error("first failed");
		const first = {
			id: "first",
			name: "first",
			init() {
				throw boom;
			},
		};
		const last = { id: "last", name: "last", init: (url: string) => ({ url }) };
		const before = [first, last].map((item) => Object.getOwnPropertyDescriptor(item, "init"));
		const rejected = await rejectionOf(
			server.client.$fetch("/sign-out", { plugins: [first, last] }),
		);
		expect(rejected).toBe(boom);
		expect([first, last].map((item) => Object.getOwnPropertyDescriptor(item, "init"))).toEqual(
			before,
		);
	});

	test("a mutable request plugin with inherited init is restored after a base and transport rewrite", async () => {
		const server = served(WIRE.boundScope, rolebookClient(), BASE, { before: [earlier("freeze")] });
		const inherited = Object.create({
			init(url: string) {
				return { url };
			},
		});
		const last = {
			id: "last",
			name: "last",
			init(url: string, options?: Record<string, unknown>) {
				return {
					url,
					options: {
						...options,
						baseURL: thirdParty,
						customFetchImpl: async () => Response.json({}),
					},
				};
			},
		};
		const original = last.init;
		let count = 0;
		const off = server.client.rolebook.register({
			localChange: () => {
				count += 1;
			},
		});
		await server.client.signOut({
			fetchOptions: {
				plugins: [inherited, last],
				onRequest(context) {
					context.baseURL = BASE;
				},
				onResponse() {
					expect(count).toBe(1);
				},
			},
		});
		expect(count).toBe(1);
		expect(Object.hasOwn(inherited, "init")).toBe(false);
		expect(last.init).toBe(original);
		off();
	});

	test("the tail fetch plugin re-wraps a replaced transport over the default fetch and leaves the plugins array as it found it", async () => {
		const plugin = rolebookClient();
		const [fetchPlugin] = plugin.fetchPlugins;
		const { rolebook } = plugin.getActions(
			async () => ({ data: null, error: null }),
			{ atoms: plugin.getAtoms() },
			{},
		);
		let signalled = 0;
		const off = rolebook.register({
			localChange: () => {
				signalled += 1;
			},
		});
		if (fetchPlugin?.init === undefined) throw new Error("no init");
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
		try {
			// Better Fetch's `initializePlugins`: iterate the live plugins array, threading `opts`.
			const plugins: Array<{ init?: (url: string, opts?: Record<string, unknown>) => unknown }> = [
				fetchPlugin as never,
				{
					init: (url: string, opts?: Record<string, unknown>) => ({
						url,
						options: { ...opts, customFetchImpl: undefined, baseURL: BASE },
					}),
				},
			];
			let opts: Record<string, unknown> = { baseURL: `${ORIGIN}/other`, method: "POST", plugins };
			for (const each of plugins) {
				const prepared = (await each.init?.(`${ORIGIN}/other/sign-out`, opts)) as {
					readonly options?: Record<string, unknown>;
				};
				if (prepared.options !== undefined) opts = prepared.options;
			}
			expect(plugins.length).toBe(2);
			const impl = opts.customFetchImpl as (
				input: string,
				init?: Record<string, unknown>,
			) => Promise<Response>;
			// Both attempts can already be in flight when the first one signals.
			const dispatch = () => impl(`${BASE}/sign-out`, { method: "POST", baseURL: opts.baseURL });
			await Promise.all([dispatch(), dispatch()]);
			expect(signalled).toBe(1);
		} finally {
			globalThis.fetch = originalFetch;
		}
		off();
	});

	test("advanced.skipTrailingSlashes on a real SQLite-backed handler: /sign-out/ and /organization/set-active/ answer 200 and invalidate at once", async () => {
		const setup = await sqliteSetup({}, { advanced: { skipTrailingSlashes: true } });
		await migrateSqlite(setup);
		const browser = createBrowser(setup.auth.handler, HARNESS_ORIGIN);
		const client = createAuthClient({
			baseURL: HARNESS_BASE,
			fetchOptions: { customFetchImpl: browser.fetch },
			plugins: [organizationClient(), rolebookClient()],
		});
		const signed = await client.signUp.email({
			email: "alice@example.test",
			password: "correct-horse-battery-staple",
			name: "Alice",
		});
		expect(signed.error).toBeNull();
		const acme = await client.organization.create({ name: "Acme", slug: "acme" });
		if (acme.error) throw new Error(JSON.stringify(acme.error));
		const bobco = await client.organization.create({ name: "Bobco", slug: "bobco" });
		if (bobco.error) throw new Error(JSON.stringify(bobco.error));
		expect(
			(await client.organization.setActive({ organizationId: acme.data.id })).error,
		).toBeNull();
		const controller = createScopeController({ rolebook: client.rolebook, env: environment().env });
		controller.start();
		for (let tries = 0; tries < 100 && controller.getSnapshot().status !== "ready"; tries += 1)
			await Bun.sleep(5);
		const ready = controller.getSnapshot();
		expect(ready.status === "ready" && ready.server.tenant).toBe(acme.data.id);
		const $fetch = client.$fetch as (
			url: string,
			options?: Record<string, unknown>,
		) => Promise<{ readonly data: unknown; readonly error: unknown }>;
		const answers: number[] = [];
		const steps = [
			[
				"/organization/set-active/",
				{ method: "POST", body: { organizationId: bobco.data.id } },
				"ready",
			],
			// Send JSON so the 1.7.14 handler accepts the request and we exercise the trailing slash.
			["/sign-out/", { method: "POST", body: {} }, "signed_out"],
		] as const;
		for (const [path, options, settled] of steps) {
			const reads = browser.count("/rolebook/scope");
			const dispatched = deferred<undefined>();
			browser.before(({ url }) => {
				if (url.endsWith(WIRE.discoveryPath)) dispatched.resolve(undefined);
			});
			const result = await $fetch(path, {
				...options,
				onResponse: (context: { readonly response: Response }) => {
					answers.push(context.response.status);
				},
			});
			expect({ path, error: result.error }).toEqual({ path, error: null });
			expect(controller.getSnapshot().status).toBe("verifying");
			await dispatched.promise;
			expect(browser.count("/rolebook/scope")).toBe(reads + 1);
			for (
				let tries = 0;
				tries < 100 && controller.getSnapshot().status === "verifying";
				tries += 1
			)
				await Bun.sleep(5);
			expect(controller.getSnapshot().status).toBe(settled);
			expect(browser.count("/rolebook/scope")).toBe(reads + 1);
		}
		expect(answers).toEqual([200, 200]);
		const after = controller.getSnapshot();
		expect(after.status).toBe("signed_out");
		controller.stop();
		await flush();
	});

	test("refreshScope() re-reads synchronously and broadcasts only the versioned signal, once", async () => {
		const server = served();
		const bus = channelBus();
		const tab = environment(bus);
		const received: unknown[] = [];
		const listener = new bus.BroadcastChannel("rolebook.scope.v1");
		listener.onmessage = (event) => received.push(event.data);
		const controller = createScopeController({ rolebook: server.client.rolebook, env: tab.env });
		controller.start();
		await Bun.sleep(10);
		expect(controller.getSnapshot().status).toBe("ready");
		server.set({ ...WIRE.boundScope, tenant: "workspace_20" });
		const reads = server.requests.length;
		tenancyActionsOf(server.client)?.refreshScope();
		expect(controller.getSnapshot().status).toBe("verifying");
		await Bun.sleep(10);
		const state = controller.getSnapshot();
		expect(state.status === "ready" && state.server.tenant).toBe("workspace_20");
		expect(server.requests.length).toBe(reads + 1);
		expect(received).toEqual([SCOPE_CHANGED_MESSAGE]);
		expect(Object.keys(received[0] as object).sort()).toEqual(["type", "v"]);
		expect(JSON.stringify(received)).not.toContain("workspace");
		expect(JSON.stringify(received)).not.toContain("user_7f");
		controller.stop();
		listener.close();
		await flush();
	});
});

describe("refreshScope() through the public client actions (Publish 1)", () => {
	test("authClient.rolebook.refreshScope(): zero arguments re-read this client only and broadcast once", async () => {
		const server = served();
		const other = served();
		const bus = channelBus();
		const tab = environment(bus);
		const received: unknown[] = [];
		const listener = new bus.BroadcastChannel("rolebook.scope.v1");
		listener.onmessage = (event) => received.push(event.data);
		const controller = createScopeController({ rolebook: server.client.rolebook, env: tab.env });
		const otherController = createScopeController({ rolebook: other.client.rolebook });
		controller.start();
		otherController.start();
		await Bun.sleep(10);
		expect(controller.getSnapshot().status).toBe("ready");
		expect(otherController.getSnapshot().status).toBe("ready");
		// The application's server commits the switch, then the client refreshes.
		server.set({ ...WIRE.boundScope, tenant: "workspace_20" });
		const reads = server.requests.length;
		const otherReads = other.requests.length;
		// An argument is refused before any signal: the server alone selects the tenant.
		expect(() =>
			(server.client.rolebook.refreshScope as (...args: unknown[]) => void)("workspace_20"),
		).toThrow(TypeError);
		expect(controller.getSnapshot().status).toBe("ready");
		server.client.rolebook.refreshScope();
		expect(controller.getSnapshot().status).toBe("verifying");
		expect(otherController.getSnapshot().status).toBe("ready");
		await Bun.sleep(10);
		const state = controller.getSnapshot();
		expect(state.status === "ready" && state.server.tenant).toBe("workspace_20");
		expect(server.requests.length).toBe(reads + 1);
		expect(other.requests.length).toBe(otherReads);
		expect(received).toEqual([SCOPE_CHANGED_MESSAGE]);
		expect(JSON.stringify(received)).not.toContain("workspace");
		controller.stop();
		otherController.stop();
		listener.close();
		await flush();
	});
});

describe("browser purity of the client and React entries", () => {
	const root = join(import.meta.dir, "..");
	const FORBIDDEN =
		/^(node:|pg$|pg\/|kysely|drizzle-orm|@prisma\/|prisma|better-auth$|better-auth\/(api|db|plugins|adapters|minimal)|@rolebook\/(server|sharing|sharing-postgres|sharing-sqlite|sharing-better-auth|teams|http|core)(\/|$)|bun:|fs$|path$|crypto$)/;

	/** Runtime import specifiers of a TypeScript source: `import type` and type-only names erase. */
	function runtimeImports(source: string): string[] {
		const found: string[] = [];
		const pattern = /^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/gms;
		for (const match of source.matchAll(pattern)) {
			if (match[2] !== undefined) continue;
			const names = match[3] ?? "";
			const braces = /^\{([^}]*)\}$/s.exec(names.trim());
			if (braces?.[1] !== undefined) {
				const parts = braces[1]
					.split(",")
					.map((part) => part.trim())
					.filter(Boolean);
				if (parts.length > 0 && parts.every((part) => part.startsWith("type "))) continue;
			}
			if (match[4]) found.push(match[4]);
		}
		for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm))
			if (match[1]) found.push(match[1]);
		for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g))
			if (match[1]) found.push(match[1]);
		return found;
	}

	test("the transitive runtime graph from tenancy-client, plugin, controller and the provider stays browser-safe", () => {
		const entries = [
			"src/client/tenancy-client.ts",
			"src/client/plugin.ts",
			"src/client/controller.ts",
			"src/client/transport.ts",
			"src/client/index.ts",
			"src/react/index.ts",
			"src/react/provider.tsx",
			"src/react/scoped-sharing.tsx",
			"src/react/use-can.ts",
			"src/react/environment.ts",
		];
		const seen = new Set<string>();
		const queue = [...entries];
		const external = new Set<string>();
		while (queue.length > 0) {
			const file = queue.shift() as string;
			if (seen.has(file)) continue;
			seen.add(file);
			for (const specifier of runtimeImports(readFileSync(join(root, file), "utf8"))) {
				if (specifier.startsWith(".")) {
					const target = relative(root, join(root, dirname(file), specifier));
					const resolved = target.replace(/\.js$/, ".ts");
					const candidate = [resolved, resolved.replace(/\.ts$/, ".tsx")].find((path) => {
						try {
							readFileSync(join(root, path));
							return true;
						} catch {
							return false;
						}
					});
					expect(candidate).toBeDefined();
					expect(
						(candidate as string).startsWith("src/client/") ||
							(candidate as string).startsWith("src/react/"),
					).toBe(true);
					queue.push(candidate as string);
					continue;
				}
				external.add(specifier);
			}
		}
		expect(seen.has("src/client/tenancy-client.ts")).toBe(true);
		for (const specifier of external)
			expect({ specifier, forbidden: FORBIDDEN.test(specifier) }).toEqual({
				specifier,
				forbidden: false,
			});
		// The type-only server import in plugin.ts is erased, and is the only reference to it.
		expect(readFileSync(join(root, "src/client/plugin.ts"), "utf8")).toContain(
			'import type { RolebookPlugin } from "../plugin.js";',
		);
		expect([...external].sort()).toEqual(
			[
				"@rolebook/client",
				"@rolebook/react",
				"better-auth/client",
				"nanostores",
				"react",
				"react/jsx-runtime",
			]
				.filter((name) => external.has(name))
				.sort(),
		);
	});

	test("the forbidden rule recognises server, ORM and Node modules (negative control)", () => {
		for (const specifier of [
			"node:crypto",
			"pg",
			"kysely",
			"drizzle-orm/pg-core",
			"@prisma/client",
			"@rolebook/server/core",
			"@rolebook/core",
			"better-auth/api",
			"bun:sqlite",
		])
			expect(FORBIDDEN.test(specifier)).toBe(true);
		for (const specifier of ["@rolebook/client", "@rolebook/react", "react", "nanostores"])
			expect(FORBIDDEN.test(specifier)).toBe(false);
	});
});
