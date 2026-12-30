/**
 * `useCan` hooks on one resource share a permissions read that is still in flight. Defined once and
 * run on React 19 (`tests/use-can-sharing.test.tsx`) and React 18 (`react18-cell/`). The provider,
 * controller and access store are real; the Sharing client is scripted, so a test decides when each
 * `client.permissions` call is answered and counts every call.
 */
import { describe, expect, test } from "bun:test";
import {
	createMemoryIntentStore,
	type SharingContextValue,
	type SharingKitClient,
	useSharingAccess,
	useSharingContext,
	useSharingMutations,
} from "@rolebook/react";
import * as React from "react";
import { createRoot } from "react-dom/client";
import type { ScopeState } from "../src/client/controller.js";
import type {
	RolebookActions,
	RolebookSharingClient,
	ServerScope,
} from "../src/client/transport.js";
import { ScopeEnvironmentContext } from "../src/react/environment.js";
import { RolebookSharingProvider, useCan } from "../src/react/index.js";
import {
	type ProviderWrites,
	readPermissions,
	sharePermissionReads,
} from "../src/react/shared-permissions.js";
import { type Deferred, deferred, ready, SCOPE_A, SCOPE_B } from "./fakes.js";

const { act } = React;
const P1 = { type: "project", id: "p1" } as const;
const P2 = { type: "project", id: "p2" } as const;
type Resource = { readonly type: string; readonly id: string };
type Allowed = Readonly<Record<string, boolean>>;

/** One `client.permissions` call, answered by the test. */
interface Call {
	readonly scope: ServerScope;
	readonly resource: Resource;
	allow(allowed: Allowed): Promise<void>;
	fail(code: string): Promise<void>;
}

function world() {
	let scope: ServerScope = SCOPE_A;
	let inspectionDenied = false;
	const calls: Call[] = [];
	const executions: Deferred<unknown>[] = [];
	const controllers = new Set<{ localChange(): void }>();
	let verification: Deferred<ReturnType<typeof ready>> | undefined;
	let whileSending: (() => void) | undefined;
	const rolebook: RolebookActions = {
		fetchScope: () => verification?.promise ?? Promise.resolve(ready(scope)),
		sharingClientFor: (server) =>
			({
				permissions({ resource }: { readonly resource: Resource }) {
					const answer = deferred<unknown>();
					calls.push({
						scope: server,
						resource,
						allow: (allowed) =>
							act(async () =>
								answer.resolve({
									ok: true,
									code: "EVALUATED",
									permissions: {
										resource,
										allowed,
										decisions: Object.fromEntries(
											Object.entries(allowed).map(([action, value]) => [
												action,
												{ allowed: value },
											]),
										),
										sharingRevision: "1",
									},
								}),
							),
						fail: (code) =>
							act(async () => answer.reject(Object.assign(new Error(code), { status: 0, code }))),
					});
					const callback = whileSending;
					whileSending = undefined;
					callback?.();
					return answer.promise;
				},
				async describeAccess({ resource }: { readonly resource: Resource }) {
					if (inspectionDenied) return { ok: false, code: "NOT_FOUND_OR_DENIED" };
					return {
						ok: true,
						code: "DESCRIBED",
						access: { resource, sharingRevision: "1", members: [], invitations: [] },
					};
				},
				execute() {
					const answer = deferred<unknown>();
					executions.push(answer);
					return answer.promise;
				},
			}) as unknown as RolebookSharingClient,
		register(controller) {
			controllers.add(controller);
			return () => controllers.delete(controller);
		},
	};
	return {
		client: { rolebook },
		calls,
		executions,
		denyInspection() {
			inspectionDenied = true;
		},
		/** Runs `callback` once, synchronously inside the next `client.permissions` call. */
		duringNextRead(callback: () => void) {
			whileSending = callback;
		},
		async verify() {
			const held = deferred<ReturnType<typeof ready>>();
			verification = held;
			await act(async () => {
				for (const controller of controllers) controller.localChange();
			});
			return (next = scope) =>
				act(async () => {
					verification = undefined;
					scope = next;
					held.resolve(ready(next));
				});
		},
		/** The session changed (or may have): the provider reads the scope again. */
		async refresh(next: ServerScope = scope) {
			scope = next;
			await act(async () => {
				for (const controller of controllers) controller.localChange();
			});
		},
	};
}

type World = ReturnType<typeof world>;

interface Hook {
	readonly name: string;
	readonly resource?: Resource;
	readonly action?: string;
	readonly freshForMs?: number;
}

function hooks(...names: string[]): Hook[] {
	return names.map((name) => ({ name }));
}

interface View {
	readonly hooks: readonly Hook[];
	readonly scopeContext?: string;
	/** Also mount a reader of the access store, before the hooks. */
	readonly access?: boolean;
	readonly freshForMs?: number;
	readonly mutations?: boolean;
	readonly client?: World["client"];
	readonly strict?: boolean;
	readonly hidden?: boolean;
}

async function mount(first: World, initial: View) {
	const results = new Map<string, ReturnType<typeof useCan>>();
	/** Every hint a hook rendered, in order. */
	const shown: string[] = [];
	let ctx: SharingContextValue | undefined;
	let access: ReturnType<typeof useSharingAccess> | undefined;
	let mutations!: ReturnType<typeof useSharingMutations>;
	function Control({ hook }: { readonly hook: Hook }) {
		const can = useCan(
			hook.resource ?? P1,
			hook.action ?? "update",
			hook.freshForMs === undefined ? {} : { freshForMs: hook.freshForMs },
		);
		results.set(hook.name, can);
		shown.push(`${hook.name}:${can.hint}`);
		return null;
	}
	function Context() {
		ctx = useSharingContext();
		return null;
	}
	function Access() {
		access = useSharingAccess(P1);
		return null;
	}
	function Mutations() {
		mutations = useSharingMutations(P1);
		return null;
	}
	const intentStore = createMemoryIntentStore();
	const environment = {};
	const root = createRoot(document.createElement("div"));
	const suspended = deferred<undefined>();
	function Sibling({ hidden }: { hidden: boolean }) {
		if (hidden) throw suspended.promise;
		return null;
	}
	const render = (view: View) => {
		const Mode = view.strict ? React.StrictMode : React.Fragment;
		return act(async () =>
			root.render(
				<Mode>
					<React.Suspense fallback="waiting">
						<ScopeEnvironmentContext.Provider value={environment}>
							<RolebookSharingProvider
								authClient={view.client ?? first.client}
								intentStore={intentStore}
								{...(view.freshForMs === undefined ? {} : { freshForMs: view.freshForMs })}
								{...(view.scopeContext === undefined ? {} : { scopeContext: view.scopeContext })}
							>
								<Context />
								{view.access ? <Access /> : null}
								{view.mutations ? <Mutations /> : null}
								{view.hooks.map((hook) => (
									<Control key={hook.name} hook={hook} />
								))}
							</RolebookSharingProvider>
						</ScopeEnvironmentContext.Provider>
						<Sibling hidden={view.hidden === true} />
					</React.Suspense>
				</Mode>,
			),
		);
	};
	await render(initial);
	return {
		render,
		shown,
		hint: (name: string) => results.get(name)?.hint,
		result: (name: string) => results.get(name) as ReturnType<typeof useCan>,
		ctx: () => ctx as SharingContextValue,
		accessStatus: () => access?.state.status,
		reloadAccess: () => access?.reload(),
		mutations: () => mutations,
		unmount: () => act(async () => root.unmount()),
	};
}

export function defineUseCanSharingMatrix(cell: string, expectedMajor: number): void {
	describe(`useCan shared reads, React ${cell}`, () => {
		test("three hooks on one resource make one client.permissions call, each with its own answer", async () => {
			expect(Number(React.version.split(".")[0])).toBe(expectedMajor);
			const server = world();
			const view = await mount(server, {
				hooks: [
					{ name: "read", action: "read" },
					{ name: "update", action: "update" },
					{ name: "remove", action: "remove" },
				],
			});
			expect(server.calls.length).toBe(1);
			await server.calls[0]?.allow({ read: true, update: false });
			expect(["read", "update", "remove"].map(view.hint)).toEqual([
				"allowed",
				"not_allowed",
				"no_hint",
			]);
			await view.unmount();
		});

		test("25 rows with three buttons make 25 calls, one per resource", async () => {
			const server = world();
			const view = await mount(server, {
				hooks: Array.from({ length: 75 }, (_, index) => ({
					name: `h${index}`,
					resource: { type: "project", id: `row${Math.floor(index / 3)}` },
					action: ["read", "update", "remove"][index % 3] as string,
				})),
			});
			expect(server.calls.length).toBe(25);
			expect(new Set(server.calls.map((call) => call.resource.id)).size).toBe(25);
			await view.unmount();
		});

		test("a finished answer is not reused: a later hook reads again", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a", "b") });
			await server.calls[0]?.allow({ update: true });
			const before = server.calls.length;
			await view.render({ hooks: hooks("a", "b", "late") });
			expect(view.hint("late")).toBe("no_hint");
			expect(server.calls.length).toBe(before + 1);
			await server.calls.at(-1)?.allow({ update: false });
			expect(view.hint("late")).toBe("not_allowed");
			expect(view.hint("a")).toBe("allowed");
			await view.unmount();
		});

		for (const kind of ["grantRole", "revokeMember"] as const)
			test(`${kind}: the hooks share one read started after it, never the one from before`, async () => {
				const server = world();
				const view = await mount(server, { access: true, hooks: hooks("a", "b", "c") });
				// The access store's own read, then the hooks'.
				const [store, old] = server.calls;
				await store?.allow({ update: true });
				expect(view.accessStatus()).toBe("fresh");
				const before = server.calls.length;
				const subject = { type: "user", id: "bob" };
				const { runner, scope } = view.ctx();
				let outcome!: ReturnType<typeof runner.submit>;
				await act(async () => {
					outcome = runner.submit(
						scope,
						kind === "grantRole"
							? { kind, resource: P1, subject, role: "viewer" }
							: { kind, resource: P1, subject },
					);
					while (server.executions.length === 0)
						await new Promise((resolve) => setTimeout(resolve, 1));
				});
				await act(async () => {
					server.executions[0]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
					expect((await outcome).status).toBe("applied");
				});
				// One read for the three hooks and one of the access store.
				expect(server.calls.length).toBe(before + 2);
				const fresh = server.calls[before];
				await view.render({ access: true, hooks: hooks("a", "b", "c", "late") });
				await old?.allow({ update: true });
				for (const name of ["a", "b", "c", "late"]) expect(view.hint(name)).toBe("no_hint");
				await fresh?.allow({ update: false });
				for (const name of ["a", "b", "c"]) expect(view.hint(name)).toBe("not_allowed");
				expect(view.shown.some((entry) => entry.endsWith(":allowed"))).toBe(false);
				await view.unmount();
			});

		test("client.execute: neither a read from before it nor one from while it ran is joined after it", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("before") });
			expect(server.calls.length).toBe(1);
			const done = view.ctx().client.execute({} as never);
			// The server may apply the change at any moment while the command runs.
			await view.render({ hooks: hooks("before", "during") });
			expect(server.calls.length).toBe(2);
			await view.render({ hooks: hooks("before", "during", "during2") });
			expect(server.calls.length).toBe(3);
			await act(async () => {
				server.executions[0]?.reject(new Error("connection dropped"));
				await done.catch(() => undefined);
			});
			await view.render({ hooks: hooks("before", "during", "during2", "after") });
			expect(server.calls.length).toBe(4);
			await view.render({ hooks: hooks("before", "during", "during2", "after", "after2") });
			expect(server.calls.length).toBe(4);
			await server.calls[3]?.allow({ update: false });
			expect(view.hint("after")).toBe("not_allowed");
			expect(view.hint("after2")).toBe("not_allowed");
			expect(view.hint("before")).toBe("no_hint");
			await view.unmount();
		});

		test("a write that outlives its view: a read the next view started while it ran is not joined after it", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a"), scopeContext: "mfa:1" });
			const done = view.ctx().client.execute({} as never);
			await view.render({ hooks: hooks("a"), scopeContext: "mfa:2" });
			expect(server.calls.length).toBe(2);
			await act(async () => {
				server.executions[0]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
				await done;
			});
			await view.render({ hooks: hooks("a", "late"), scopeContext: "mfa:2" });
			expect(server.calls.length).toBe(3);
			await server.calls[1]?.allow({ update: true });
			expect(view.hint("late")).toBe("no_hint");
			await server.calls[2]?.allow({ update: false });
			expect(view.hint("late")).toBe("not_allowed");
			await view.unmount();
		});

		test("a write that starts and ends with no read during it ends sharing of every older read", async () => {
			const server = world();
			const old: Hook[] = [
				{ name: "one", resource: P1 },
				{ name: "two", resource: P2 },
			];
			const view = await mount(server, { hooks: old });
			expect(server.calls.length).toBe(2);
			await act(async () => {
				const done = view.ctx().client.execute({} as never);
				server.executions[0]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
				await done;
			});
			expect(server.calls.length).toBe(2);
			await view.render({
				hooks: [...old, { name: "late1", resource: P1 }, { name: "late2", resource: P2 }],
			});
			expect(server.calls.map((call) => call.resource.id)).toEqual(["p1", "p2", "p1", "p2"]);
			await server.calls[0]?.allow({ update: true });
			await server.calls[1]?.allow({ update: true });
			await server.calls[2]?.allow({ update: false });
			await server.calls[3]?.allow({ update: false });
			for (const name of ["late1", "late2"]) {
				expect(view.hint(name)).toBe("not_allowed");
				expect(view.shown).not.toContain(`${name}:allowed`);
			}
			await view.unmount();
		});

		test("two overlapping writes: nothing is shared until the second one has settled too", async () => {
			const server = world();
			const view = await mount(server, { hooks: [] });
			const first = view.ctx().client.execute({} as never);
			const second = view.ctx().client.execute({} as never);
			await act(async () => {
				server.executions[0]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
				await first;
			});
			await view.render({ hooks: hooks("a", "b") });
			expect(server.calls.length).toBe(2);
			await act(async () => {
				server.executions[1]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "3" });
				await second;
			});
			await view.render({ hooks: hooks("a", "b", "c", "d") });
			expect(server.calls.length).toBe(3);
			await server.calls[2]?.allow({ update: false });
			expect([view.hint("c"), view.hint("d")]).toEqual(["not_allowed", "not_allowed"]);
			await view.unmount();
		});

		test("an announced invalidation: the hooks share one new read and never join the older", async () => {
			const server = world();
			const view = await mount(server, { access: true, hooks: hooks("a", "b", "c") });
			const [store, old] = server.calls;
			await store?.allow({ update: true });
			const before = server.calls.length;
			await act(async () => {
				void view.ctx().access.invalidate(view.ctx().scope, P1);
			});
			// One read for the three hooks and one of the access store.
			expect(server.calls.length).toBe(before + 2);
			await old?.allow({ update: true });
			await server.calls[before]?.allow({ update: false });
			for (const name of ["a", "b", "c"]) expect(view.hint(name)).toBe("not_allowed");
			expect(view.shown.some((entry) => entry.endsWith(":allowed"))).toBe(false);
			await view.unmount();
		});

		test("Strict Mode closes and reopens the view: the reopened view does not join the closed one's read", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a", "b", "c"), strict: true });
			expect(server.calls.length).toBe(2);
			await server.calls[0]?.allow({ update: true });
			expect(view.hint("a")).toBe("no_hint");
			await server.calls[1]?.allow({ update: false });
			for (const name of ["a", "b", "c"]) expect(view.hint(name)).toBe("not_allowed");
			await view.unmount();
		});

		for (const [access, hidden] of [
			[false, false],
			[true, false],
			[false, true],
			[true, true],
		] as const) {
			const when = hidden ? " while suspended" : "";
			test(`ownership transfer${when} refreshes an allowed hint with access reader = ${access}`, async () => {
				const server = world();
				const initial = {
					access,
					mutations: true,
					hooks: hooks("owner", "sibling"),
				};
				const view = await mount(server, initial);
				try {
					for (const call of server.calls) await call.allow({ update: true });
					expect(view.hint("owner")).toBe("allowed");
					const before = server.calls.length;
					expect(before).toBe(access ? 2 : 1);
					const mutations = view.mutations();
					let outcome!: ReturnType<typeof mutations.submit>;
					await act(async () => {
						outcome = mutations.submit({
							kind: "transferOwnership",
							resource: P1,
							to: { type: "user", id: "bob" },
							formerOwnerRole: "viewer",
						});
						while (server.executions.length === 0)
							await new Promise((resolve) => setTimeout(resolve, 1));
					});
					if (hidden) {
						await view.render({ ...initial, hidden: true });
						server.denyInspection();
					}
					await act(async () => {
						server.executions[0]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
						expect((await outcome).status).toBe("applied");
					});
					if (hidden) {
						expect(server.calls).toHaveLength(before);
						const start = view.shown.length;
						await view.render(initial);
						expect(view.shown.slice(start).some((entry) => entry.endsWith(":allowed"))).toBe(false);
					}
					expect(view.hint("owner")).toBe("no_hint");
					expect(view.hint("sibling")).toBe("no_hint");
					// The access store and the two hints together make just two new reads.
					expect(server.calls.length).toBe(before + 2);
					for (const call of server.calls.slice(before)) await call.allow({ update: false });
					if (access) expect(view.accessStatus()).toBe(hidden ? "denied" : "fresh");
					expect(view.hint("owner")).toBe("not_allowed");
					expect(view.hint("sibling")).toBe("not_allowed");
				} finally {
					await view.unmount();
				}
			});
		}

		test("only the latest refused reload resumes, and a server error with the same code stays unavailable", async () => {
			const server = world();
			const initial = { hooks: hooks("a") };
			const view = await mount(server, initial);
			try {
				await view.render({ ...initial, hidden: true });
				await act(async () => view.result("a").reload());
				await act(async () => view.result("a").reload());
				expect(server.calls).toHaveLength(1);
				await view.render(initial);
				expect(server.calls).toHaveLength(2);
				await server.calls[0]?.allow({ update: true });
				expect(view.result("a")).toMatchObject({ status: "loading", hint: "no_hint" });
				await server.calls[1]?.fail("UNEXPECTED_RESPONSE");
				await view.render({ ...initial, hidden: true });
				await view.render(initial);
				await server.refresh();
				expect(server.calls).toHaveLength(2);
				expect(view.result("a")).toMatchObject({
					status: "unavailable",
					hint: "no_hint",
					code: "UNEXPECTED_RESPONSE",
				});
				expect(view.shown).not.toContain("a:allowed");
			} finally {
				await view.unmount();
			}
		});

		test("a reveal drops retries for hooks that changed resource or left the view", async () => {
			const server = world();
			const initial = { hooks: hooks("moved", "removed") };
			const view = await mount(server, initial);
			try {
				await view.render({ ...initial, hidden: true });
				await act(async () => {
					view.result("moved").reload();
					view.result("removed").reload();
				});
				await view.render({ hooks: [{ name: "moved", resource: P2 }] });
				expect(server.calls.map((call) => call.resource)).toEqual([P1, P2]);
				await server.calls[0]?.allow({ update: true });
				await server.calls[1]?.allow({ update: false });
				expect(view.hint("moved")).toBe("not_allowed");
				expect(view.shown).not.toContain("moved:allowed");
			} finally {
				await view.unmount();
			}
		});

		test("a refused hint read never follows a verification into another scope", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a") });
			try {
				const reopen = await server.verify();
				await act(async () => view.result("a").reload());
				expect(view.result("a").status).toBe("unavailable");
				await reopen(SCOPE_B);
				expect(server.calls.map((call) => call.scope)).toEqual([SCOPE_A, SCOPE_B]);
				await server.calls[0]?.allow({ update: true });
				expect(view.hint("a")).toBe("no_hint");
				await server.calls[1]?.allow({ update: false });
				expect(view.hint("a")).toBe("not_allowed");
				expect(view.shown).not.toContain("a:allowed");
			} finally {
				await view.unmount();
			}
		});

		test("an invalidation before any full access read supersedes the pending hint", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a") });
			// Nothing has read this resource through the store: it has no answer to turn stale.
			await act(async () => {
				void view.ctx().access.invalidate(view.ctx().scope, P1);
			});
			const before = server.calls.length;
			expect(before).toBe(3);
			await view.render({ hooks: hooks("a", "late") });
			expect(server.calls.length).toBe(before + 1);
			await server.calls[0]?.allow({ update: true });
			expect(view.hint("a")).toBe("no_hint");
			expect(view.hint("late")).toBe("no_hint");
			await server.calls[1]?.allow({ update: false });
			expect(view.hint("a")).toBe("not_allowed");
			await view.unmount();
		});

		test("an access freshness read refused during verification retries once on reopening", async () => {
			const server = world();
			const view = await mount(server, { hooks: [], access: true, freshForMs: 1_000 });
			try {
				await server.calls[0]?.allow({ update: true });
				expect(view.accessStatus()).toBe("fresh");
				const reopen = await server.verify();
				await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
				expect(view.accessStatus()).toBe("unavailable");
				expect(server.calls.length).toBe(1);
				await reopen();
				expect(server.calls.length).toBe(2);
				await server.calls[1]?.allow({ update: false });
				expect(view.accessStatus()).toBe("fresh");
			} finally {
				await view.unmount();
			}
		});

		test("an interrupted retry survives Suspense hiding and revealing the same provider", async () => {
			const server = world();
			const initial = { hooks: [], access: true };
			const view = await mount(server, initial);
			try {
				await server.calls[0]?.allow({ update: true });
				const reopen = await server.verify();
				await act(async () => view.reloadAccess());
				expect(view.accessStatus()).toBe("unavailable");
				await view.render({ ...initial, hidden: true });
				await reopen();
				await view.render(initial);
				expect(server.calls).toHaveLength(2);
				await server.calls[1]?.allow({ update: false });
				expect(view.accessStatus()).toBe("fresh");
			} finally {
				await view.unmount();
			}
		});

		test("interrupted access reads do not carry over to another scope or retry server errors", async () => {
			const server = world();
			const view = await mount(server, { hooks: [], access: true });
			try {
				await server.calls[0]?.allow({ update: true });
				const reopen = await server.verify();
				await act(async () => view.reloadAccess());
				expect(view.accessStatus()).toBe("unavailable");
				await reopen(SCOPE_B);
				expect(view.accessStatus()).toBe("loading");
				expect(server.calls.map((call) => call.scope)).toEqual([SCOPE_A, SCOPE_B]);
				await server.calls[1]?.fail("UNEXPECTED_RESPONSE");
				expect(view.accessStatus()).toBe("unavailable");
				await server.refresh();
				expect(server.calls.length).toBe(2);
				expect(view.accessStatus()).toBe("unavailable");
			} finally {
				await view.unmount();
			}
		});

		test("reload() starts a new read, and a later hook joins that one, not the older", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a", "b") });
			await act(async () => view.result("a").reload());
			expect(server.calls.length).toBe(2);
			await view.render({ hooks: hooks("a", "b", "late") });
			expect(server.calls.length).toBe(2);
			await server.calls[0]?.allow({ update: true });
			expect([view.hint("a"), view.hint("b"), view.hint("late")]).toEqual([
				"no_hint",
				"allowed",
				"no_hint",
			]);
			// The older read settling does not end sharing of the newer one.
			await view.render({ hooks: hooks("a", "b", "late", "later") });
			expect(server.calls.length).toBe(2);
			await server.calls[1]?.allow({ update: false });
			for (const name of ["a", "late", "later"]) expect(view.hint(name)).toBe("not_allowed");
			await view.unmount();
		});

		test("a write the transport starts while a read is sent: the read is not joined after it", async () => {
			const server = world();
			const view = await mount(server, { hooks: [] });
			let done: Promise<unknown> | undefined;
			server.duringNextRead(() => {
				done = view.ctx().client.execute({} as never);
			});
			await view.render({ hooks: hooks("a") });
			expect(server.executions.length).toBe(1);
			await act(async () => {
				server.executions[0]?.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
				await done;
			});
			await view.render({ hooks: hooks("a", "late") });
			expect(server.calls.length).toBe(2);
			await server.calls[0]?.allow({ update: true });
			expect(view.hint("late")).toBe("no_hint");
			await server.calls[1]?.allow({ update: false });
			expect(view.hint("late")).toBe("not_allowed");
			expect(view.shown).not.toContain("late:allowed");
			await view.unmount();
		});

		test("a reload() while a read is sent: a later hook joins the newer read, not the outer one", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a") });
			await server.calls[0]?.allow({ update: true });
			server.duringNextRead(() => view.result("a").reload());
			await view.render({ hooks: hooks("a", "b") });
			// The outer read of `b`, then the one `reload()` started inside it.
			expect(server.calls.length).toBe(3);
			await view.render({ hooks: hooks("a", "b", "late") });
			expect(server.calls.length).toBe(3);
			await server.calls[1]?.allow({ update: true });
			expect(view.hint("b")).toBe("allowed");
			expect(view.hint("late")).toBe("no_hint");
			await server.calls[2]?.allow({ update: false });
			expect(view.hint("a")).toBe("not_allowed");
			expect(view.hint("late")).toBe("not_allowed");
			expect(view.shown).not.toContain("late:allowed");
			await view.unmount();
		});

		for (const [name, invalidate] of [
			[
				"client.permissions",
				(ctx: SharingContextValue) => void ctx.client.permissions({ resource: P1 }),
			],
			[
				"access.invalidate",
				(ctx: SharingContextValue) => void ctx.access.invalidate(ctx.scope, P1),
			],
		] as const)
			test(`${name} while a read is sent: a later hook reads again`, async () => {
				const server = world();
				const view = await mount(server, { hooks: [] });
				server.duringNextRead(() => invalidate(view.ctx()));
				await view.render({ hooks: hooks("a") });
				expect(server.calls.length).toBe(2);
				await view.render({ hooks: hooks("a", "late") });
				expect(server.calls.length).toBe(3);
				await server.calls[0]?.allow({ update: true });
				expect(view.hint("a")).toBe("allowed");
				expect(view.hint("late")).toBe("no_hint");
				await server.calls[2]?.allow({ update: false });
				expect(view.hint("late")).toBe("not_allowed");
				expect(view.shown).not.toContain("late:allowed");
				await view.unmount();
			});

		describe("a transport that calls back while the read is sent", () => {
			/** The sharing wrapper alone; `during` runs synchronously inside the next read. */
			function wrapper() {
				const writes: ProviderWrites = { running: 0, started: 0 };
				const scope = {} as ScopeState;
				const transport: { during?: (() => void) | undefined } = {};
				const kit = {
					permissions() {
						const { during } = transport;
						transport.during = undefined;
						during?.();
						return new Promise(() => {});
					},
				} as unknown as SharingKitClient;
				const { client, forget } = sharePermissionReads(
					kit,
					() => true,
					() => scope,
					writes,
				);
				return { transport, forget, read: () => readPermissions(client, P1, "key") };
			}

			test("forget(): the read is not joinable afterwards", () => {
				const { transport, forget, read } = wrapper();
				transport.during = forget;
				const outer = read();
				const late = read();
				expect(late).not.toBe(outer);
				expect(read()).toBe(late);
			});

			test("a nested read of the same key gets a promise of its own, and is the one joined", () => {
				const { transport, read } = wrapper();
				let nested: ReturnType<typeof read> | undefined;
				transport.during = () => {
					nested = read();
				};
				const outer = read();
				expect(nested).toBeInstanceOf(Promise);
				expect(nested).not.toBe(outer);
				expect(read()).toBe(nested as ReturnType<typeof read>);
			});

			test("a synchronous throw reaches the caller and leaves a newer nested read joinable", () => {
				const { transport, read } = wrapper();
				let nested: ReturnType<typeof read> | undefined;
				transport.during = () => {
					nested = read();
					throw new Error("not sent");
				};
				expect(read).toThrow("not sent");
				expect(read()).toBe(nested as ReturnType<typeof read>);
			});
		});

		test("a read from before a scope refresh is not joined after it, even for the same scope", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a") });
			await server.refresh();
			expect(server.calls.length).toBe(1);
			await view.render({ hooks: hooks("a", "late") });
			expect(server.calls.length).toBe(2);
			await server.calls[0]?.allow({ update: true });
			expect(view.hint("a")).toBe("allowed");
			expect(view.hint("late")).toBe("no_hint");
			await view.unmount();
		});

		for (const [part, next] of [
			["tenant", SCOPE_B],
			["actor", { ...SCOPE_A, actor: "bob" }],
			["policy", { ...SCOPE_A, policy: "static:5.0.0" }],
		] as const)
			test(`switching the ${part} while a read runs starts a read of its own; the old answer shows nowhere`, async () => {
				const server = world();
				const view = await mount(server, { hooks: hooks("a", "b") });
				expect(server.calls.length).toBe(1);
				await server.refresh(next);
				expect(server.calls.map((call) => call.scope)).toEqual([SCOPE_A, next]);
				await server.calls[0]?.allow({ update: true });
				expect(view.hint("a")).toBe("no_hint");
				expect(view.hint("b")).toBe("no_hint");
				await server.calls[1]?.allow({ update: false });
				expect(view.hint("a")).toBe("not_allowed");
				expect(view.hint("b")).toBe("not_allowed");
				expect(view.shown.some((entry) => entry.endsWith(":allowed"))).toBe(false);
				await view.unmount();
			});

		test("another scope context or auth client while a read runs never shares it", async () => {
			const server = world();
			const other = world();
			const view = await mount(server, { hooks: hooks("a"), scopeContext: "mfa:1" });
			await view.render({ hooks: hooks("a"), scopeContext: "mfa:2" });
			expect(server.calls.length).toBe(2);
			await view.render({ hooks: hooks("a"), scopeContext: "mfa:2", client: other.client });
			expect(other.calls.length).toBe(1);
			for (const call of server.calls) await call.allow({ update: true });
			expect(view.hint("a")).toBe("no_hint");
			await other.calls[0]?.allow({ update: false });
			expect(view.hint("a")).toBe("not_allowed");
			await view.unmount();
		});

		test("two providers and two resources never share", async () => {
			const server = world();
			const mixed: View = {
				hooks: [
					{ name: "one", resource: P1 },
					{ name: "two", resource: P2 },
				],
			};
			const first = await mount(server, mixed);
			const second = await mount(server, mixed);
			expect(server.calls.map((call) => call.resource.id)).toEqual(["p1", "p2", "p1", "p2"]);
			await server.calls[0]?.allow({ update: true });
			expect([first.hint("one"), first.hint("two"), second.hint("one")]).toEqual([
				"allowed",
				"no_hint",
				"no_hint",
			]);
			await first.unmount();
			await second.unmount();
		});

		test("an error reaches every hook that shared the read, and the next attempt reads again", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("a", "b", "c") });
			expect(server.calls.length).toBe(1);
			await server.calls[0]?.fail("NETWORK");
			for (const name of ["a", "b", "c"])
				expect(view.result(name)).toMatchObject({
					hint: "no_hint",
					status: "unavailable",
					code: "NETWORK",
				});
			await view.render({ hooks: hooks("a", "b", "c", "late") });
			expect(server.calls.length).toBe(2);
			await server.calls[1]?.allow({ update: true });
			expect(view.hint("late")).toBe("allowed");
			await view.unmount();
		});

		test("the hook that started the read unmounts: the others still get the answer", async () => {
			const server = world();
			const view = await mount(server, { hooks: hooks("starter", "b", "c") });
			await view.render({ hooks: hooks("b", "c") });
			expect(server.calls.length).toBe(1);
			await server.calls[0]?.allow({ update: true });
			expect(view.hint("b")).toBe("allowed");
			expect(view.hint("c")).toBe("allowed");
			expect(view.hint("starter")).toBe("no_hint");
			await view.unmount();
		});

		test("hooks that shared an answer also share its timed re-read", async () => {
			const server = world();
			const timed = ["a", "b", "c"].map((name) => ({ name, freshForMs: 1_000 }));
			const view = await mount(server, { hooks: timed });
			await server.calls[0]?.allow({ update: true });
			await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
			expect(server.calls.length).toBe(2);
			await server.calls[1]?.allow({ update: false });
			for (const { name } of timed) expect(view.hint(name)).toBe("not_allowed");
			await view.unmount();
		});
	});
}
