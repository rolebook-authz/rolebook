/**
 * The React context/lifecycle matrix (design §12: C1–C5, V1–V5 and the React-level
 * synchronization cases). It is defined once and run in two cells: React 19.3 (`tests/react.test.tsx`)
 * and React 18.3 (`tests-react18/`, which aliases `react` and `react-dom` before anything loads).
 * Every Sharing request goes through a real Better Auth server with the plugin, over an in-process
 * fetch that records each request; nothing touches the network or `globalThis.fetch`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
	AuditLog,
	createMemoryIntentStore,
	type IntentStore,
	type SharingContextValue,
	type SharingMutationOutcome,
	type SharingMutations,
	scopeKey,
	useAuditLog,
	useSharingAccess,
	useSharingContext,
	useSharingMutations,
} from "@rolebook/react";
import { createAuthClient } from "better-auth/client";
import { organizationClient } from "better-auth/client/plugins";
import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { type ScopeState, rolebookClient } from "../src/client/index.js";
import { ScopeEnvironmentContext } from "../src/react/environment.js";
import { RolebookSharingProvider, useCan, useRolebookScope } from "../src/react/index.js";
import { createBrowser, type RecordedRequest } from "./browser.js";
import { channelBus, deferred, environment } from "./fakes.js";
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
const ACTIVITY = (
	React as unknown as {
		Activity?: React.ComponentType<{ mode: "visible" | "hidden"; children?: React.ReactNode }>;
	}
).Activity;

async function wait(ms = 0): Promise<void> {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, ms));
	});
}

async function settle(rounds = 12): Promise<void> {
	for (let index = 0; index < rounds; index += 1) await wait(5);
}

/**
 * Condition synchronization: keep settling through the same `act(setTimeout(5))` rounds as
 * `settle()` until `condition()` holds. The wait is bounded well inside the normal per-test budget
 * so that a state which never arrives fails here, with `diagnose()` describing what was observed,
 * rather than as an opaque runner timeout. It never treats an unmet condition as success.
 */
async function settleUntil(
	condition: () => boolean,
	diagnose: () => string,
	label: string,
	boundMs = 1_500,
): Promise<void> {
	const started = Date.now();
	let rounds = 0;
	while (!condition()) {
		if (Date.now() - started >= boundMs) {
			throw new Error(
				`settleUntil(${label}): condition not met after ${rounds} act rounds (${Date.now() - started} ms); observed ${diagnose()}`,
			);
		}
		await wait(5);
		rounds += 1;
	}
}

/** Alice owns p1 in Acme and drives a browser client; Bob is an Acme member to share with. */
async function reactWorld() {
	const setup = await sqliteSetup();
	await migrateSqlite(setup);
	const browser = createBrowser(setup.auth.handler, ORIGIN);
	const client = createAuthClient({
		baseURL: BASE,
		fetchOptions: { customFetchImpl: browser.fetch },
		plugins: [organizationClient(), rolebookClient()],
	});
	const signed = await client.signUp.email({
		email: "alice@example.test",
		password: "correct-horse-battery-staple",
		name: "Alice",
	});
	if (signed.error) throw new Error(JSON.stringify(signed.error));
	const created = await client.organization.create({ name: "Acme", slug: "acme" });
	if (created.error) throw new Error(JSON.stringify(created.error));
	const bob = new Agent(setup.auth.handler);
	const bobUser = await signUp(bob, "Bob", "bob@example.test");
	// Alice invites Bob through her own cookies, using an agent that shares her jar.
	const aliceAgent = new Agent(setup.auth.handler);
	for (const [name, value] of browser.cookies) aliceAgent.cookies.set(name, value);
	await inviteAndAccept(aliceAgent, bob, created.data.id, "bob@example.test");
	setup.database.run("INSERT INTO project (workspace_id, id, version) VALUES (?, ?, '1')", [
		created.data.id,
		PROJECT.id,
	]);
	const owner = { type: "user", id: signed.data.user.id };
	await setup.kit.adapters.project.initializeResource({
		tenantId: created.data.id,
		resourceId: PROJECT.id,
		owner,
		actor: owner,
		occurredAt: new Date(),
	});
	return {
		...setup,
		browser,
		client,
		aliceId: signed.data.user.id,
		acmeId: created.data.id,
		bobId: bobUser.id,
	};
}

type World = Awaited<ReturnType<typeof reactWorld>>;

interface Observed {
	ctx?: SharingContextValue;
	access?: ReturnType<typeof useSharingAccess>["state"];
	can?: ReturnType<typeof useCan>;
	mutations?: SharingMutations;
	scope?: ScopeState;
	hints: string[];
	activations: number;
	/** Every permission read the control started, settled or not. */
	reads: Promise<unknown>[];
	/** Every mutation the control submitted, settled or not. */
	submissions: Promise<unknown>[];
	mounts: number;
	unmounts: number;
}

function observer(): Observed {
	return { hints: [], activations: 0, reads: [], submissions: [], mounts: 0, unmounts: 0 };
}

function Probe({ seen, audit = false }: { readonly seen: Observed; readonly audit?: boolean }) {
	const ctx = useSharingContext();
	const access = useSharingAccess(PROJECT);
	const can = useCan(PROJECT, "update");
	const mutations = useSharingMutations(PROJECT);
	seen.ctx = ctx;
	seen.access = access.state;
	seen.can = can;
	seen.mutations = mutations;
	seen.hints.push(can.hint);
	useEffect(() => {
		seen.mounts += 1;
		return () => {
			seen.unmounts += 1;
		};
	}, [seen]);
	return (
		<div>
			<span data-testid="probe">
				{access.state.status}:{can.status}:{can.hint}
			</span>
			{audit ? <AuditLog resource={PROJECT} /> : null}
		</div>
	);
}

function ScopeProbe({ seen }: { readonly seen: Observed }) {
	seen.scope = useRolebookScope();
	return null;
}

interface MountOptions {
	readonly scopeContext?: string;
	readonly audit?: boolean;
	readonly strict?: boolean;
	readonly activity?: "visible" | "hidden";
	readonly intentStore?: IntentStore;
	readonly onInvitationIssued?: () => undefined;
	readonly env?: ReturnType<typeof environment>["env"];
	readonly freshForMs?: number;
}

/**
 * A control of the kit view: its click and activation-key handlers each start a real Sharing read
 * and submit a real mutation intent. `seen.activations` counts handler runs.
 */
function OperationControl({ seen }: { readonly seen: Observed }) {
	const ctx = useSharingContext();
	const mutations = useSharingMutations(PROJECT);
	const operate = () => {
		seen.activations += 1;
		seen.reads.push(ctx.client.permissions({ resource: PROJECT }).catch(() => undefined));
		seen.submissions.push(
			mutations
				.submit({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: "operation-control-target" },
					role: "viewer",
				})
				.catch(() => undefined),
		);
	};
	return (
		<button
			type="button"
			data-testid="operate"
			onClick={operate}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === " ") operate();
			}}
		>
			operate
		</button>
	);
}

function tree(world: World, seen: Observed, options: MountOptions) {
	const provider = (
		<RolebookSharingProvider
			authClient={world.client}
			intentStore={options.intentStore ?? createMemoryIntentStore()}
			actions={{ members: "manage_members", invitations: "manage_invitations", audit: "read" }}
			fallback={<span data-testid="fallback">loading</span>}
			signedOut={<span data-testid="signed-out">signed out</span>}
			noActiveOrganization={<span data-testid="no-org">no organization</span>}
			unavailable={(code) => <span data-testid="unavailable">{code}</span>}
			{...(options.scopeContext === undefined ? {} : { scopeContext: options.scopeContext })}
			{...(options.onInvitationIssued === undefined
				? {}
				: { onInvitationIssued: options.onInvitationIssued })}
			{...(options.freshForMs === undefined ? {} : { freshForMs: options.freshForMs })}
		>
			<ScopeProbe seen={seen} />
			<Probe seen={seen} audit={options.audit ?? false} />
			<OperationControl seen={seen} />
		</RolebookSharingProvider>
	);
	const scoped = (
		<ScopeEnvironmentContext.Provider value={options.env ?? {}}>
			{provider}
		</ScopeEnvironmentContext.Provider>
	);
	const wrapped =
		options.activity !== undefined && ACTIVITY !== undefined ? (
			<ACTIVITY mode={options.activity}>{scoped}</ACTIVITY>
		) : (
			scoped
		);
	return options.strict ? <StrictMode>{wrapped}</StrictMode> : wrapped;
}

async function mount(world: World, seen: Observed, options: MountOptions = {}) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	let root!: Root;
	await act(async () => {
		root = createRoot(container);
		root.render(tree(world, seen, options));
	});
	await settle();
	return {
		container,
		async render(next: MountOptions) {
			await act(async () => root.render(tree(world, seen, next)));
		},
		async unmount() {
			await act(async () => root.unmount());
			container.remove();
		},
	};
}

function sharingRequests(world: World, operation?: string) {
	return world.browser.requests.filter((request) =>
		request.url.includes(operation === undefined ? "/rolebook/v1/" : `/rolebook/v1/${operation}`),
	);
}

/** A compact description of a probe's observed state and the Sharing requests made so far. */
function describeObserved(world: World, seen: Observed): string {
	let access: string;
	try {
		access = JSON.stringify(seen.access) ?? "undefined";
	} catch {
		access = `{"status":${JSON.stringify(seen.access?.status)}} (unserializable)`;
	}
	if (access.length > 400) access = `${access.slice(0, 400)}…`;
	const operations: Record<string, number> = {};
	for (const request of sharingRequests(world)) {
		const path = new URL(request.url).pathname;
		const name = path.slice(path.indexOf("/rolebook/v1/") + "/rolebook/v1/".length);
		operations[name] = (operations[name] ?? 0) + 1;
	}
	return JSON.stringify({
		access,
		can: seen.can === undefined ? undefined : { status: seen.can.status, hint: seen.can.hint },
		scope: seen.scope?.status,
		mounts: seen.mounts,
		unmounts: seen.unmounts,
		hints: seen.hints.slice(-8),
		scopeReads: world.browser.count("/rolebook/scope"),
		sharingRequests: operations,
	});
}

/** One `IntentStore.update` call: the stored text of the intent before and after it. */
interface IntentWrite {
	readonly id: string;
	readonly before: string | null;
	readonly after: string | null;
}

/**
 * A mounted, settled view whose intent writes are recorded, with barriers instead of delays: the
 * test decides when a held `sharing.execute` response and a held scope read continue.
 */
async function controlledView() {
	const world = await reactWorld();
	const bus = channelBus();
	const seen = observer();
	const writes: IntentWrite[] = [];
	const store = createMemoryIntentStore();
	const intentStore: IntentStore = {
		durability: store.durability,
		update: (id, change) =>
			store.update(id, (before) => {
				const next = change(before);
				writes.push({ id, before, after: next === undefined ? before : next });
				return next;
			}),
		read: (id) => store.read(id),
		entries: () => store.entries(),
	};
	const view = await mount(world, seen, { env: environment(bus).env, intentStore });
	const sender = new bus.BroadcastChannel("rolebook.scope.v1");
	const wrapper = () => view.container.querySelector("[data-rolebook-scope]");
	const status = () => wrapper()?.getAttribute("data-rolebook-scope");
	const until = (condition: () => boolean, label: string) =>
		settleUntil(
			condition,
			() => `${status()} ${JSON.stringify(writes)} ${describeObserved(world, seen)}`,
			label,
		);
	const readsSettled = () => seen.access?.status === "fresh" && seen.can?.status === "ready";
	await until(readsSettled, "the first reads settle");
	const execute = deferred<undefined>();
	const scope = deferred<undefined>();
	world.browser.before(async (request) => {
		if (request.url.includes("sharing.execute")) await execute.promise;
		if (request.url.includes("/rolebook/scope")) await scope.promise;
	});
	const control = () => view.container.querySelector('[data-testid="operate"]') as HTMLElement;
	const executes = () => sharingRequests(world, "sharing.execute").length;
	return {
		world,
		seen,
		writes,
		wrapper,
		status,
		control,
		entries: () => store.entries(),
		executes,
		/** Click the ready control once and stop where its command waits for the held response. */
		async submitHeld() {
			await act(async () => control().click());
			await until(() => executes() === 1, "the first command is sent");
		},
		releaseExecute: () => execute.resolve(undefined),
		/** Every read and command the control started has settled, and so have the view's own reads. */
		async operationsSettled() {
			await act(async () => {
				await Promise.all([...seen.reads, ...seen.submissions]);
			});
			await until(readsSettled, "the reads after the operation settle");
		},
		/** Another page announces a scope change; the scope read it causes is held. */
		async verify() {
			await act(async () => sender.postMessage({ v: 1, type: "scope-changed" }));
			await until(() => status() === "verifying", "the view verifies");
		},
		async releaseScope() {
			await act(async () => scope.resolve(undefined));
			// A command that settled during verification can leave an access read to retry.
			// The permission hint may be ready while that read still uses the test database.
			await until(
				() => status() === "ready" && readsSettled(),
				"the view is ready again and its reads have settled",
			);
		},
		/** Click (element and dispatched mouse event), then Enter and Space, on the control. */
		async activate() {
			const earlier = seen.submissions.length;
			await act(async () => {
				const target = control();
				target.click();
				target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
				for (const key of ["Enter", " "])
					for (const type of ["keydown", "keyup"])
						target.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
			});
			// Handlers run during dispatch, so whatever they started is listed by now. Had one got past
			// the fence, its writes and requests would be complete before the caller counts them.
			await act(async () => {
				await Promise.all([...seen.reads, ...seen.submissions.slice(earlier)]);
			});
		},
		async close() {
			sender.close();
			await view.unmount();
		},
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

export function defineReactMatrix(cell: string, expectedMajor: number): void {
	describe(`React ${cell}`, () => {
		afterAll(cleanupAll);
		test("runs on the expected React", () => {
			expect(Number(React.version.split(".")[0])).toBe(expectedMajor);
		});

		test("V1: first mount reads describeAccessDetails, permissions and audit history; nothing is closed", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { audit: true });
			// The first mount reads the scope, then describeAccessDetails, permissions (the access store's
			// and useCan's) and audit history through the real server. Those reads are asynchronous:
			// wait for the required settled state and requests rather than assuming the fixed mount
			// settle suffices. `loading`, `unavailable` or a missing request never satisfy this.
			await settleUntil(
				() =>
					seen.scope?.status === "ready" &&
					seen.access?.status === "fresh" &&
					seen.can?.status === "ready" &&
					sharingRequests(world, "sharing.describeAccessDetails").length > 0 &&
					sharingRequests(world, "sharing.permissions").length > 0 &&
					sharingRequests(world, "sharing.auditHistory").length > 0,
				() => describeObserved(world, seen),
				"V1 first mount scope ready, access fresh, can ready and reads made",
			);
			expect(seen.scope?.status).toBe("ready");
			expect(seen.access?.status).toBe("fresh");
			expect(seen.can?.status).toBe("ready");
			expect(sharingRequests(world, "sharing.describeAccessDetails").length).toBeGreaterThan(0);
			expect(sharingRequests(world, "sharing.permissions").length).toBeGreaterThan(0);
			expect(sharingRequests(world, "sharing.auditHistory").length).toBeGreaterThan(0);
			expect(view.container.textContent).not.toContain("view closed");
			expect(view.container.querySelector('[data-rolebook-scope="ready"]')).not.toBeNull();
			await view.unmount();
		});

		test("audit reload and pagination wait for the Better Auth provider on Suspense reveal", async () => {
			const world = await reactWorld();
			const tenant = world.kit.sharing.forTenant({
				tenantId: world.acmeId,
				actor: { type: "user", id: world.aliceId },
			});
			const target = { resource: PROJECT, subject: { type: "user", id: world.bobId } };
			expect(
				await tenant.execute({
					...target,
					kind: "grantRole",
					role: "viewer",
					idempotencyKey: "audit-grant",
				}),
			).toMatchObject({ ok: true });

			const container = document.createElement("div");
			const root = createRoot(container);
			const intents = createMemoryIntentStore();
			const suspended = deferred<undefined>();
			const environment = {};
			type Log = ReturnType<typeof useAuditLog>;
			let latest: Log | undefined;
			let request: "reload" | "loadMore" | "owner reload" | undefined;
			function Child({ log }: { log: Log }) {
				React.useLayoutEffect(() => {
					if (request && request !== "owner reload") log[request]();
				}, []);
				return null;
			}
			function View() {
				const log = useAuditLog(PROJECT, 1);
				React.useLayoutEffect(() => {
					latest = log;
				});
				React.useLayoutEffect(() => {
					if (request === "owner reload") log.reload();
				}, []);
				return <Child log={log} />;
			}
			function Sibling({ hidden }: { hidden: boolean }) {
				if (hidden) throw suspended.promise;
				return null;
			}
			const render = (hidden: boolean) =>
				root.render(
					<React.Suspense fallback="waiting">
						<ScopeEnvironmentContext.Provider value={environment}>
							<RolebookSharingProvider authClient={world.client} intentStore={intents}>
								<View />
							</RolebookSharingProvider>
						</ScopeEnvironmentContext.Provider>
						<Sibling hidden={hidden} />
					</React.Suspense>,
				);
			const check = async (count: number, ...actions: string[]) => {
				const reads = () => sharingRequests(world, "sharing.auditHistory").length;
				await settleUntil(
					() =>
						latest?.state.status === "unavailable" ||
						(reads() === count &&
							latest?.state.status === "ready" &&
							!latest.state.loadingMore &&
							latest.state.events.length === actions.length &&
							latest.state.events[0]?.action === actions[0]),
					() => JSON.stringify({ reads: reads(), state: latest?.state }),
					"audit history after reveal",
				);
				expect(latest?.state).toMatchObject({
					status: "ready",
					events: actions.map((action) => ({ action })),
				});
				expect(reads()).toBe(count);
			};
			try {
				await act(async () => render(false));
				await check(1, "member.granted");
				await act(async () => render(true));
				expect(container.textContent).toContain("waiting");
				expect(
					await tenant.execute({
						...target,
						kind: "changeRole",
						role: "editor",
						idempotencyKey: "audit-change",
					}),
				).toMatchObject({ ok: true });
				request = "reload";
				await act(async () => flushSync(() => render(false)));
				await check(2, "member.role_changed");
				await act(async () => render(true));
				request = "loadMore";
				await act(async () => flushSync(() => render(false)));
				await check(3, "member.role_changed", "member.granted");
				await act(async () => render(true));
				request = "owner reload";
				await act(async () => flushSync(() => render(false)));
				await check(4, "member.role_changed");
			} finally {
				await act(async () => root.unmount());
			}
		});

		test("V2: Strict Mode setup/cleanup/setup leaves the committed view open and reading", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { strict: true, audit: true });
			let failed = false;
			let failure: unknown;
			try {
				// Strict Mode replays effects: mount, cleanup, mount.
				expect(seen.mounts).toBe(2);
				expect(seen.unmounts).toBe(1);
				// The committed view's reads are asynchronous: wait for the observable settled state
				// rather than assuming a fixed delay suffices. `loading`, `unavailable` or a missing
				// probe never satisfy this condition.
				await settleUntil(
					() => seen.access?.status === "fresh" && seen.can?.status === "ready",
					() => describeObserved(world, seen),
					"V2 committed view access fresh and can ready",
				);
				expect(seen.mounts).toBe(2);
				expect(seen.unmounts).toBe(1);
				expect(seen.access?.status).toBe("fresh");
				expect(seen.can?.status).toBe("ready");
				expect(sharingRequests(world, "sharing.auditHistory").length).toBeGreaterThan(0);
				const read = await seen.ctx?.client.permissions({ resource: PROJECT });
				expect(read).toBeDefined();
			} catch (error) {
				failed = true;
				failure = error;
			}
			let cleanupFailed = false;
			let cleanupFailure: unknown;
			try {
				await view.unmount();
			} catch (unmountError) {
				cleanupFailed = true;
				cleanupFailure = unmountError;
			}
			if (failed && cleanupFailed)
				throw new AggregateError(
					[failure, cleanupFailure],
					"V2 failed and its view then failed to unmount",
				);
			if (failed) throw failure;
			if (cleanupFailed) throw cleanupFailure;
		});

		test("C1: a context-only change remounts the kit view, clears its store and re-reads under the new key", async () => {
			const world = await reactWorld();
			const seen = observer();
			let listings = 0;
			const base = createMemoryIntentStore();
			const intentStore: IntentStore = {
				durability: base.durability,
				update: (id, change) => base.update(id, change),
				read: (id) => base.read(id),
				entries: () => {
					listings += 1;
					return base.entries();
				},
			};
			const view = await mount(world, seen, { scopeContext: "mfa:1", intentStore });
			await settleUntil(
				() =>
					seen.ctx !== undefined &&
					seen.ctx.access.get(scopeKey(seen.ctx.scope, PROJECT)).status === "fresh",
				() => describeObserved(world, seen),
				"C1 initial mfa:1 access fresh",
			);
			const oldCtx = seen.ctx as SharingContextValue;
			const oldKey = scopeKey(oldCtx.scope, PROJECT);
			const serverClient = seen.scope?.status === "ready" ? seen.scope.client : undefined;
			expect(oldCtx.access.get(oldKey).status).toBe("fresh");
			const scopeReads = world.browser.count("/rolebook/scope");
			const listingsBefore = listings;
			const permissionsBefore = sharingRequests(world, "sharing.permissions").length;
			await view.render({ scopeContext: "mfa:2", intentStore });
			await settleUntil(
				() =>
					seen.mounts === 2 &&
					seen.ctx !== undefined &&
					seen.ctx !== oldCtx &&
					seen.ctx.access.get(scopeKey(seen.ctx.scope, PROJECT)).status === "fresh",
				() => describeObserved(world, seen),
				"C1 remounted mfa:2 access fresh",
			);
			expect(seen.unmounts).toBe(1);
			expect(seen.mounts).toBe(2);
			expect(oldCtx.access.get(oldKey).status).toBe("loading");
			expect(seen.ctx).not.toBe(oldCtx);
			expect(seen.ctx?.scope.context).toBe("mfa:2");
			const newCtx = seen.ctx as SharingContextValue;
			expect(scopeKey(newCtx.scope, PROJECT)).not.toBe(oldKey);
			expect(newCtx.access.get(scopeKey(newCtx.scope, PROJECT)).status).toBe("fresh");
			expect(sharingRequests(world, "sharing.permissions").length).toBeGreaterThan(
				permissionsBefore,
			);
			expect(listings).toBeGreaterThan(listingsBefore);
			expect(world.browser.count("/rolebook/scope")).toBe(scopeReads);
			expect(seen.scope?.status === "ready" ? seen.scope.client : undefined).toBe(serverClient);
			await view.unmount();
		});

		test("a failed permission refresh clears the previous allow hint", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen);
			try {
				await settleUntil(
					() => seen.can?.status === "ready",
					() => describeObserved(world, seen),
					"initial permission read before failed refresh",
				);
				expect(seen.can?.hint).toBe("allowed");
				world.browser.intercept((request) =>
					request.url.endsWith("/sharing.permissions")
						? new Response("unavailable", { status: 503 })
						: undefined,
				);
				await act(async () => seen.can?.reload());
				await settleUntil(
					() => seen.can?.status === "unavailable",
					() => describeObserved(world, seen),
					"permission refresh failed",
				);
				expect(seen.can?.hint).toBe("no_hint");
			} finally {
				await view.unmount();
			}
		});

		test("C2: an old-context permissions answer held across a switch is never reported", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { scopeContext: "mfa:1" });
			await settleUntil(
				() => seen.can?.status === "ready",
				() => describeObserved(world, seen),
				"C2 initial permission read",
			);
			expect(seen.can?.hint).toBe("allowed");
			// Hold the old view's next permissions read and forge its answer as "not allowed".
			const release = deferred<undefined>();
			let held: RecordedRequest | undefined;
			world.browser.before(async (request) => {
				if (held === undefined && request.url.includes("sharing.permissions")) {
					held = request;
					await release.promise;
				}
			});
			let forged = 0;
			world.browser.intercept((request) => {
				// The new view's reads reach this interceptor before the held one.
				if (request !== held) return undefined;
				forged += 1;
				return new Response(
					JSON.stringify({
						ok: true,
						code: "EVALUATED",
						permissions: {
							resource: PROJECT,
							allowed: { update: false },
							decisions: { update: { allowed: false } },
							sharingRevision: "1",
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});
			await act(async () => seen.can?.reload());
			await settleUntil(
				() => held !== undefined,
				() => describeObserved(world, seen),
				"C2 old permission read held",
			);
			const hintsAtSwitch = seen.hints.length;
			await view.render({ scopeContext: "mfa:2" });
			world.browser.before(undefined);
			await settleUntil(
				() => seen.ctx?.scope.context === "mfa:2" && seen.can?.status === "ready",
				() => describeObserved(world, seen),
				"C2 new permission read ready before the old one completes",
			);
			await act(async () => release.resolve(undefined));
			await settleUntil(
				() => forged === 1,
				() => describeObserved(world, seen),
				"C2 old permission response released",
			);
			world.browser.intercept(undefined);
			expect(forged).toBe(1);
			expect(seen.hints.slice(hintsAtSwitch)).not.toContain("not_allowed");
			expect(seen.ctx?.scope.context).toBe("mfa:2");
			expect(seen.can?.status).toBe("ready");
			expect(seen.can?.hint).toBe("allowed");
			await view.unmount();
		});

		test("C3/V4: a context switch during issueInvitation and grantRole fences the old view's outcome and token", async () => {
			const world = await reactWorld();
			const seen = observer();
			let delivered = 0;
			const onInvitationIssued = () => {
				delivered += 1;
				return undefined;
			};
			const view = await mount(world, seen, { scopeContext: "mfa:1", onInvitationIssued });
			const release = deferred<undefined>();
			world.browser.before(async (request) => {
				if (request.url.includes("sharing.execute")) await release.promise;
			});
			const oldMutations = seen.mutations as SharingMutations;
			let invitation!: Promise<SharingMutationOutcome>;
			let grant!: Promise<SharingMutationOutcome>;
			await act(async () => {
				invitation = oldMutations.submit({
					kind: "issueInvitation",
					resource: PROJECT,
					recipient: { type: "subject", subject: { type: "user", id: world.bobId } },
					role: "viewer",
					expiresAt: new Date(Date.now() + 86_400_000),
				});
				grant = oldMutations.submit({
					kind: "grantRole",
					resource: PROJECT,
					subject: { type: "user", id: world.bobId },
					role: "editor",
				});
			});
			// A write that is not sent yet never is, so only one the server holds can still be late.
			await settleUntil(
				() => sharingRequests(world, "sharing.execute").length === 2,
				() => describeObserved(world, seen),
				"both commands are sent",
			);
			await view.render({ scopeContext: "mfa:2", onInvitationIssued });
			await settle();
			release.resolve(undefined);
			world.browser.before(undefined);
			const [invited, granted] = await Promise.all([invitation, grant]);
			await settle();
			expect(delivered).toBe(0);
			expect(invited.status).toBe("applied");
			if (invited.status === "applied") expect(invited.invitation?.delivery).toBe("failed");
			expect(granted.status).toBe("applied");
			// The new view shows no outcome from the old one.
			expect(seen.mutations?.outcome).toBeUndefined();
			expect(view.container.textContent).not.toContain("invitation");
			await view.unmount();
		});

		test("V4: a late invitation after the whole provider unmounts is not delivered", async () => {
			const world = await reactWorld();
			const seen = observer();
			let delivered = 0;
			const view = await mount(world, seen, {
				onInvitationIssued: () => {
					delivered += 1;
					return undefined;
				},
			});
			const release = deferred<undefined>();
			world.browser.before(async (request) => {
				if (request.url.includes("sharing.execute")) await release.promise;
			});
			let invitation!: Promise<SharingMutationOutcome>;
			await act(async () => {
				invitation = (seen.mutations as SharingMutations).submit({
					kind: "issueInvitation",
					resource: PROJECT,
					recipient: { type: "subject", subject: { type: "user", id: world.bobId } },
					role: "viewer",
					expiresAt: new Date(Date.now() + 86_400_000),
				});
			});
			// A write that is not sent yet never is, so only one the server holds can still be late.
			await settleUntil(
				() => sharingRequests(world, "sharing.execute").length === 1,
				() => describeObserved(world, seen),
				"the invitation is sent",
			);
			await view.unmount();
			release.resolve(undefined);
			world.browser.before(undefined);
			const outcome = await invitation;
			expect(delivered).toBe(0);
			expect(outcome.status).toBe("applied");
			if (outcome.status === "applied") expect(outcome.invitation?.delivery).toBe("failed");
		});

		test("the provider falls back to inherited access on the Better Auth router's empty 404", async () => {
			const world = await reactWorld();
			const missing = await world.auth.handler(
				new Request(`${BASE}/rolebook/v1/sharing.unregisteredDescription`, { method: "POST" }),
			);
			expect(missing.status).toBe(404);
			expect(await missing.clone().text()).toBe("");
			world.browser.intercept((request) =>
				request.url.endsWith("/sharing.describeAccessDetails") ? missing.clone() : undefined,
			);
			const seen = observer();
			const view = await mount(world, seen);
			try {
				await settleUntil(
					() => seen.access?.status === "fresh",
					() => describeObserved(world, seen),
					"the older inherited description loads through the scoped provider",
				);
				const reads = sharingRequests(world).map((request) =>
					new URL(request.url).pathname.split("/").pop(),
				);
				expect(reads).toContain("sharing.describeAccessDetails");
				expect(reads).toContain("sharing.describeInheritedAccess");
				expect(reads).not.toContain("sharing.describeAccess");
			} finally {
				await view.unmount();
			}
		});

		test("V3: after a context remount, old-store invalidation and old-instance reads reject before fetch", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { scopeContext: "mfa:1" });
			const oldCtx = seen.ctx as SharingContextValue;
			await view.render({ scopeContext: "mfa:2" });
			await settle();
			const before = sharingRequests(world).length;
			const invalidated = await oldCtx.access.invalidate(oldCtx.scope, PROJECT);
			expect(invalidated.status === "unavailable" || invalidated.status === "loading").toBe(true);
			expect(viewClosed(await rejectionOf(oldCtx.client.permissions({ resource: PROJECT })))).toBe(
				true,
			);
			expect(
				viewClosed(await rejectionOf(oldCtx.client.describeAccess({ resource: PROJECT }))),
			).toBe(true);
			for (const method of ["describeAccessDetails", "describeInheritedAccess"] as const) {
				const read = oldCtx.client[method];
				if (!read) throw new Error(`expected the first-party client to offer ${method}`);
				expect(viewClosed(await rejectionOf(read.call(oldCtx.client, { resource: PROJECT })))).toBe(
					true,
				);
			}
			expect(
				viewClosed(await rejectionOf(oldCtx.client.auditHistory({ resource: PROJECT, limit: 5 }))),
			).toBe(true);
			expect(sharingRequests(world).length).toBe(before);
			await view.unmount();
		});

		test("V3: after the whole provider unmounts, old timers, scheduled reads and onChanged make zero fetches", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { freshForMs: 40 });
			const oldCtx = seen.ctx as SharingContextValue;
			const scheduled = deferred<unknown>();
			setTimeout(() => {
				oldCtx.client.describeAccess({ resource: PROJECT }).then(
					() => scheduled.resolve("resolved"),
					(error: unknown) => scheduled.resolve(error),
				);
			}, 20);
			await view.unmount();
			const before = sharingRequests(world).length;
			await new Promise((resolve) => setTimeout(resolve, 120));
			expect(viewClosed(await scheduled.promise)).toBe(true);
			const invalidated = await oldCtx.access.invalidate(oldCtx.scope, PROJECT);
			expect(invalidated.status === "unavailable" || invalidated.status === "loading").toBe(true);
			expect(sharingRequests(world).length).toBe(before);
		});

		test("C4: authority headers are actor and tenant only, whatever the context; no context is sent", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { scopeContext: "impersonation:support-7" });
			await view.render({ scopeContext: "mfa:step-up" });
			await settle();
			const requests = sharingRequests(world);
			expect(requests.length).toBeGreaterThan(0);
			for (const request of requests) {
				expect(request.headers.get("x-rolebook-actor")).toBe(world.aliceId);
				expect(request.headers.get("x-rolebook-tenant")).toBe(world.acmeId);
				const everything = `${[...request.headers].join("\n")}\n${request.body}\n${request.url}`;
				expect(everything).not.toContain("impersonation");
				expect(everything).not.toContain("mfa:");
			}
			for (const request of world.browser.requests.filter((r) =>
				r.url.includes("/rolebook/scope"),
			)) {
				expect(`${[...request.headers].join("\n")}${request.url}`).not.toContain("mfa:");
			}
			await view.unmount();
		});

		test("C5: an invalid context renders unavailable and reads nothing", async () => {
			const world = await reactWorld();
			const seen = observer();
			const view = await mount(world, seen, { scopeContext: "" });
			expect(view.container.querySelector('[data-testid="unavailable"]')?.textContent).toBe(
				"INVALID_SCOPE_CONTEXT",
			);
			expect(sharingRequests(world).length).toBe(0);
			expect(seen.mounts).toBe(0);
			await view.render({ scopeContext: "x".repeat(513) });
			await settle();
			expect(sharingRequests(world).length).toBe(0);
			await view.unmount();
		});

		test("(a) two pages: an organization switch on one page hides, re-reads and remounts the other", async () => {
			const world = await reactWorld();
			const second = await world.client.organization.create({ name: "Bobco", slug: "bobco" });
			if (second.error) throw new Error(JSON.stringify(second.error));
			await world.client.organization.setActive({ organizationId: world.acmeId });
			const bus = channelBus();
			const pageOne = environment(bus);
			const pageTwo = environment(bus);
			const seenOne = observer();
			const seenTwo = observer();
			const one = await mount(world, seenOne, { env: pageOne.env });
			const two = await mount(world, seenTwo, { env: pageTwo.env });
			expect(seenTwo.scope?.status === "ready" && seenTwo.scope.server.tenant).toBe(world.acmeId);
			// Page one switches through its auth client: its listener re-reads, then posts to page two.
			await act(async () => {
				await world.client.organization.setActive({ organizationId: second.data.id });
			});
			await settle();
			expect(seenOne.scope?.status === "ready" && seenOne.scope.server.tenant).toBe(second.data.id);
			expect(seenTwo.scope?.status === "ready" && seenTwo.scope.server.tenant).toBe(second.data.id);
			expect(seenTwo.mounts).toBe(2);
			expect(seenTwo.unmounts).toBe(1);
			await one.unmount();
			await two.unmount();
		});

		test("(a) while verifying, old controls cannot start an operation by click or keyboard; the ready view can", async () => {
			const view = await controlledView();
			const { world, seen, writes } = view;
			// The control works while ready: one activation sends a read and a command, and records an intent.
			const permissions = sharingRequests(world, "sharing.permissions").length;
			await view.submitHeld();
			expect(seen.activations).toBe(1);
			expect(sharingRequests(world, "sharing.permissions").length).toBeGreaterThan(permissions);
			expect(writes.length).toBe(1);
			// A command writes its intent twice: once when it starts and once, to remove it, when it
			// settles. Let both happen before the counts below are taken (see the next test).
			view.releaseExecute();
			await view.operationsSettled();
			expect(writes.length).toBe(2);
			expect(await view.entries()).toEqual([]);
			await view.verify();
			expect(view.wrapper()?.hasAttribute("hidden")).toBe(true);
			expect(view.wrapper()?.getAttribute("aria-busy")).toBe("true");
			expect(view.wrapper()?.contains(view.control())).toBe(true);
			const requests = sharingRequests(world).length;
			await view.activate();
			expect(view.status()).toBe("verifying");
			expect(seen.activations).toBe(1);
			expect(seen.submissions.length).toBe(1);
			expect(sharingRequests(world).length).toBe(requests);
			expect(writes.length).toBe(2);
			expect(await view.entries()).toEqual([]);
			// Release: the replacement ready view's control works normally again.
			await view.releaseScope();
			expect(view.wrapper()?.hasAttribute("hidden")).toBe(false);
			await act(async () => {
				view
					.control()
					.dispatchEvent(
						new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
					);
			});
			await view.operationsSettled();
			expect(seen.activations).toBe(2);
			expect(view.executes()).toBe(2);
			// Only the two permitted commands ever wrote: each recorded its intent and removed it.
			expect(writes.map((write) => write.after === null)).toEqual([false, true, false, true]);
			expect(await view.entries()).toEqual([]);
			await view.close();
		});

		test("(a) a command sent before verification still removes its own intent while verifying; the old controls write nothing", async () => {
			const view = await controlledView();
			const { world, seen, writes } = view;
			// Enter `verifying` with the first command still waiting for its response. A write count taken
			// here is 1, and it grows to 2 without any activation: a test that expects an unchanged count
			// must first wait for the command to settle.
			await view.submitHeld();
			await act(async () => {
				await Promise.all(seen.reads);
			});
			await view.verify();
			const requests = sharingRequests(world).length;
			const pending = writes[0]?.after as string;
			expect(writes).toEqual([{ id: expect.any(String), before: null, after: pending }]);
			expect(JSON.parse(pending).status).toBe("pending");
			// With the response held, the only possible writer is the verifying view. It writes nothing.
			await view.activate();
			expect(seen.activations).toBe(1);
			expect(writes.length).toBe(1);
			expect(await view.entries()).toEqual([[writes[0]?.id as string, pending]]);
			// The response alone causes the second write, which removes exactly that pending record.
			view.releaseExecute();
			await act(async () => {
				await Promise.all(seen.submissions);
			});
			expect(view.status()).toBe("verifying");
			expect(writes.slice(1)).toEqual([
				{ id: writes[0]?.id as string, before: pending, after: null },
			]);
			expect(await view.entries()).toEqual([]);
			expect(seen.activations).toBe(1);
			expect(seen.submissions.length).toBe(1);
			expect(sharingRequests(world).length).toBe(requests);
			await view.releaseScope();
			expect(seen.access?.status).toBe("fresh");
			expect(writes.length).toBe(2);
			await view.close();
		});

		test("(b, c, d) no channel: focus and visibility re-read; a stale-header 401 re-reads; sign-out is terminal", async () => {
			const world = await reactWorld();
			const page = environment();
			const seen = observer();
			const view = await mount(world, seen, { env: page.env });
			const scopeReads = () => world.browser.count("/rolebook/scope");
			const reads = scopeReads();
			await act(async () => page.window.dispatch("focus"));
			await settle();
			expect(scopeReads()).toBe(reads + 1);
			await act(async () => page.document.dispatch("visibilitychange"));
			await settle();
			expect(scopeReads()).toBe(reads + 2);
			// An external switch (no channel, not through this client's listener): sessions change on the
			// server only. The next Sharing call carries stale headers and is refused with 401.
			const outside = new Agent(world.auth.handler);
			for (const [name, value] of world.browser.cookies) outside.cookies.set(name, value);
			const created = await outside.json("/organization/create", {
				body: { name: "Outside", slug: "outside" },
			});
			expect(created.status).toBe(200);
			const before = scopeReads();
			const refused = await act(async () =>
				rejectionOf((seen.ctx as SharingContextValue).client.permissions({ resource: PROJECT })),
			);
			expect((refused as { status?: number }).status).toBe(401);
			await settle();
			expect(scopeReads()).toBe(before + 1);
			expect(seen.scope?.status === "ready" && seen.scope.server.tenant).toBe(created.body.id);
			// Sign-out through this client: terminal, no automatic retry; focus reads again.
			await act(async () => {
				await world.client.signOut();
			});
			await settle();
			// The terminal state unmounts the kit (and the probes inside it): read it from the DOM.
			expect(view.container.querySelector('[data-testid="signed-out"]')).not.toBeNull();
			expect(view.container.querySelector("[data-rolebook-scope]")).toBeNull();
			const terminal = scopeReads();
			await wait(60);
			expect(scopeReads()).toBe(terminal);
			await act(async () => page.window.dispatch("focus"));
			await settle();
			expect(scopeReads()).toBe(terminal + 1);
			await view.unmount();
		});

		test("(e) a session without an active organization renders its terminal state", async () => {
			const world = await reactWorld();
			await world.client.organization.setActive({ organizationId: null });
			const seen = observer();
			const view = await mount(world, seen);
			expect(view.container.querySelector('[data-testid="no-org"]')).not.toBeNull();
			expect(sharingRequests(world).length).toBe(0);
			await view.unmount();
		});

		test("(i) server rendering touches no browser global and reads nothing; hydration matches", async () => {
			let reads = 0;
			const actions = {
				fetchScope: async () => {
					reads += 1;
					return { kind: "signed_out" } as const;
				},
				sharingClientFor: () => {
					throw new Error("not on the server");
				},
				register: () => () => {},
			};
			const names = [
				"window",
				"document",
				"localStorage",
				"sessionStorage",
				"BroadcastChannel",
				"fetch",
			];
			const saved = names.map(
				(name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
			);
			const touched: string[] = [];
			for (const name of names)
				Object.defineProperty(globalThis, name, {
					configurable: true,
					get() {
						touched.push(name);
						throw new Error(`${name} touched during server render`);
					},
				});
			let html: string;
			try {
				html = renderToString(
					<RolebookSharingProvider
						authClient={{ rolebook: actions }}
						fallback={<span data-testid="fallback">loading</span>}
					>
						<span>never</span>
					</RolebookSharingProvider>,
				);
			} finally {
				for (const [name, descriptor] of saved)
					if (descriptor) Object.defineProperty(globalThis, name, descriptor);
					else delete (globalThis as Record<string, unknown>)[name];
			}
			expect(touched).toEqual([]);
			expect(reads).toBe(0);
			expect(html).toContain("loading");
			expect(html).not.toContain("never");
			const container = document.createElement("div");
			container.innerHTML = html;
			document.body.appendChild(container);
			const errors: unknown[] = [];
			const originalError = console.error;
			console.error = (...args: unknown[]) => errors.push(args);
			let root!: Root;
			try {
				await act(async () => {
					root = hydrateRoot(
						container,
						<ScopeEnvironmentContext.Provider value={{}}>
							<RolebookSharingProvider
								authClient={{ rolebook: actions }}
								fallback={<span data-testid="fallback">loading</span>}
								signedOut={<span>signed out</span>}
							>
								<span>never</span>
							</RolebookSharingProvider>
						</ScopeEnvironmentContext.Provider>,
					);
				});
				await settle();
			} finally {
				console.error = originalError;
			}
			expect(errors).toEqual([]);
			expect(reads).toBe(1);
			expect(container.textContent).toBe("signed out");
			await act(async () => root.unmount());
			container.remove();
		});

		test.if(ACTIVITY !== undefined)(
			"V5: an Offscreen-hidden view rejects timer reads with zero fetches and re-reads fresh when shown",
			async () => {
				const world = await reactWorld();
				const seen = observer();
				const view = await mount(world, seen, { activity: "visible" });
				await settleUntil(
					() => seen.access?.status === "fresh",
					() => describeObserved(world, seen),
					"V5 initial visible access",
				);
				const ctx = seen.ctx as SharingContextValue;
				expect(seen.access?.status).toBe("fresh");
				await view.render({ activity: "hidden" });
				await settle();
				const before = sharingRequests(world).length;
				const hiddenRead = await rejectionOf(ctx.client.permissions({ resource: PROJECT }));
				expect(viewClosed(hiddenRead)).toBe(true);
				expect(sharingRequests(world).length).toBe(before);
				await view.render({ activity: "visible" });
				await settleUntil(
					() => sharingRequests(world).length > before && seen.access?.status === "fresh",
					() => describeObserved(world, seen),
					"V5 access reloaded after showing the view",
				);
				expect(sharingRequests(world).length).toBeGreaterThan(before);
				expect(seen.access?.status).toBe("fresh");
				await view.unmount();
			},
		);
	});
}
