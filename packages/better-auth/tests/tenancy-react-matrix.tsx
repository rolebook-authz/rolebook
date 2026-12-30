/**
 * Track 2B React matrix, defined once and run in two cells: React 19 (`tests/tenancy-react.test.tsx`)
 * and React 18 (`react18-cell/tenancy-react.test.tsx`, under the existing alias preload). Most cases
 * use real Better Auth clients with `rolebookClient()` (real path proxies, real transport and the
 * private `refreshScope()`) over an in-memory § 5 server, so every hold and answer is deterministic.
 * The refresh, recovery and stale-token cases run against a real Better Auth server with the plugin.
 * Nothing touches the network or `globalThis.fetch`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
	createMemoryIntentStore,
	scopeKey,
	type SharingContextValue,
	type SharingMutationOutcome,
	type SharingMutations,
	useSharingContext,
	useSharingMutations,
} from "@rolebook/react";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import { onMount, onStart, type ReadableAtom } from "nanostores";
import * as React from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { ScopeEnvironment } from "../src/client/controller.js";
import { rolebookClient } from "../src/client/index.js";
import { tenancyActionsOf } from "../src/client/tenancy-client.js";
import type { RolebookActions, ScopeRead, ServerScope } from "../src/client/transport.js";
import { ScopeEnvironmentContext } from "../src/react/environment.js";
import { RolebookSharingProvider, useCan, useRolebookScope } from "../src/react/index.js";
import { createBrowser } from "./browser.js";
import { channelBus, type Deferred, deferred, environment } from "./fakes.js";
import {
	Agent,
	BASE,
	cleanupAll,
	inviteAndAccept,
	migrateSqlite,
	ORIGIN,
	signUp,
	sqliteSetup,
} from "./harness.js";

const { act, useEffect, StrictMode } = React;
const PROJECT = { type: "project", id: "p1" } as const;
const OTHER = { type: "project", id: "p2" } as const;
const FAKE_BASE = "https://tenancy.example.test/api/auth";

const BOUND_A: ServerScope = Object.freeze({
	actor: "user_7f",
	tenant: "workspace_19",
	policy: "bound:v1:Zm9vYmFy.3",
});
const BOUND_B: ServerScope = Object.freeze({ ...BOUND_A, tenant: "workspace_20" });

async function wait(ms = 0): Promise<void> {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
}

async function settle(rounds = 10): Promise<void> {
	for (let index = 0; index < rounds; index += 1) await wait(5);
}

async function settleUntil(condition: () => boolean, describe: () => string, label: string) {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > 1_500)
			throw new Error(`settleUntil(${label}) timed out; observed ${describe()}`);
		await wait(5);
	}
}

type ServerState = ServerScope | "none" | "signed_out" | "unavailable";

interface Hold {
	readonly gate: Deferred<undefined>;
	readonly operation: string;
}

/**
 * An in-memory § 5 server behind a real Better Auth client. Discovery answers `state`; operations
 * answer 401 unless both expected headers match it. `hold(operation)` keeps the next matching
 * request pending until released; a held answer is computed when released.
 */
function fakeServer(
	initial: ServerState = BOUND_A,
	plugin: ReturnType<typeof rolebookClient> = rolebookClient(),
) {
	let state: ServerState = initial;
	/** Operations fail in the transport, as a dropped connection would. */
	let failing = false;
	const allowed = new Map<string, boolean>();
	const holds: Hold[] = [];
	const requests: { url: string; headers: Headers; body: string; tenant: string | null }[] = [];
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	const answer = (path: string, headers: Headers, body: string): Response => {
		if (path.endsWith("/rolebook/scope")) {
			if (state === "signed_out")
				return json(
					{ error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
					401,
				);
			if (state === "unavailable")
				return json({ error: { code: "SHARING_SCHEMA_UNAVAILABLE", message: "x" } }, 503);
			if (state === "none") return json({ status: "no_active_organization" });
			return json({ status: "ready", scope: { ...state } });
		}
		if (path.endsWith("/sharing.permissions")) {
			if (
				typeof state !== "object" ||
				headers.get("x-rolebook-actor") !== state.actor ||
				headers.get("x-rolebook-tenant") !== state.tenant
			)
				return json(
					{ error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
					401,
				);
			const resource = (JSON.parse(body) as { resource: { type: string; id: string } }).resource;
			const update = allowed.get(`${state.tenant}|${resource.id}`) ?? true;
			return json({
				ok: true,
				code: "EVALUATED",
				permissions: {
					resource,
					allowed: { update },
					decisions: { update: { allowed: update } },
					sharingRevision: "1",
				},
			});
		}
		// Better Auth's own session and organization calls: a success signals the scope listener.
		if (path.endsWith("/sign-out") || path.endsWith("/organization/set-active"))
			return json({ success: true });
		return new Response(null, { status: 404 });
	};
	const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(String(input), init);
		const method = init?.method ?? request.method;
		const headers = new Headers(init?.headers ?? request.headers);
		const body =
			init?.body === undefined || init.body === null
				? method === "GET"
					? ""
					: await request.clone().text()
				: String(init.body);
		const path = new URL(request.url).pathname;
		requests.push({ url: request.url, headers, body, tenant: headers.get("x-rolebook-tenant") });
		const index = holds.findIndex((hold) => path.endsWith(hold.operation));
		if (index >= 0) {
			const [hold] = holds.splice(index, 1);
			await hold?.gate.promise;
		}
		if (failing && path.includes("/rolebook/v1/")) throw new TypeError("connection dropped");
		return answer(path, headers, body);
	};
	const client = createAuthClient({
		baseURL: FAKE_BASE,
		fetchOptions: { customFetchImpl: fetchImpl },
		plugins: [plugin],
	});
	return {
		client,
		requests,
		set(next: ServerState) {
			state = next;
		},
		allow(tenant: string, resourceId: string, value: boolean) {
			allowed.set(`${tenant}|${resourceId}`, value);
		},
		fail(value: boolean) {
			failing = value;
		},
		hold(operation: string): Deferred<undefined> {
			const gate = deferred<undefined>();
			holds.push({ gate, operation });
			return gate;
		},
		count(fragment: string): number {
			return requests.filter((request) => request.url.includes(fragment)).length;
		},
		refresh() {
			const extended = tenancyActionsOf(client);
			if (!extended) throw new Error("no tenancy extension");
			extended.refreshScope();
		},
	};
}

interface Rendered {
	readonly tag: string;
	readonly tenant: string;
	readonly policy: string;
	readonly context: string | undefined;
	readonly hint: string;
	readonly status: string;
}

interface Log {
	renders: Rendered[];
	mounts: number;
	unmounts: number;
	ctx?: SharingContextValue;
	mutations?: SharingMutations;
	scope?: unknown;
	reload?: () => void;
	activations: number;
	submits: number;
	/** Every scope status the kit view rendered under, in order. */
	statuses: string[];
}

function newLog(): Log {
	return { renders: [], mounts: 0, unmounts: 0, activations: 0, submits: 0, statuses: [] };
}

/** Renders inside the kit view: records every render, its hint and its mount lifetime. */
function Recorder({
	log,
	tag,
	resource = PROJECT,
	action = "update",
	freshForMs,
}: {
	readonly log: Log;
	readonly tag: string;
	readonly resource?: { readonly type: string; readonly id: string };
	readonly action?: string;
	readonly freshForMs?: number;
}) {
	const ctx = useSharingContext();
	const can = useCan(resource, action, freshForMs === undefined ? {} : { freshForMs });
	const mutations = useSharingMutations(PROJECT);
	log.ctx = ctx;
	log.mutations = mutations;
	log.reload = can.reload;
	log.renders.push({
		tag,
		tenant: ctx.scope.tenant,
		policy: ctx.scope.policy,
		context: ctx.scope.context,
		hint: can.hint,
		status: can.status,
	});
	useEffect(() => {
		log.mounts += 1;
		return () => {
			log.unmounts += 1;
		};
	}, [log]);
	return (
		<form
			data-testid={`view-${tag}`}
			onSubmit={(event) => {
				event.preventDefault();
				log.submits += 1;
			}}
		>
			<span data-testid="hint">{can.hint}</span>
			<button
				type="button"
				data-testid="operate"
				onClick={() => {
					log.activations += 1;
				}}
				onKeyDown={(event) => {
					if (event.key === "Enter" || event.key === " " || event.key === "Spacebar")
						log.activations += 1;
				}}
				onKeyUp={(event) => {
					if (event.key === "Spacebar") log.activations += 1;
				}}
			>
				operate
			</button>
		</form>
	);
}

function ScopeSpy({ log }: { readonly log: Log }) {
	const scope = useRolebookScope();
	log.scope = scope;
	log.statuses.push(scope.status);
	return null;
}

interface TreeOptions {
	readonly authClient: { readonly rolebook: RolebookActions };
	readonly tag?: string;
	readonly scopeContext?: string;
	readonly strict?: boolean;
	readonly env?: ScopeEnvironment;
	readonly resource?: { readonly type: string; readonly id: string };
	readonly action?: string;
	readonly onInvitationIssued?: () => undefined;
	readonly freshForMs?: number;
	/** Rendered inside the kit view instead of the default recorder. */
	readonly content?: React.ReactNode;
}

function tree(log: Log, options: TreeOptions) {
	const provider = (
		<RolebookSharingProvider
			authClient={options.authClient}
			intentStore={createMemoryIntentStore()}
			actions={{ members: "manage_members", invitations: "manage_invitations", audit: "read" }}
			fallback={<span data-testid="fallback">loading</span>}
			signedOut={<span data-testid="signed-out">signed out</span>}
			noActiveOrganization={<span data-testid="no-org">no organization</span>}
			unavailable={(code) => <span data-testid="unavailable">{code}</span>}
			{...(options.scopeContext === undefined ? {} : { scopeContext: options.scopeContext })}
			{...(options.onInvitationIssued === undefined
				? {}
				: { onInvitationIssued: options.onInvitationIssued })}
		>
			<ScopeSpy log={log} />
			{options.content ?? (
				<Recorder
					log={log}
					tag={options.tag ?? "view"}
					{...(options.resource === undefined ? {} : { resource: options.resource })}
					{...(options.action === undefined ? {} : { action: options.action })}
					{...(options.freshForMs === undefined ? {} : { freshForMs: options.freshForMs })}
				/>
			)}
		</RolebookSharingProvider>
	);
	const scoped = (
		<ScopeEnvironmentContext.Provider value={options.env ?? {}}>
			{provider}
		</ScopeEnvironmentContext.Provider>
	);
	return options.strict ? <StrictMode>{scoped}</StrictMode> : scoped;
}

async function mount(log: Log, options: TreeOptions) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	let root!: Root;
	await act(async () => {
		root = createRoot(container);
		root.render(tree(log, options));
	});
	await settle();
	return {
		container,
		async render(next: TreeOptions) {
			await act(async () => root.render(tree(log, next)));
		},
		async unmount() {
			await act(async () => root.unmount());
			container.remove();
		},
		text: () => container.textContent ?? "",
		wrapper: () => container.querySelector("[data-rolebook-scope]"),
	};
}

function viewClosed(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		(error as { message?: unknown }).message === "view closed" &&
		(error as { code?: unknown }).code === "UNEXPECTED_RESPONSE"
	);
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	return undefined;
}

function replacementPlugin(customFetchImpl: ReturnType<typeof createBrowser>["fetch"]) {
	return {
		id: "replace-fetch",
		name: "replace-fetch",
		init(url: string, options?: Record<string, unknown>) {
			return { url, options: { ...options, customFetchImpl } };
		},
	};
}

/**
 * Alice owns p1 in Acme (also a member of Bobco); Bob is an Acme member to invite. `fetchOptions`
 * are client-wide Better Fetch options for Alice's client. With `nested`, a sibling client plugin,
 * placed before or after `plugin`, builds a second auth client sharing `plugin` inside its own
 * `getAtoms()`, while Alice's client is being built; it signs in as Alice in its own session.
 */
async function realWorld(
	plugin: ReturnType<typeof rolebookClient> = rolebookClient(),
	options: {
		readonly fetchOptions?: Record<string, unknown>;
		readonly nested?: "before" | "after";
		readonly replaceTransport?: boolean;
		/**
		 * A sibling placed before `plugin` that mispairs its `fetchPlugins`/`getAtoms` calls: a
		 * nested `createAuthClient()` sharing `plugin` that throws before `plugin`'s `getAtoms`
		 * (caught), or a stray read of `plugin.fetchPlugins`.
		 */
		readonly sabotage?: "throwing" | "stray";
	} = {},
) {
	const setup = await sqliteSetup();
	await migrateSqlite(setup);
	const browser = createBrowser(setup.auth.handler, ORIGIN);
	let executeGate: Deferred<undefined> | undefined;
	/** Executes the server has answered (applied), whether or not the answer is still held. */
	let executesAnswered = 0;
	/** A transport over `agent` whose execute answers are held while the gate is set. */
	const gated =
		(agent: ReturnType<typeof createBrowser>) =>
		async (input: string | URL | Request, init?: RequestInit) => {
			const response = await agent.fetch(input, init);
			const url = input instanceof Request ? input.url : String(input);
			if (url.includes("sharing.execute")) executesAnswered += 1;
			if (executeGate !== undefined && url.includes("sharing.execute")) await executeGate.promise;
			return response;
		};
	const fetchImpl = gated(browser);
	let inner:
		| {
				readonly browser: ReturnType<typeof createBrowser>;
				readonly client: ReturnType<typeof createAuthClient>;
		  }
		| undefined;
	const sibling = {
		id: "nested-auth-client",
		getAtoms: () => {
			const nestedBrowser = createBrowser(setup.auth.handler, ORIGIN);
			inner = {
				browser: nestedBrowser,
				client: createAuthClient({
					baseURL: BASE,
					fetchOptions: { customFetchImpl: gated(nestedBrowser) },
					plugins: [organizationClient(), plugin],
				}),
			};
			return {};
		},
	};
	let sabotageThrew = 0;
	const saboteur = {
		id: "pairing-saboteur",
		getAtoms: () => {
			if (options.sabotage === "stray") void plugin.fetchPlugins;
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
							plugin,
						] as never,
					});
				} catch {
					sabotageThrew += 1;
				}
			return {};
		},
	};
	const client = createAuthClient({
		baseURL: BASE,
		fetchOptions: { ...options.fetchOptions, customFetchImpl: fetchImpl },
		plugins: [
			organizationClient(),
			...((options.nested === "before" ? [sibling] : []) as []),
			...((options.sabotage === undefined ? [] : [saboteur]) as []),
			plugin,
			...((options.replaceTransport
				? [
						{
							id: "replace-transport",
							fetchPlugins: [replacementPlugin(browser.fetch)],
						},
					]
				: []) as []),
			...((options.nested === "after" ? [sibling] : []) as []),
		],
	});
	const signed = await client.signUp.email({
		email: "alice@example.test",
		password: "correct-horse-battery-staple",
		name: "Alice",
	});
	if (signed.error) throw new Error(JSON.stringify(signed.error));
	const bobco = await client.organization.create({ name: "Bobco", slug: "bobco" });
	if (bobco.error) throw new Error(JSON.stringify(bobco.error));
	const acme = await client.organization.create({ name: "Acme", slug: "acme" });
	if (acme.error) throw new Error(JSON.stringify(acme.error));
	const bob = new Agent(setup.auth.handler);
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	const outside = new Agent(setup.auth.handler);
	for (const [name, value] of browser.cookies) outside.cookies.set(name, value);
	await inviteAndAccept(outside, bob, acme.data.id, "bob@example.test");
	setup.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
		acme.data.id,
		PROJECT.id,
	]);
	const owner = { type: "user", id: signed.data.user.id };
	await setup.kit.adapters.project.initializeResource({
		tenantId: acme.data.id,
		resourceId: PROJECT.id,
		owner,
		actor: owner,
		occurredAt: new Date(),
	});
	let nested:
		| { readonly browser: ReturnType<typeof createBrowser>; readonly client: typeof client }
		| undefined;
	if (options.nested !== undefined) {
		if (inner === undefined) throw new Error("the sibling plugin built no client");
		const built = { browser: inner.browser, client: inner.client as unknown as typeof client };
		const signedIn = await built.client.signIn.email({
			email: "alice@example.test",
			password: "correct-horse-battery-staple",
		});
		if (signedIn.error) throw new Error(JSON.stringify(signedIn.error));
		const active = await built.client.organization.setActive({ organizationId: acme.data.id });
		if (active.error) throw new Error(JSON.stringify(active.error));
		nested = built;
	}
	return {
		...setup,
		browser,
		client,
		/** Nested constructions the saboteur sibling caught while `client` was being built. */
		sabotageThrew: () => sabotageThrew,
		/** The client the sibling plugin built while `client` was being built. */
		nested() {
			if (nested === undefined) throw new Error("no nested client");
			return nested;
		},
		outside,
		aliceId: signed.data.user.id,
		acmeId: acme.data.id,
		bobcoId: bobco.data.id,
		bobId: bobUser.id,
		holdExecute(): Deferred<undefined> {
			executeGate = deferred<undefined>();
			return executeGate;
		},
		executesAnswered: () => executesAnswered,
		releaseExecute() {
			executeGate?.resolve(undefined);
			executeGate = undefined;
		},
		/** An active-workspace switch committed on the server, outside this auth client's listener. */
		async switchOutside(organizationId: string | null) {
			const switched = await outside.json("/organization/set-active", {
				body: { organizationId },
			});
			if (switched.status !== 200) throw new Error(`set-active ${switched.status}`);
		},
		/** A second auth client on this page, built from `plugin`, with Alice's own second session. */
		async secondClient() {
			const second = createBrowser(setup.auth.handler, ORIGIN);
			const other = createAuthClient({
				baseURL: BASE,
				fetchOptions: { customFetchImpl: second.fetch },
				plugins: [organizationClient(), plugin],
			});
			const signedIn = await other.signIn.email({
				email: "alice@example.test",
				password: "correct-horse-battery-staple",
			});
			if (signedIn.error) throw new Error(JSON.stringify(signedIn.error));
			const active = await other.organization.setActive({ organizationId: acme.data.id });
			if (active.error) throw new Error(JSON.stringify(active.error));
			return { browser: second, client: other };
		},
		refresh() {
			const extended = tenancyActionsOf(client);
			if (!extended) throw new Error("no tenancy extension");
			extended.refreshScope();
		},
	};
}

/** Plain action objects whose methods live on the shared prototype, not on each instance. */
class PrototypeActions implements RolebookActions {
	constructor(private readonly inner: RolebookActions) {}
	fetchScope(signal?: AbortSignal) {
		return this.inner.fetchScope(signal);
	}
	sharingClientFor(...args: Parameters<RolebookActions["sharingClientFor"]>) {
		return this.inner.sharingClientFor(...args);
	}
	register(controller: { localChange(): void }) {
		return this.inner.register(controller);
	}
}

/**
 * Submit an invitation from the current view and wait until the server has applied its execute
 * (only the answer is held), so nothing that follows can race the write. The
 * pending outcome is returned inside an object: an async function would otherwise adopt it.
 */
async function heldInvitation(
	world: Awaited<ReturnType<typeof realWorld>>,
	log: Log,
): Promise<{ readonly invitation: Promise<SharingMutationOutcome> }> {
	const mutations = log.mutations as SharingMutations;
	world.holdExecute();
	let invitation!: Promise<SharingMutationOutcome>;
	await act(async () => {
		invitation = mutations.submit({
			kind: "issueInvitation",
			resource: PROJECT,
			recipient: { type: "subject", subject: { type: "user", id: world.bobId } },
			role: "viewer",
			expiresAt: new Date(Date.now() + 86_400_000),
		});
	});
	await settleUntil(
		() => world.executesAnswered() > 0,
		() => String(world.executesAnswered()),
		"execute applied by the server",
	);
	return { invitation };
}

/** Better Auth's organization action, on a client built without the organization plugin. */
function setActive(client: unknown, organizationId: string): Promise<unknown> {
	return (
		client as {
			readonly organization: {
				setActive(input: { readonly organizationId: string }): Promise<unknown>;
			};
		}
	).organization.setActive({ organizationId });
}

/** The leaf functions of a Better Auth `rolebook` proxy, re-created so they are not registered. */
function unregisteredLeaves(real: RolebookActions): RolebookActions {
	return {
		fetchScope: (signal?: AbortSignal) => real.fetchScope(signal),
		sharingClientFor: (...args: Parameters<RolebookActions["sharingClientFor"]>) =>
			real.sharingClientFor(...args),
		register: (controller: { localChange(): void }) => real.register(controller),
	};
}

/**
 * A Better Auth-style callable path proxy over `leaves`: a fresh function proxy that answers
 * property reads with the stable leaf functions, never registered with the plugin.
 */
function callableProxy(leaves: RolebookActions): RolebookActions {
	return new Proxy(() => {}, {
		get(_, key) {
			return typeof key === "string"
				? (leaves as unknown as Record<string, unknown>)[key]
				: undefined;
		},
	}) as unknown as RolebookActions;
}

/** An auth client whose `rolebook` is a fresh proxy on every read, as Better Auth's is. */
function proxyClient(leaves: RolebookActions): { readonly rolebook: RolebookActions } {
	return {
		get rolebook() {
			return callableProxy(leaves);
		},
	};
}

/** A hint view whose resource switches inside a transition, beside a child that can suspend. */
function TransitionSwitch({
	log,
	suspended,
}: {
	readonly log: Log & { switchTo?: (resource: typeof OTHER) => void };
	readonly suspended: { done: boolean; readonly promise: Promise<unknown> };
}) {
	const [resource, setResource] = React.useState<{ readonly type: string; readonly id: string }>(
		PROJECT,
	);
	log.switchTo = (next) => React.startTransition(() => setResource(next));
	return (
		<React.Suspense fallback={<span data-testid="suspended">suspended</span>}>
			<Recorder log={log} tag="switch" resource={resource} />
			{resource.id === OTHER.id ? <Suspend state={suspended} /> : null}
		</React.Suspense>
	);
}

function Suspend({
	state,
}: {
	readonly state: { done: boolean; readonly promise: Promise<unknown> };
}): React.ReactNode {
	if (!state.done) throw state.promise;
	return null;
}

function hintOf(container: HTMLElement): string | null | undefined {
	return container.querySelector('[data-testid="hint"]')?.textContent;
}

export function defineTenancyReactMatrix(cell: string, expectedMajor: number): void {
	describe(`tenancy React ${cell}`, () => {
		afterAll(cleanupAll);

		test("runs on the expected React", () => {
			expect(Number(React.version.split(".")[0])).toBe(expectedMajor);
		});

		test("SSR renders the inert fallback with zero reads and zero warnings; hydration under StrictMode matches it, then reads", async () => {
			const server = fakeServer();
			// Captured before the server render: React 18 reports a server layout effect there.
			const errors: unknown[] = [];
			const originalError = console.error;
			const originalWarn = console.warn;
			console.error = (...args: unknown[]) => errors.push(args);
			console.warn = (...args: unknown[]) => errors.push(args);
			const log = newLog();
			let root!: Root;
			let container!: HTMLDivElement;
			try {
				// The DOM is registered before this module loaded, as in an isomorphic test setup.
				expect(typeof document).toBe("object");
				const html = renderToString(tree(newLog(), { authClient: server.client, strict: true }));
				expect(html).toContain("loading");
				expect(html).not.toContain("data-rolebook-scope");
				expect(server.requests.length).toBe(0);
				expect(errors).toEqual([]);
				container = document.createElement("div");
				container.innerHTML = html;
				document.body.appendChild(container);
				// StrictMode replays the start, so two discovery reads begin: hold both.
				const gates = [server.hold("/rolebook/scope"), server.hold("/rolebook/scope")];
				await act(async () => {
					root = hydrateRoot(container, tree(log, { authClient: server.client, strict: true }));
				});
				await settle(3);
				// Verifying without a previous scope keeps the same inert fallback the server rendered.
				expect(container.textContent).toBe("loading");
				expect(log.renders).toEqual([]);
				for (const gate of gates) gate.resolve(undefined);
				await settleUntil(
					() => container.querySelector('[data-rolebook-scope="ready"]') !== null,
					() => container.innerHTML,
					"hydrated ready",
				);
				await act(async () => root.unmount());
			} finally {
				console.error = originalError;
				console.warn = originalWarn;
			}
			expect(errors).toEqual([]);
			container.remove();
		});

		test("SSR without any DOM global renders the inert fallback with zero reads and zero warnings", () => {
			const server = fakeServer();
			const names = ["document", "window"] as const;
			const saved = names.map(
				(name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
			);
			const errors: unknown[] = [];
			const originalError = console.error;
			const originalWarn = console.warn;
			console.error = (...args: unknown[]) => errors.push(args);
			console.warn = (...args: unknown[]) => errors.push(args);
			let html: string;
			try {
				for (const name of names) delete (globalThis as Record<string, unknown>)[name];
				expect(typeof document).toBe("undefined");
				expect(typeof window).toBe("undefined");
				html = renderToString(tree(newLog(), { authClient: server.client, strict: true }));
			} finally {
				for (const [name, descriptor] of saved)
					if (descriptor !== undefined) Object.defineProperty(globalThis, name, descriptor);
				console.error = originalError;
				console.warn = originalWarn;
			}
			expect(typeof document).toBe("object");
			expect(html).toContain("loading");
			expect(html).not.toContain("data-rolebook-scope");
			expect(server.requests.length).toBe(0);
			expect(errors).toEqual([]);
		});

		test("StrictMode: construction is inert; setup/cleanup/setup leaves one registration and aborts the replayed read", async () => {
			const server = fakeServer();
			const real = server.client.rolebook;
			const registered = new Set<object>();
			const signals: AbortSignal[] = [];
			let constructed = 0;
			const actions: RolebookActions = {
				fetchScope: (signal) => {
					if (signal) signals.push(signal);
					return real.fetchScope(signal);
				},
				sharingClientFor: (scope, base, onUnauthenticated) => {
					constructed += 1;
					return real.sharingClientFor(scope, base, onUnauthenticated);
				},
				register: (controller) => {
					registered.add(controller);
					return () => registered.delete(controller);
				},
			};
			const authClient = { rolebook: actions };
			const log = newLog();
			const view = await mount(log, { authClient, strict: true });
			await settleUntil(
				() => log.renders.at(-1)?.status === "ready",
				() => JSON.stringify(log.renders.slice(-3)),
				"strict ready",
			);
			expect(registered.size).toBe(1);
			expect(signals.length).toBe(2);
			expect(signals[0]?.aborted).toBe(true);
			expect(constructed).toBe(1);
			// The committed view's gate is open: a read through it reaches the server.
			const before = server.count("sharing.permissions");
			await act(async () => {
				await log.ctx?.client.permissions({ resource: PROJECT });
			});
			expect(server.count("sharing.permissions")).toBe(before + 1);
			await view.unmount();
			expect(registered.size).toBe(0);
		});

		test("an authClient swap detaches the old controller and renders zero ready content from the old client", async () => {
			// Both clients answer the very same scope: only client identity tells them apart.
			const one = fakeServer(BOUND_A);
			const two = fakeServer(BOUND_A);
			const log = newLog();
			const view = await mount(log, { authClient: one.client, tag: "one" });
			await settleUntil(
				() => log.renders.at(-1)?.status === "ready",
				() => JSON.stringify(log.renders.slice(-3)),
				"client one ready",
			);
			const oldCtx = log.ctx as SharingContextValue;
			const oneScopeReads = one.count("/rolebook/scope");
			const oneOperations = one.count("/rolebook/v1/");
			const gate = two.hold("/rolebook/scope");
			const rendersBefore = log.renders.length;
			await view.render({ authClient: two.client, tag: "two" });
			// The same commit shows the fallback: no ready view from client one, before or after.
			expect(view.wrapper()).toBeNull();
			expect(view.text()).toBe("loading");
			await settle(4);
			expect(log.renders.length).toBe(rendersBefore);
			expect(log.unmounts).toBe(1);
			// Client one is detached: its refresh reaches no controller, and it gets no more traffic.
			one.refresh();
			await settle(2);
			expect(one.count("/rolebook/scope")).toBe(oneScopeReads);
			expect(viewClosed(await rejectionOf(oldCtx.client.permissions({ resource: PROJECT })))).toBe(
				true,
			);
			gate.resolve(undefined);
			await settleUntil(
				() => log.renders.at(-1)?.tag === "two" && log.renders.at(-1)?.status === "ready",
				() => JSON.stringify(log.renders.slice(-3)),
				"client two ready",
			);
			expect(log.renders.slice(rendersBefore).every((entry) => entry.tag === "two")).toBe(true);
			// The first render of the new view starts from no_hint, never the old allow.
			expect(log.renders[rendersBefore]?.hint).toBe("no_hint");
			expect(one.count("/rolebook/v1/")).toBe(oneOperations);
			expect(two.count("sharing.permissions")).toBeGreaterThan(0);
			await view.unmount();
		});

		test("a re-created auth client proxy for the same client does not rebind", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client });
			const reads = server.count("/rolebook/scope");
			// `{ rolebook: client.rolebook }` is a new object holding a new path proxy each render.
			await view.render({ authClient: { rolebook: server.client.rolebook } });
			await view.render({ authClient: { rolebook: server.client.rolebook } });
			await settle(3);
			expect(server.count("/rolebook/scope")).toBe(reads);
			expect(log.mounts).toBe(1);
			expect(log.unmounts).toBe(0);
			await view.unmount();
		});

		test("scopeContext stays local; a context, tenant or policy change remounts the view", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client, scopeContext: "mfa:1" });
			expect(log.mounts).toBe(1);
			await view.render({ authClient: server.client, scopeContext: "mfa:2" });
			await settle(3);
			expect(log.mounts).toBe(2);
			expect(log.renders.at(-1)?.context).toBe("mfa:2");
			server.set({ ...BOUND_A, policy: "bound:v1:Zm9vYmFy.4" });
			await act(async () => server.refresh());
			await settle();
			expect(log.mounts).toBe(3);
			expect(log.renders.at(-1)?.policy).toBe("bound:v1:Zm9vYmFy.4");
			server.set({ ...BOUND_B, policy: "bound:v1:Zm9vYmFy.4" });
			await act(async () => server.refresh());
			await settle();
			expect(log.mounts).toBe(4);
			expect(log.renders.at(-1)?.tenant).toBe(BOUND_B.tenant);
			for (const request of server.requests) {
				const everything = `${request.url}\n${[...request.headers].join("\n")}\n${request.body}`;
				expect(everything).not.toContain("mfa:");
			}
			await view.unmount();
		});

		test("while verifying the prior view is hidden, busy and fenced against clicks, submits and activation keys", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client });
			const gate = server.hold("/rolebook/scope");
			await act(async () => server.refresh());
			const wrapper = view.wrapper();
			expect(wrapper?.getAttribute("data-rolebook-scope")).toBe("verifying");
			expect(wrapper?.hasAttribute("hidden")).toBe(true);
			expect(wrapper?.getAttribute("aria-busy")).toBe("true");
			const button = view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
			const form = view.container.querySelector("form") as HTMLFormElement;
			expect(wrapper?.contains(button)).toBe(true);
			await act(async () => {
				button.click();
				for (const key of ["Enter", " ", "Spacebar"]) {
					button.dispatchEvent(
						new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
					);
					button.dispatchEvent(
						new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }),
					);
				}
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
			expect(log.activations).toBe(0);
			expect(log.submits).toBe(0);
			gate.resolve(undefined);
			await settle();
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
			await act(async () => {
				(view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement).click();
				(view.container.querySelector("form") as HTMLFormElement).dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
			});
			expect(log.activations).toBe(1);
			expect(log.submits).toBe(1);
			await view.unmount();
		});

		for (const terminal of ["none", "signed_out", "unavailable"] as const)
			test(`terminal ${terminal} unmounts the view and clears hints; recovery starts from no_hint`, async () => {
				const server = fakeServer();
				const log = newLog();
				const view = await mount(log, { authClient: server.client });
				await settleUntil(
					() => log.renders.at(-1)?.hint === "allowed",
					() => JSON.stringify(log.renders.slice(-3)),
					"allowed before terminal",
				);
				server.set(terminal);
				await act(async () => server.refresh());
				await settle();
				expect(view.wrapper()).toBeNull();
				expect(log.unmounts).toBe(1);
				const shown = {
					none: "no-org",
					signed_out: "signed-out",
					unavailable: "unavailable",
				}[terminal];
				expect(view.container.querySelector(`[data-testid="${shown}"]`)).not.toBeNull();
				expect(view.container.querySelector('[data-testid="hint"]')).toBeNull();
				const rendersAtTerminal = log.renders.length;
				const gate = server.hold("sharing.permissions");
				server.set(BOUND_A);
				await act(async () => server.refresh());
				await settle();
				expect(log.mounts).toBe(2);
				// Pending a fresh answer the remounted view shows no_hint, never the earlier allow.
				expect(
					log.renders.slice(rendersAtTerminal).every((entry) => entry.hint === "no_hint"),
				).toBe(true);
				gate.resolve(undefined);
				await settleUntil(
					() => log.renders.at(-1)?.hint === "allowed",
					() => JSON.stringify(log.renders.slice(-3)),
					"allowed after recovery",
				);
				await view.unmount();
			});

		test("useCan shows no_hint pending a fresh answer and discards stale answers across resource, action and reload", async () => {
			const server = fakeServer();
			server.allow(BOUND_A.tenant, PROJECT.id, true);
			server.allow(BOUND_A.tenant, OTHER.id, false);
			const log = newLog();
			const view = await mount(log, { authClient: server.client });
			await settleUntil(
				() => log.renders.at(-1)?.hint === "allowed",
				() => JSON.stringify(log.renders.slice(-3)),
				"allowed p1",
			);
			// Resource change while the old resource's re-read is held: the late allow is discarded.
			const held = server.hold("sharing.permissions");
			const reloadTarget = log.renders.length;
			await view.render({ authClient: server.client, resource: OTHER });
			expect(log.renders.at(-1)?.hint).toBe("no_hint");
			await settle();
			held.resolve(undefined);
			await settle();
			const afterSwitch = log.renders.slice(reloadTarget);
			expect(afterSwitch.some((entry) => entry.hint === "allowed")).toBe(false);
			expect(log.renders.at(-1)?.hint).toBe("not_allowed");
			// Action change: the answer under the old action never shows under the new one.
			await view.render({ authClient: server.client, resource: OTHER, action: "manage_members" });
			expect(log.renders.at(-1)?.hint).toBe("no_hint");
			await settle();
			// Reload: no_hint at once while pending.
			const gate = server.hold("sharing.permissions");
			await view.render({ authClient: server.client, resource: PROJECT });
			await settle(2);
			expect(log.renders.at(-1)?.hint).toBe("no_hint");
			gate.resolve(undefined);
			await settleUntil(
				() => log.renders.at(-1)?.hint === "allowed",
				() => JSON.stringify(log.renders.slice(-3)),
				"allowed p1 again",
			);
			await view.unmount();
		});

		test("a closed view's gate is never reopened by a later mount with the same view identity", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client, scopeContext: "ctx:a" });
			const first = log.ctx as SharingContextValue;
			await view.render({ authClient: server.client, scopeContext: "ctx:b" });
			await settle(3);
			// Back to the first identity: a new fiber with the same key, its own open gate.
			await view.render({ authClient: server.client, scopeContext: "ctx:a" });
			await settle(3);
			expect(log.mounts).toBe(3);
			const current = log.ctx as SharingContextValue;
			expect(current).not.toBe(first);
			const before = server.count("/rolebook/v1/");
			expect(viewClosed(await rejectionOf(first.client.permissions({ resource: PROJECT })))).toBe(
				true,
			);
			expect(
				viewClosed(await rejectionOf(first.client.describeAccess({ resource: PROJECT }))),
			).toBe(true);
			expect(server.count("/rolebook/v1/")).toBe(before);
			await act(async () => {
				await current.client.permissions({ resource: PROJECT });
			});
			expect(server.count("/rolebook/v1/")).toBe(before + 1);
			await view.unmount();
		});

		test("two auth clients on one page are independent: refreshing one never touches the other", async () => {
			const one = fakeServer(BOUND_A);
			const two = fakeServer(BOUND_B);
			const logOne = newLog();
			const logTwo = newLog();
			const first = await mount(logOne, {
				authClient: one.client,
				tag: "one",
				env: environment().env,
			});
			const second = await mount(logTwo, {
				authClient: two.client,
				tag: "two",
				env: environment().env,
			});
			const twoReads = two.count("/rolebook/scope");
			const gate = one.hold("/rolebook/scope");
			await act(async () => one.refresh());
			expect(first.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			expect(second.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
			gate.resolve(undefined);
			await settle();
			expect(two.count("/rolebook/scope")).toBe(twoReads);
			expect(logTwo.mounts).toBe(1);
			expect(logOne.renders.every((entry) => entry.tenant === BOUND_A.tenant)).toBe(true);
			expect(logTwo.renders.every((entry) => entry.tenant === BOUND_B.tenant)).toBe(true);
			await first.unmount();
			await second.unmount();
		});

		test("real server: refreshScope after an outside switch re-reads, remounts and posts one signal; the other page follows", async () => {
			const world = await realWorld();
			await world.client.organization.setActive({ organizationId: world.acmeId });
			const bus = channelBus();
			const posted: unknown[] = [];
			const listener = new bus.BroadcastChannel("rolebook.scope.v1");
			listener.onmessage = (event) => posted.push(event.data);
			const logOne = newLog();
			const logTwo = newLog();
			const one = await mount(logOne, { authClient: world.client, env: environment(bus).env });
			const two = await mount(logTwo, { authClient: world.client, env: environment(bus).env });
			await settleUntil(
				() =>
					logOne.renders.at(-1)?.tenant === world.acmeId &&
					logTwo.renders.at(-1)?.tenant === world.acmeId,
				() => JSON.stringify([logOne.renders.at(-1), logTwo.renders.at(-1)]),
				"both pages ready in Acme",
			);
			await settle();
			posted.length = 0;
			await world.switchOutside(world.bobcoId);
			// Both pages share one auth client: refreshScope signals both controllers directly.
			await act(async () => world.refresh());
			await settleUntil(
				() =>
					logOne.renders.at(-1)?.tenant === world.bobcoId &&
					logTwo.renders.at(-1)?.tenant === world.bobcoId,
				() => JSON.stringify([logOne.renders.at(-1), logTwo.renders.at(-1)]),
				"both pages in Bobco",
			);
			await settle();
			expect(logOne.renders.at(-1)?.tenant).toBe(world.bobcoId);
			expect(logTwo.renders.at(-1)?.tenant).toBe(world.bobcoId);
			// Each controller announces its local change once; nothing echoes beyond that.
			expect(posted.length).toBeLessThanOrEqual(2);
			for (const message of posted) expect(message).toEqual({ v: 1, type: "scope-changed" });
			const reads = world.browser.count("/rolebook/scope");
			await settle();
			expect(world.browser.count("/rolebook/scope")).toBe(reads);
			listener.close();
			await one.unmount();
			await two.unmount();
		});

		test("real server: recovery from no_active_organization through refreshScope, on this and another page", async () => {
			const world = await realWorld();
			await world.client.organization.setActive({ organizationId: null });
			const bus = channelBus();
			const logOne = newLog();
			const logTwo = newLog();
			// Page two uses its own auth client over the same cookie jar, as another tab would.
			const otherTab = createAuthClient({
				baseURL: BASE,
				fetchOptions: { customFetchImpl: world.browser.fetch },
				plugins: [organizationClient(), rolebookClient()],
			});
			const one = await mount(logOne, { authClient: world.client, env: environment(bus).env });
			const two = await mount(logTwo, { authClient: otherTab, env: environment(bus).env });
			await settleUntil(
				() =>
					one.container.querySelector('[data-testid="no-org"]') !== null &&
					two.container.querySelector('[data-testid="no-org"]') !== null,
				() => `${one.text()} | ${two.text()}`,
				"both pages without an organization",
			);
			expect(one.container.querySelector('[data-testid="no-org"]')).not.toBeNull();
			expect(two.container.querySelector('[data-testid="no-org"]')).not.toBeNull();
			await world.switchOutside(world.acmeId);
			await act(async () => world.refresh());
			await settleUntil(
				() =>
					logOne.renders.at(-1)?.tenant === world.acmeId &&
					logTwo.renders.at(-1)?.tenant === world.acmeId,
				() => `${one.text()} | ${two.text()}`,
				"both pages recovered",
			);
			expect(logOne.renders.at(-1)?.tenant).toBe(world.acmeId);
			// Page two recovered through the one announced signal.
			expect(logTwo.renders.at(-1)?.tenant).toBe(world.acmeId);
			await one.unmount();
			await two.unmount();
		});

		test("real server: a durable write in flight across a refresh completes, but its token reaches no view and its outcome is not reused", async () => {
			const world = await realWorld();
			await world.client.organization.setActive({ organizationId: world.acmeId });
			let delivered = 0;
			const onInvitationIssued = () => {
				delivered += 1;
				return undefined;
			};
			const log = newLog();
			const view = await mount(log, { authClient: world.client, onInvitationIssued });
			await settleUntil(
				() => log.renders.at(-1)?.tenant === world.acmeId && log.mutations !== undefined,
				() => JSON.stringify(log.renders.at(-1)),
				"ready in Acme",
			);
			const oldMutations = log.mutations as SharingMutations;
			world.holdExecute();
			let invitation!: Promise<SharingMutationOutcome>;
			await act(async () => {
				invitation = oldMutations.submit({
					kind: "issueInvitation",
					resource: PROJECT,
					recipient: { type: "subject", subject: { type: "user", id: world.bobId } },
					role: "viewer",
					expiresAt: new Date(Date.now() + 86_400_000),
				});
			});
			await settleUntil(
				() => world.executesAnswered() > 0,
				() => String(world.executesAnswered()),
				"execute applied by the server",
			);
			// The server applied it in Acme; the answer is held while the workspace switches.
			await world.switchOutside(world.bobcoId);
			await act(async () => world.refresh());
			await settleUntil(
				() => log.renders.at(-1)?.tenant === world.bobcoId,
				() => JSON.stringify(log.renders.at(-1)),
				"view replaced in Bobco",
			);
			world.releaseExecute();
			const outcome = await invitation;
			await settle();
			expect(outcome.status).toBe("applied");
			if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
			expect(delivered).toBe(0);
			expect(log.mutations?.outcome).toBeUndefined();
			// Never retried on the new scope: every execute carried the scope it was issued under.
			for (const request of world.browser.requests.filter((r) => r.url.includes("sharing.execute")))
				expect(request.headers.get("x-rolebook-tenant")).toBe(world.acmeId);
			await view.unmount();
		});
		test("identity is the exact closure triple: a wrapper mixing two clients rebinds during a held invitation and receives no token", async () => {
			const world = await realWorld();
			await world.client.organization.setActive({ organizationId: world.acmeId });
			// Another auth client over the same cookie jar: same session, same scope.
			const other = createAuthClient({
				baseURL: BASE,
				fetchOptions: { customFetchImpl: world.browser.fetch },
				plugins: [organizationClient(), rolebookClient()],
			});
			let delivered = 0;
			const onInvitationIssued = () => {
				delivered += 1;
				return undefined;
			};
			const log = newLog();
			const view = await mount(log, { authClient: world.client, onInvitationIssued });
			await settleUntil(
				() => log.renders.at(-1)?.tenant === world.acmeId && log.mutations !== undefined,
				() => JSON.stringify(log.renders.at(-1)),
				"ready in Acme",
			);
			const { invitation } = await heldInvitation(world, log);
			const real = world.client.rolebook;
			const wrapper: RolebookActions = {
				fetchScope: real.fetchScope,
				sharingClientFor: other.rolebook.sharingClientFor,
				register: other.rolebook.register,
			};
			// The wrapper inherits neither client's extension.
			expect(tenancyActionsOf(wrapper)).toBeUndefined();
			expect(tenancyActionsOf({ rolebook: wrapper })).toBeUndefined();
			const scopeGate = deferred<undefined>();
			world.browser.before(async (request) => {
				if (request.url.includes("/rolebook/scope")) await scopeGate.promise;
			});
			await view.render({ authClient: { rolebook: wrapper }, onInvitationIssued });
			// Not the same client: the old view is gone in this very commit.
			expect(view.wrapper()).toBeNull();
			expect(view.text()).toBe("loading");
			expect(log.unmounts).toBe(1);
			world.releaseExecute();
			const outcome = await invitation;
			await settle();
			expect(outcome.status).toBe("applied");
			if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
			expect(delivered).toBe(0);
			world.browser.before(undefined);
			scopeGate.resolve(undefined);
			await settleUntil(
				() => log.renders.at(-1)?.tenant === world.acmeId && log.mounts === 2,
				() => JSON.stringify(log.renders.at(-1)),
				"wrapper ready",
			);
			// The other wrapper half (another client's fetchScope) is not the first client either.
			const reverse: RolebookActions = {
				fetchScope: other.rolebook.fetchScope,
				sharingClientFor: real.sharingClientFor,
				register: real.register,
			};
			const reverseGate = deferred<undefined>();
			world.browser.before(async (request) => {
				if (request.url.includes("/rolebook/scope")) await reverseGate.promise;
			});
			await view.render({ authClient: { rolebook: reverse }, onInvitationIssued });
			expect(view.wrapper()).toBeNull();
			expect(log.unmounts).toBe(2);
			world.browser.before(undefined);
			reverseGate.resolve(undefined);
			await view.unmount();
		});

		test("two class instances sharing prototype methods are different clients: swapping them rebinds", async () => {
			const one = fakeServer(BOUND_A);
			const two = fakeServer(BOUND_A);
			const first = new PrototypeActions(one.client.rolebook);
			const second = new PrototypeActions(two.client.rolebook);
			expect(first.fetchScope).toBe(second.fetchScope);
			const log = newLog();
			const view = await mount(log, { authClient: { rolebook: first }, tag: "one" });
			await settleUntil(
				() => log.renders.at(-1)?.status === "ready",
				() => JSON.stringify(log.renders.slice(-3)),
				"first ready",
			);
			const oneOperations = one.count("/rolebook/v1/");
			const oldCtx = log.ctx as SharingContextValue;
			const gate = two.hold("/rolebook/scope");
			await view.render({ authClient: { rolebook: second }, tag: "two" });
			expect(view.wrapper()).toBeNull();
			expect(view.text()).toBe("loading");
			expect(log.unmounts).toBe(1);
			gate.resolve(undefined);
			await settleUntil(
				() => log.renders.at(-1)?.tag === "two" && log.renders.at(-1)?.status === "ready",
				() => JSON.stringify(log.renders.slice(-3)),
				"second ready",
			);
			expect(two.count("sharing.permissions")).toBeGreaterThan(0);
			expect(one.count("/rolebook/v1/")).toBe(oneOperations);
			expect(viewClosed(await rejectionOf(oldCtx.client.permissions({ resource: PROJECT })))).toBe(
				true,
			);
			// The same instance again, in a new holder object, does not rebind.
			const mounts = log.mounts;
			await view.render({ authClient: { rolebook: second }, tag: "two" });
			await settle(2);
			expect(log.mounts).toBe(mounts);
			await view.unmount();
		});

		test("an invitation answered while verifying reaches no callback, even a replacement already rendered", async () => {
			const world = await realWorld();
			await world.client.organization.setActive({ organizationId: world.acmeId });
			const delivered: string[] = [];
			const first = () => {
				delivered.push("first");
				return undefined;
			};
			const replacement = () => {
				delivered.push("replacement");
				return undefined;
			};
			const log = newLog();
			const view = await mount(log, { authClient: world.client, onInvitationIssued: first });
			await settleUntil(
				() => log.renders.at(-1)?.tenant === world.acmeId && log.mutations !== undefined,
				() => JSON.stringify(log.renders.at(-1)),
				"ready in Acme",
			);
			const { invitation } = await heldInvitation(world, log);
			await view.render({ authClient: world.client, onInvitationIssued: replacement });
			// Hold the scope read: the view verifies, still mounted, with the replacement rendered.
			const scopeGate = deferred<undefined>();
			world.browser.before(async (request) => {
				if (request.url.includes("/rolebook/scope")) await scopeGate.promise;
			});
			await act(async () => world.refresh());
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			expect(log.unmounts).toBe(0);
			const reads = world.browser.count("/rolebook/v1/");
			// A read through the retained view is refused before any request.
			expect(
				viewClosed(
					await rejectionOf(
						(log.ctx as SharingContextValue).client.permissions({ resource: PROJECT }),
					),
				),
			).toBe(true);
			expect(world.browser.count("/rolebook/v1/")).toBe(reads);
			const outcome = await act(async () => {
				world.releaseExecute();
				return invitation;
			});
			expect(outcome.status).toBe("applied");
			if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
			expect(log.renders.at(-1)?.hint).toBe("no_hint");
			expect(world.browser.count("/rolebook/v1/")).toBe(reads);
			expect(delivered).toEqual([]);
			world.browser.before(undefined);
			scopeGate.resolve(undefined);
			const { access, scope } = log.ctx as SharingContextValue;
			await settleUntil(
				() =>
					view.wrapper()?.getAttribute("data-rolebook-scope") === "ready" &&
					log.renders.at(-1)?.status === "ready" &&
					access.get(scopeKey(scope, PROJECT)).status === "fresh",
				() => view.container.innerHTML.slice(0, 200),
				"the permission hint and invalidated access recover in the same scope",
			);
			expect(delivered).toEqual([]);
			await view.unmount();
		});

		test("a click, submit or activation key right after an invalidation, before React re-renders, is fenced", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client });
			await settleUntil(
				() => view.wrapper()?.getAttribute("data-rolebook-scope") === "ready",
				() => view.text(),
				"ready",
			);
			const button = view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
			const form = view.container.querySelector("form") as HTMLFormElement;
			const gate = server.hold("/rolebook/scope");
			let attributeAtClick: string | null | undefined;
			await act(async () => {
				server.refresh();
				// Nothing is committed yet: the DOM still says ready.
				attributeAtClick = view.wrapper()?.getAttribute("data-rolebook-scope");
				button.click();
				for (const key of ["Enter", " ", "Spacebar"]) {
					button.dispatchEvent(
						new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
					);
					button.dispatchEvent(
						new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }),
					);
				}
				form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
			});
			expect(attributeAtClick).toBe("ready");
			expect(log.activations).toBe(0);
			expect(log.submits).toBe(0);
			gate.resolve(undefined);
			await settleUntil(
				() => view.wrapper()?.getAttribute("data-rolebook-scope") === "ready",
				() => view.text(),
				"ready again",
			);
			// Other keys are never fenced, and the ready view works again.
			await act(async () => {
				button.dispatchEvent(
					new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
				);
				button.click();
			});
			expect(log.activations).toBe(1);
			await view.unmount();
		});

		test("a scopeContext change while verifying keeps the retained view; it remounts only once ready", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client, scopeContext: "mfa:1" });
			expect(log.mounts).toBe(1);
			const gate = server.hold("/rolebook/scope");
			await act(async () => server.refresh());
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			const rendersBefore = log.renders.length;
			await view.render({ authClient: server.client, scopeContext: "mfa:2" });
			await settle(2);
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			expect(log.mounts).toBe(1);
			expect(log.unmounts).toBe(0);
			expect(log.renders.slice(rendersBefore).every((entry) => entry.context === "mfa:1")).toBe(
				true,
			);
			gate.resolve(undefined);
			await settleUntil(
				() => log.renders.at(-1)?.context === "mfa:2",
				() => JSON.stringify(log.renders.slice(-2)),
				"remounted with the new context",
			);
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
			expect(log.mounts).toBe(2);
			expect(log.unmounts).toBe(1);
			await view.unmount();
		});

		test("a retained reload() from an earlier resource neither reads nor replaces the current answer", async () => {
			const server = fakeServer();
			server.allow(BOUND_A.tenant, PROJECT.id, true);
			server.allow(BOUND_A.tenant, OTHER.id, false);
			const log = newLog();
			const view = await mount(log, { authClient: server.client });
			await settleUntil(
				() => log.renders.at(-1)?.hint === "allowed",
				() => JSON.stringify(log.renders.slice(-3)),
				"allowed p1",
			);
			const oldReload = log.reload as () => void;
			await view.render({ authClient: server.client, resource: OTHER });
			await settleUntil(
				() => log.renders.at(-1)?.hint === "not_allowed",
				() => JSON.stringify(log.renders.slice(-3)),
				"not allowed p2",
			);
			const reads = server.count("sharing.permissions");
			const rendersBefore = log.renders.length;
			await act(async () => oldReload());
			await settle(3);
			expect(server.count("sharing.permissions")).toBe(reads);
			expect(log.renders.slice(rendersBefore).every((entry) => entry.status === "ready")).toBe(
				true,
			);
			expect(log.renders.at(-1)).toMatchObject({ hint: "not_allowed", status: "ready" });
			// The current reload still works.
			await act(async () => (log.reload as () => void)());
			await settle(3);
			expect(server.count("sharing.permissions")).toBe(reads + 1);
			expect(log.renders.at(-1)).toMatchObject({ hint: "not_allowed", status: "ready" });
			await view.unmount();
		});

		for (const trigger of [
			"signOut",
			"setActive",
			"metadata",
			"redirect",
			"copy client",
			"freeze client",
			"copy request",
			"freeze request",
		] as const)
			test(`real server: ${trigger} closes the view synchronously and a held invitation delivers no token`, async () => {
				const replace = trigger.startsWith("copy") || trigger.startsWith("freeze");
				const world = await realWorld(rolebookClient(), {
					replaceTransport: trigger.endsWith("client"),
					fetchOptions: replace
						? {
								plugins: [
									{
										id: "earlier",
										name: "earlier",
										init(url: string, options: { plugins: unknown[] }) {
											const plugins = trigger.startsWith("copy")
												? [...options.plugins]
												: Object.freeze(options.plugins);
											return { url, options: { ...options, plugins } };
										},
									},
								],
							}
						: {},
				});
				await world.client.organization.setActive({ organizationId: world.acmeId });
				let delivered = 0;
				const onInvitationIssued = () => {
					delivered += 1;
					return undefined;
				};
				const log = newLog();
				const view = await mount(log, { authClient: world.client, onInvitationIssued });
				await settleUntil(
					() => log.renders.at(-1)?.tenant === world.acmeId && log.mutations !== undefined,
					() => JSON.stringify(log.renders.at(-1)),
					"ready in Acme",
				);
				const { invitation } = await heldInvitation(world, log);
				const scopeGate = deferred<undefined>();
				world.browser.before(async (request) => {
					if (request.url.includes("/rolebook/scope")) await scopeGate.promise;
				});
				const button = view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
				const form = view.container.querySelector("form") as HTMLFormElement;
				const ctx = log.ctx as SharingContextValue;
				const operations = world.browser.count("/rolebook/v1/");
				let closed: unknown;
				const external = "https://third.example.test/auth";
				const reads = world.browser.count("/rolebook/scope");
				let signals = 0;
				const off = world.client.rolebook.register({
					localChange: () => {
						signals += 1;
					},
				});
				const replacement = replacementPlugin(world.browser.fetch);
				const original = Object.getOwnPropertyDescriptor(replacement, "init");
				const boom = new Error("per-request onResponse");
				let atResponse = -1;
				await act(async () => {
					if (trigger === "metadata") {
						// A third-party success must leave the held operation and the live view alone.
						await world.client.$fetch(`${external}/sign-out`, {
							method: "POST",
							customFetchImpl: async () => Response.json({ success: true }),
							onRequest(context) {
								context.baseURL = external;
							},
						});
						expect(signals).toBe(0);
						expect(world.browser.count("/rolebook/scope")).toBe(reads);
					}
					if (trigger === "signOut") await world.client.signOut();
					else {
						const rejected = await rejectionOf(
							world.client.organization.setActive({
								organizationId: world.bobcoId,
								fetchOptions: {
									...(trigger === "redirect" ? { baseURL: external } : {}),
									plugins: trigger.endsWith("request") ? [replacement] : [],
									onRequest(context) {
										if (trigger === "metadata") context.baseURL = external;
										if (trigger === "redirect") {
											context.url = new URL(`${BASE}/organization/set-active`);
											context.baseURL = BASE;
										}
									},
									onResponse() {
										atResponse = signals;
										if (replace) throw boom;
									},
								},
							}),
						);
						expect(rejected).toBe(replace ? boom : undefined);
						expect(atResponse).toBe(1);
					}
					expect(Object.getOwnPropertyDescriptor(replacement, "init")).toEqual(original);
					expect(signals).toBe(1);
					off();
					// No timer has run since the call resolved: the controller already left `ready`.
					button.click();
					form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
					closed = await rejectionOf(ctx.client.permissions({ resource: PROJECT }));
				});
				expect(log.activations).toBe(0);
				expect(log.submits).toBe(0);
				expect(viewClosed(closed)).toBe(true);
				expect(world.browser.count("/rolebook/scope")).toBe(reads + 1);
				expect(world.browser.count("/rolebook/v1/")).toBe(operations);
				expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
				// The held answer and the scope read settle React state: release both inside act().
				let outcome!: SharingMutationOutcome;
				await act(async () => {
					world.releaseExecute();
					outcome = await invitation;
				});
				await settle(2);
				expect(outcome.status).toBe("applied");
				if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
				expect(delivered).toBe(0);
				world.browser.before(undefined);
				await act(async () => scopeGate.resolve(undefined));
				if (trigger === "signOut")
					await settleUntil(
						() => view.container.querySelector('[data-testid="signed-out"]') !== null,
						() => view.text(),
						"signed out",
					);
				else
					await settleUntil(
						() => log.renders.at(-1)?.tenant === world.bobcoId,
						() => JSON.stringify(log.renders.at(-1)),
						"ready in Bobco",
					);
				expect(delivered).toBe(0);
				await view.unmount();
			});

		/**
		 * Earlier work in Better Auth's `onSuccess` that throws: a lifecycle listener on one of its
		 * signals, or the caller's own per-request `onSuccess`. Better Auth 1.7 subscribes to
		 * `$sessionSignal` permanently, so a lifecycle listener there never runs inside the call.
		 */
		const THROWERS = [
			{ kind: "onStart", signal: "$activeOrgSignal", fires: true },
			{ kind: "onMount", signal: "$activeOrgSignal", fires: true },
			{ kind: "onStart", signal: "$sessionSignal", fires: false },
			{ kind: "onMount", signal: "$sessionSignal", fires: false },
			{ kind: "onSuccess", signal: undefined, fires: true },
			// Response hooks run before Better Auth's onSuccess: the transport itself invalidated.
			{ kind: "onResponse", signal: undefined, fires: true },
			{ kind: "global onResponse", signal: undefined, fires: true },
		] as const;
		for (const thrower of THROWERS)
			for (const trigger of ["signOut", "setActive"] as const)
				test(`real server: a throwing ${thrower.kind} ${thrower.signal === undefined ? "callback" : `listener on Better Auth's ${thrower.signal}`} that reads client B's signals during ${trigger}(): A's view closes at once, reads once, a held invitation delivers no token, B is untouched`, async () => {
					const warnings: unknown[][] = [];
					const originalError = console.error;
					const originalWarn = console.warn;
					console.error = (...args: unknown[]) => warnings.push(args);
					console.warn = (...args: unknown[]) => warnings.push(args);
					let off: (() => void) | undefined;
					try {
						/** The client-wide onResponse, armed only for the call under test. */
						let globalThrow: (() => void) | undefined;
						const world = await realWorld(
							rolebookClient(),
							thrower.kind === "global onResponse"
								? {
										fetchOptions: {
											onResponse: () => {
												const armed = globalThrow;
												globalThrow = undefined;
												armed?.();
											},
										},
									}
								: {},
						);
						await world.client.organization.setActive({ organizationId: world.acmeId });
						const other = await world.secondClient();
						let delivered = 0;
						const onInvitationIssued = () => {
							delivered += 1;
							return undefined;
						};
						const logA = newLog();
						const logB = newLog();
						const viewA = await mount(logA, {
							authClient: world.client,
							tag: "a",
							onInvitationIssued,
						});
						const viewB = await mount(logB, { authClient: other.client, tag: "b" });
						await settleUntil(
							() =>
								logA.renders.at(-1)?.tenant === world.acmeId &&
								logA.mutations !== undefined &&
								logB.renders.at(-1)?.tenant === world.acmeId,
							() =>
								`${JSON.stringify(logA.renders.at(-1))} | ${JSON.stringify(logB.renders.at(-1))}`,
							"both ready in Acme",
						);
						const { invitation } = await heldInvitation(world, logA);
						const atomsOf = (client: unknown) =>
							(
								client as {
									readonly $store: { readonly atoms: Record<string, ReadableAtom<boolean>> };
								}
							).$store.atoms;
						expect(atomsOf(world.client).$rolebookScopeSignal).not.toBe(
							atomsOf(other.client).$rolebookScopeSignal,
						);
						// Synchronous work inside Better Auth's onSuccess reads B's signals, then throws.
						const boom = new Error(`${thrower.kind} failed`);
						let reentered = 0;
						const throwing = () => {
							reentered += 1;
							atomsOf(other.client).$rolebookScopeSignal?.get();
							atomsOf(other.client).$activeOrgSignal?.get();
							throw boom;
						};
						if (thrower.signal !== undefined)
							off = (thrower.kind === "onStart" ? onStart : onMount)(
								atomsOf(world.client)[thrower.signal] as ReadableAtom<boolean>,
								throwing,
							);
						const fetchOptions =
							thrower.kind === "onSuccess"
								? { onSuccess: throwing }
								: thrower.kind === "onResponse"
									? { onResponse: throwing }
									: {};
						if (thrower.kind === "global onResponse") globalThrow = throwing;
						const scopeGate = deferred<undefined>();
						world.browser.before(async (request) => {
							if (request.url.includes("/rolebook/scope")) await scopeGate.promise;
						});
						const buttonOf = (view: typeof viewA) =>
							view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
						const form = viewA.container.querySelector("form") as HTMLFormElement;
						const ctx = logA.ctx as SharingContextValue;
						const operations = world.browser.count("/rolebook/v1/");
						const readsA = world.browser.count("/rolebook/scope");
						const readsB = other.browser.count("/rolebook/scope");
						const activationsB = logB.activations;
						let rejected: unknown;
						let closed: unknown;
						await act(async () => {
							rejected = await rejectionOf(
								trigger === "signOut"
									? world.client.signOut({ fetchOptions })
									: world.client.organization.setActive({
											organizationId: world.bobcoId,
											fetchOptions,
										}),
							);
							// No timer has run since the call settled: A already left `ready`, B did not.
							buttonOf(viewA).click();
							buttonOf(viewB).click();
							form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
							closed = await rejectionOf(ctx.client.permissions({ resource: PROJECT }));
						});
						expect(rejected).toBe(thrower.fires ? boom : undefined);
						expect(reentered).toBe(thrower.fires ? 1 : 0);
						expect(globalThrow).toBeUndefined();
						// One scope read started at once, and held: A's alone.
						expect(world.browser.count("/rolebook/scope")).toBe(readsA + 1);
						expect(other.browser.count("/rolebook/scope")).toBe(readsB);
						expect(logA.activations).toBe(0);
						expect(logA.submits).toBe(0);
						expect(logB.activations).toBe(activationsB + 1);
						expect(viewClosed(closed)).toBe(true);
						expect(world.browser.count("/rolebook/v1/")).toBe(operations);
						expect(viewA.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
						expect(viewB.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
						// The held answer and the scope read settle React state: release both inside act().
						let outcome!: SharingMutationOutcome;
						await act(async () => {
							world.releaseExecute();
							outcome = await invitation;
						});
						await settle(2);
						expect(outcome.status).toBe("applied");
						if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
						expect(delivered).toBe(0);
						world.browser.before(undefined);
						await act(async () => scopeGate.resolve(undefined));
						if (trigger === "signOut")
							await settleUntil(
								() => viewA.container.querySelector('[data-testid="signed-out"]') !== null,
								() => viewA.text(),
								"A signed out",
							);
						else
							await settleUntil(
								() => logA.renders.at(-1)?.tenant === world.bobcoId,
								() => JSON.stringify(logA.renders.at(-1)),
								"A ready in Bobco",
							);
						await wait(30);
						expect(delivered).toBe(0);
						expect(world.browser.count("/rolebook/scope")).toBe(readsA + 1);
						expect(other.browser.count("/rolebook/scope")).toBe(readsB);
						expect(viewB.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
						expect(logB.renders.at(-1)?.tenant).toBe(world.acmeId);
						await viewA.unmount();
						await viewB.unmount();
					} finally {
						off?.();
						console.error = originalError;
						console.warn = originalWarn;
					}
					expect(warnings).toEqual([]);
				});

		for (const order of ["before", "after"] as const)
			for (const target of ["outer", "inner"] as const)
				for (const trigger of ["signOut", "setActive"] as const)
					test(`real server, reentrant client initialization (sibling ${order} the shared plugin): ${trigger}() on the ${target} client closes only its view at once, reads once, a held invitation delivers no token`, async () => {
						const world = await realWorld(rolebookClient(), { nested: order });
						await world.client.organization.setActive({ organizationId: world.acmeId });
						const outer = { browser: world.browser, client: world.client };
						const inner = world.nested();
						const [mine, theirs] = target === "outer" ? [outer, inner] : [inner, outer];
						let delivered = 0;
						const onInvitationIssued = () => {
							delivered += 1;
							return undefined;
						};
						const logMine = newLog();
						const logTheirs = newLog();
						const viewMine = await mount(logMine, {
							authClient: mine.client,
							tag: "mine",
							onInvitationIssued,
						});
						const viewTheirs = await mount(logTheirs, {
							authClient: theirs.client,
							tag: "theirs",
							onInvitationIssued,
						});
						await settleUntil(
							() =>
								logMine.renders.at(-1)?.tenant === world.acmeId &&
								logMine.mutations !== undefined &&
								logTheirs.renders.at(-1)?.tenant === world.acmeId,
							() =>
								`${JSON.stringify(logMine.renders.at(-1))} | ${JSON.stringify(logTheirs.renders.at(-1))}`,
							"both ready in Acme",
						);
						const { invitation } = await heldInvitation(world, logMine);
						const scopeGate = deferred<undefined>();
						mine.browser.before(async (request) => {
							if (request.url.includes("/rolebook/scope")) await scopeGate.promise;
						});
						const buttonOf = (view: typeof viewMine) =>
							view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
						const readsMine = mine.browser.count("/rolebook/scope");
						const readsTheirs = theirs.browser.count("/rolebook/scope");
						const activationsTheirs = logTheirs.activations;
						await act(async () => {
							if (trigger === "signOut") await mine.client.signOut();
							else await mine.client.organization.setActive({ organizationId: world.bobcoId });
							buttonOf(viewMine).click();
							buttonOf(viewTheirs).click();
						});
						expect(logMine.activations).toBe(0);
						expect(logTheirs.activations).toBe(activationsTheirs + 1);
						expect(mine.browser.count("/rolebook/scope")).toBe(readsMine + 1);
						expect(theirs.browser.count("/rolebook/scope")).toBe(readsTheirs);
						expect(viewMine.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
						expect(viewTheirs.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
						let outcome!: SharingMutationOutcome;
						await act(async () => {
							world.releaseExecute();
							outcome = await invitation;
						});
						await settle(2);
						expect(outcome.status).toBe("applied");
						if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
						expect(delivered).toBe(0);
						mine.browser.before(undefined);
						await act(async () => scopeGate.resolve(undefined));
						if (trigger === "signOut")
							await settleUntil(
								() => viewMine.container.querySelector('[data-testid="signed-out"]') !== null,
								() => viewMine.text(),
								"signed out",
							);
						else
							await settleUntil(
								() => logMine.renders.at(-1)?.tenant === world.bobcoId,
								() => JSON.stringify(logMine.renders.at(-1)),
								"ready in Bobco",
							);
						await wait(30);
						expect(delivered).toBe(0);
						expect(mine.browser.count("/rolebook/scope")).toBe(readsMine + 1);
						expect(theirs.browser.count("/rolebook/scope")).toBe(readsTheirs);
						expect(viewTheirs.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
						expect(logTheirs.renders.at(-1)?.tenant).toBe(world.acmeId);
						await viewMine.unmount();
						await viewTheirs.unmount();
					});

		for (const mode of ["throwing", "stray"] as const)
			for (const trigger of ["signOut", "setActive"] as const)
				test(`real server, ${mode} mispairing during client construction (sibling before the shared plugin): ${trigger}() closes the outer client's view at once, reads once, a held invitation delivers no token, B is untouched`, async () => {
					const world = await realWorld(rolebookClient(), { sabotage: mode });
					expect(world.sabotageThrew()).toBe(mode === "throwing" ? 1 : 0);
					await world.client.organization.setActive({ organizationId: world.acmeId });
					const other = await world.secondClient();
					let delivered = 0;
					const onInvitationIssued = () => {
						delivered += 1;
						return undefined;
					};
					const logA = newLog();
					const logB = newLog();
					const viewA = await mount(logA, {
						authClient: world.client,
						tag: "a",
						onInvitationIssued,
					});
					const viewB = await mount(logB, { authClient: other.client, tag: "b" });
					await settleUntil(
						() =>
							logA.renders.at(-1)?.tenant === world.acmeId &&
							logA.mutations !== undefined &&
							logB.renders.at(-1)?.tenant === world.acmeId,
						() => `${JSON.stringify(logA.renders.at(-1))} | ${JSON.stringify(logB.renders.at(-1))}`,
						"both ready in Acme",
					);
					const { invitation } = await heldInvitation(world, logA);
					const scopeGate = deferred<undefined>();
					world.browser.before(async (request) => {
						if (request.url.includes("/rolebook/scope")) await scopeGate.promise;
					});
					const buttonOf = (view: typeof viewA) =>
						view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
					const readsA = world.browser.count("/rolebook/scope");
					const readsB = other.browser.count("/rolebook/scope");
					const activationsB = logB.activations;
					await act(async () => {
						if (trigger === "signOut") await world.client.signOut();
						else await world.client.organization.setActive({ organizationId: world.bobcoId });
						buttonOf(viewA).click();
						buttonOf(viewB).click();
					});
					expect(logA.activations).toBe(0);
					expect(logB.activations).toBe(activationsB + 1);
					expect(world.browser.count("/rolebook/scope")).toBe(readsA + 1);
					expect(other.browser.count("/rolebook/scope")).toBe(readsB);
					expect(viewA.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
					expect(viewB.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
					let outcome!: SharingMutationOutcome;
					await act(async () => {
						world.releaseExecute();
						outcome = await invitation;
					});
					await settle(2);
					expect(outcome.status).toBe("applied");
					if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
					expect(delivered).toBe(0);
					world.browser.before(undefined);
					await act(async () => scopeGate.resolve(undefined));
					if (trigger === "signOut")
						await settleUntil(
							() => viewA.container.querySelector('[data-testid="signed-out"]') !== null,
							() => viewA.text(),
							"A signed out",
						);
					else
						await settleUntil(
							() => logA.renders.at(-1)?.tenant === world.bobcoId,
							() => JSON.stringify(logA.renders.at(-1)),
							"A ready in Bobco",
						);
					await wait(30);
					expect(delivered).toBe(0);
					expect(world.browser.count("/rolebook/scope")).toBe(readsA + 1);
					expect(other.browser.count("/rolebook/scope")).toBe(readsB);
					expect(viewB.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
					expect(logB.renders.at(-1)?.tenant).toBe(world.acmeId);
					await viewA.unmount();
					await viewB.unmount();
				});

		test("one rolebookClient() shared by two auth clients on one page: each client's calls fence only its own view, at once", async () => {
			const shared = rolebookClient();
			const one = fakeServer(BOUND_A, shared);
			const two = fakeServer(BOUND_A, shared);
			const logOne = newLog();
			const logTwo = newLog();
			const viewOne = await mount(logOne, { authClient: one.client, tag: "one" });
			const viewTwo = await mount(logTwo, { authClient: two.client, tag: "two" });
			const readyBoth = () =>
				viewOne.wrapper()?.getAttribute("data-rolebook-scope") === "ready" &&
				viewTwo.wrapper()?.getAttribute("data-rolebook-scope") === "ready";
			await settleUntil(readyBoth, () => `${viewOne.text()} | ${viewTwo.text()}`, "both ready");
			const buttonOf = (view: typeof viewOne) =>
				view.container.querySelector('[data-testid="operate"]') as HTMLButtonElement;
			const steps: readonly (readonly [string, ReturnType<typeof fakeServer>, () => unknown])[] = [
				["refreshScope one", one, () => one.refresh()],
				["signOut one", one, () => one.client.signOut()],
				["setActive one", one, () => setActive(one.client, "org_2")],
				["refreshScope two", two, () => two.refresh()],
				["signOut two", two, () => two.client.signOut()],
				["setActive two", two, () => setActive(two.client, "org_2")],
			];
			for (const [label, target, step] of steps) {
				const other = target === one ? two : one;
				const [targetView, targetLog, otherView, otherLog] =
					target === one ? [viewOne, logOne, viewTwo, logTwo] : [viewTwo, logTwo, viewOne, logOne];
				const gate = target.hold("/rolebook/scope");
				const otherReads = other.count("/rolebook/scope");
				const targetActivations = targetLog.activations;
				const otherActivations = otherLog.activations;
				await act(async () => {
					await step();
					buttonOf(targetView).click();
					buttonOf(otherView).click();
				});
				expect({ label, fenced: targetLog.activations - targetActivations }).toEqual({
					label,
					fenced: 0,
				});
				expect({ label, open: otherLog.activations - otherActivations }).toEqual({
					label,
					open: 1,
				});
				expect(targetView.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
				expect(otherView.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
				gate.resolve(undefined);
				await settleUntil(readyBoth, () => `${label}: ${viewOne.text()}`, `${label} settled`);
				// Better Auth's delayed signal flip that follows reaches neither client.
				await wait(20);
				expect(other.count("/rolebook/scope")).toBe(otherReads);
				expect(readyBoth()).toBe(true);
			}
			await viewOne.unmount();
			await viewTwo.unmount();
		});

		for (const trigger of ["freshness timer", "reload()", "resource change"] as const)
			test(`useCan: a ${trigger} read refused while verifying recovers once the same scope is ready again`, async () => {
				const server = fakeServer();
				server.allow(BOUND_A.tenant, PROJECT.id, true);
				server.allow(BOUND_A.tenant, OTHER.id, false);
				const log = newLog();
				const freshForMs = trigger === "freshness timer" ? 1_000 : undefined;
				const options = {
					authClient: server.client,
					...(freshForMs === undefined ? {} : { freshForMs }),
				};
				const view = await mount(log, options);
				await settleUntil(
					() => log.renders.at(-1)?.hint === "allowed",
					() => JSON.stringify(log.renders.slice(-3)),
					"allowed p1",
				);
				const gate = server.hold("/rolebook/scope");
				await act(async () => server.refresh());
				expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
				const reads = server.count("sharing.permissions");
				if (trigger === "reload()") await act(async () => (log.reload as () => void)());
				else if (trigger === "resource change") await view.render({ ...options, resource: OTHER });
				await settleUntil(
					() => log.renders.at(-1)?.status === "unavailable",
					() => JSON.stringify(log.renders.slice(-3)),
					"refused while verifying",
				);
				expect(log.renders.at(-1)).toMatchObject({ hint: "no_hint", status: "unavailable" });
				// Refused by the closed view: nothing reached the server.
				expect(server.count("sharing.permissions")).toBe(reads);
				gate.resolve(undefined);
				const expected = trigger === "resource change" ? "not_allowed" : "allowed";
				await settleUntil(
					() => log.renders.at(-1)?.status === "ready" && log.renders.at(-1)?.hint === expected,
					() => JSON.stringify(log.renders.slice(-3)),
					"recovered",
				);
				expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
				expect(server.count("sharing.permissions")).toBeGreaterThan(reads);
				expect(log.mounts).toBe(1);
				expect(log.unmounts).toBe(0);
				await view.unmount();
			});

		test("useCan clears the previous hint when permissions throws synchronously", async () => {
			const real = fakeServer().client.rolebook;
			let fail = false;
			const rolebook: RolebookActions = {
				fetchScope: real.fetchScope,
				register: real.register,
				sharingClientFor(...args) {
					const client = real.sharingClientFor(...args);
					return {
						...client,
						permissions(input) {
							if (fail) throw new Error("permissions unavailable");
							return client.permissions(input);
						},
					};
				},
			};
			const log = newLog();
			const view = await mount(log, { authClient: { rolebook } });
			try {
				await settleUntil(
					() => log.renders.at(-1)?.hint === "allowed",
					() => view.text(),
					"allowed",
				);
				fail = true;
				await act(async () => log.reload?.());
				expect(log.renders.at(-1)).toMatchObject({ hint: "no_hint", status: "unavailable" });
			} finally {
				await view.unmount();
			}
		});

		test("useCan: a real NETWORK failure stays unavailable across a verification; it is not retried", async () => {
			const server = fakeServer();
			const log = newLog();
			const view = await mount(log, { authClient: server.client });
			await settleUntil(
				() => log.renders.at(-1)?.hint === "allowed",
				() => JSON.stringify(log.renders.slice(-3)),
				"allowed",
			);
			server.fail(true);
			await act(async () => (log.reload as () => void)());
			await settleUntil(
				() => log.renders.at(-1)?.status === "unavailable",
				() => JSON.stringify(log.renders.slice(-3)),
				"network failure",
			);
			const failure = log.renders.at(-1);
			expect(failure?.hint).toBe("no_hint");
			expect(failure?.status).toBe("unavailable");
			server.fail(false);
			const attempts = server.count("sharing.permissions");
			const gate = server.hold("/rolebook/scope");
			await act(async () => server.refresh());
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			gate.resolve(undefined);
			await settleUntil(
				() => view.wrapper()?.getAttribute("data-rolebook-scope") === "ready",
				() => view.text(),
				"ready again",
			);
			await settle(4);
			expect(server.count("sharing.permissions")).toBe(attempts);
			expect(log.renders.at(-1)).toMatchObject({ hint: "no_hint", status: "unavailable" });
			expect(log.mounts).toBe(1);
			await view.unmount();
		});

		test("useCan: a suspended transition to another resource leaves the visible hook's reload() working", async () => {
			const server = fakeServer();
			server.allow(BOUND_A.tenant, PROJECT.id, true);
			server.allow(BOUND_A.tenant, OTHER.id, true);
			const log: Log & { switchTo?: (resource: typeof OTHER) => void } = newLog();
			const pending = deferred<undefined>();
			const suspended = { done: false, promise: pending.promise };
			const view = await mount(log, {
				authClient: server.client,
				content: <TransitionSwitch log={log} suspended={suspended} />,
			});
			await settleUntil(
				() => hintOf(view.container) === "allowed",
				() => view.text(),
				"p1 allowed",
			);
			const visibleReload = log.reload as () => void;
			await act(async () => log.switchTo?.(OTHER));
			await settle(2);
			// The transition to p2 suspended: p1 is still what is shown.
			expect(view.container.querySelector('[data-testid="suspended"]')).toBeNull();
			expect(hintOf(view.container)).toBe("allowed");
			expect(log.renders.some((entry) => entry.status === "loading")).toBe(true);
			server.allow(BOUND_A.tenant, PROJECT.id, false);
			const reads = server.count("sharing.permissions");
			await act(async () => visibleReload());
			await settleUntil(
				() => hintOf(view.container) === "not_allowed",
				() => view.text(),
				"p1 re-read",
			);
			expect(server.count("sharing.permissions")).toBe(reads + 1);
			// Commit p2: p1's retained reload() then reads nothing.
			suspended.done = true;
			await act(async () => pending.resolve(undefined));
			await settleUntil(
				() => hintOf(view.container) === "allowed" && log.renders.at(-1)?.status === "ready",
				() => view.text(),
				"p2 allowed",
			);
			const committed = server.count("sharing.permissions");
			await act(async () => visibleReload());
			await settle(3);
			expect(server.count("sharing.permissions")).toBe(committed);
			expect(hintOf(view.container)).toBe("allowed");
			await view.unmount();
		});

		test("an unregistered callable proxy, fresh on every read and render, binds once with no render loop", async () => {
			const server = fakeServer();
			const leaves = unregisteredLeaves(server.client.rolebook);
			const authClient = proxyClient(leaves);
			expect(authClient.rolebook).not.toBe(authClient.rolebook);
			expect(typeof authClient.rolebook).toBe("function");
			const log = newLog();
			const view = await mount(log, { authClient });
			await settleUntil(
				() => log.renders.at(-1)?.hint === "allowed",
				() => JSON.stringify(log.renders.slice(-3)),
				"allowed",
			);
			const renders = log.renders.length;
			const scopeReads = server.count("/rolebook/scope");
			for (let index = 0; index < 5; index += 1) {
				await view.render({ authClient: proxyClient(leaves) });
				await view.render({ authClient: { rolebook: callableProxy(leaves) } });
			}
			await settle(3);
			expect(log.mounts).toBe(1);
			expect(log.unmounts).toBe(0);
			expect(server.count("/rolebook/scope")).toBe(scopeReads);
			// A bounded handful of renders per parent render (ten of them), never a loop.
			expect(log.renders.length - renders).toBeLessThanOrEqual(40);
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
			await view.unmount();
		});

		test("a callable proxy that swaps sharingClientFor or register is another client: the old view unmounts", async () => {
			const one = fakeServer();
			const two = fakeServer();
			const leaves = unregisteredLeaves(one.client.rolebook);
			const others = unregisteredLeaves(two.client.rolebook);
			const log = newLog();
			const view = await mount(log, { authClient: proxyClient(leaves) });
			await settleUntil(
				() => log.renders.at(-1)?.status === "ready",
				() => JSON.stringify(log.renders.slice(-3)),
				"ready",
			);
			const mixes: readonly RolebookActions[] = [
				{ ...leaves, sharingClientFor: others.sharingClientFor },
				{ ...leaves, register: others.register },
			];
			let unmounts = 0;
			for (const mixed of mixes) {
				const gate = one.hold("/rolebook/scope");
				await view.render({ authClient: proxyClient(mixed) });
				expect(view.wrapper()).toBeNull();
				expect(view.text()).toBe("loading");
				unmounts += 1;
				expect(log.unmounts).toBe(unmounts);
				gate.resolve(undefined);
				await settleUntil(
					() => view.wrapper()?.getAttribute("data-rolebook-scope") === "ready",
					() => view.text(),
					"mixed ready",
				);
				// A fresh proxy over the same mixed leaves is the same client.
				const mounts = log.mounts;
				await view.render({ authClient: proxyClient(mixed) });
				await settle(2);
				expect(log.mounts).toBe(mounts);
			}
			await view.unmount();
		});

		test("double verification: a same-scope settle and a new read before React commits keep the view; it remounts once ready", async () => {
			const server = fakeServer();
			const real = server.client.rolebook;
			let afterSettle: (() => void) | undefined;
			// The real read, but whatever is armed runs right after the controller has settled it,
			// in the same task: React is never given the intervening `ready` to commit.
			const rolebook: RolebookActions = {
				fetchScope: (signal) => {
					const read = real.fetchScope(signal);
					return {
						// oxlint-disable-next-line unicorn/no-thenable -- the controller's read is this thenable
						then(onRead: (result: ScopeRead) => void, onFailure: (error: unknown) => void) {
							read.then((result) => {
								onRead(result);
								const armed = afterSettle;
								afterSettle = undefined;
								armed?.();
							}, onFailure);
						},
					} as unknown as Promise<ScopeRead>;
				},
				sharingClientFor: real.sharingClientFor,
				register: real.register,
			};
			const authClient = { rolebook };
			const log = newLog();
			const view = await mount(log, { authClient, scopeContext: "mfa:1" });
			await settleUntil(
				() => view.wrapper()?.getAttribute("data-rolebook-scope") === "ready",
				() => view.text(),
				"ready",
			);
			expect(log.mounts).toBe(1);
			const first = server.hold("/rolebook/scope");
			await act(async () => server.refresh());
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			const second = server.hold("/rolebook/scope");
			const reads = server.count("/rolebook/scope");
			const seen = log.statuses.length;
			afterSettle = () => server.refresh();
			await act(async () => first.resolve(undefined));
			await settleUntil(
				() => server.count("/rolebook/scope") === reads + 1,
				() => String(server.count("/rolebook/scope")),
				"second read started",
			);
			expect(afterSettle).toBeUndefined();
			// The same-scope `ready` between the two reads was never rendered.
			expect(log.statuses.slice(seen)).not.toContain("ready");
			await view.render({ authClient, scopeContext: "mfa:2" });
			await settle(2);
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("verifying");
			expect(log.mounts).toBe(1);
			expect(log.unmounts).toBe(0);
			expect(log.renders.at(-1)?.context).toBe("mfa:1");
			second.resolve(undefined);
			await settleUntil(
				() => log.renders.at(-1)?.context === "mfa:2",
				() => JSON.stringify(log.renders.slice(-2)),
				"remounted with the new context",
			);
			expect(view.wrapper()?.getAttribute("data-rolebook-scope")).toBe("ready");
			expect(log.mounts).toBe(2);
			expect(log.unmounts).toBe(1);
			await view.unmount();
		});

		for (const [label, freshForMs, reads] of [
			["0", 0, 2],
			["a negative number", -5, 2],
			["NaN", Number.NaN, 1],
			["25 days", 25 * 86_400_000, 1],
			["30 days", 30 * 86_400_000, 1],
			["MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER, 1],
			["Infinity", Number.POSITIVE_INFINITY, 1],
		] as const)
			test(`useCan: freshForMs ${label} never turns into a request loop`, async () => {
				const server = fakeServer();
				server.allow(BOUND_A.tenant, PROJECT.id, true);
				const log = newLog();
				const view = await mount(log, { authClient: server.client, freshForMs });
				await settleUntil(
					() => log.renders.at(-1)?.hint === "allowed",
					() => JSON.stringify(log.renders.slice(-3)),
					"allowed",
				);
				await wait(200);
				expect(server.count("sharing.permissions")).toBe(1);
				await wait(1_000);
				expect(server.count("sharing.permissions")).toBe(reads);
				await view.unmount();
			});
	});
}
