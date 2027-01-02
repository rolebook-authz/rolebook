import "./setup-dom.js";
import { describe, expect, spyOn, test } from "bun:test";
import type { ClientAuditHistoryResult, WireMutationResult } from "@rolebook/client";
import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore } from "../src/core/intent-store.js";
import { DEFAULT_MESSAGES, type SharingMessages } from "../src/core/messages.js";
import * as mutations from "../src/core/mutations.js";
import {
	SharingProvider,
	type SharingProviderProps,
	type SharingResource,
	type SharingScope,
	useAuditLog,
	useOffered,
	useSharingAccess,
	useSharingMessages,
	useSharingMutations,
} from "../src/index.js";
import { APPLIED, deferred, project, scope, scriptedClient } from "./helpers.js";

const { act, Activity, memo, startTransition, StrictMode, Suspense, useLayoutEffect, useState } =
	React;
type ReactNode = React.ReactNode;

function provided(children: ReactNode, client = scriptedClient()) {
	return (
		<SharingProvider client={client} scope={scope} intentStore={createMemoryIntentStore()}>
			{children}
		</SharingProvider>
	);
}

/** Mount one component that calls `hook`; `current()` is what it returned last. */
async function mounted<T>(hook: () => T, client = scriptedClient()) {
	let latest: T | undefined;
	function Host() {
		latest = hook();
		return null;
	}
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(provided(<Host />, client)));
	return {
		current: () => latest as T,
		unmount: () => act(async () => root.unmount()),
	};
}

test("a server render shows no answer and no unresolved change, and reads nothing", () => {
	const client = scriptedClient();
	const described = spyOn(client, "describeAccess");
	function Host() {
		const { state } = useSharingAccess(project);
		const { unresolved, unresolvedError } = useSharingMutations(project);
		return <output>{JSON.stringify([state, unresolved, unresolvedError ?? null])}</output>;
	}
	const html = renderToString(provided(<Host />, client)).replaceAll("&quot;", '"');
	expect(html).toBe('<output>[{"status":"loading"},[],null]</output>');
	expect(described).not.toHaveBeenCalled();
});

test("reload reads again even when an answer is cached", async () => {
	const client = scriptedClient();
	const described = spyOn(client, "describeAccess");
	const hook = await mounted(() => useSharingAccess(project), client);
	expect(hook.current().state).toEqual({ status: "denied" });
	expect(described).toHaveBeenCalledTimes(1);
	await act(async () => hook.current().reload());
	expect(described).toHaveBeenCalledTimes(2);
	await hook.unmount();
});

describe("unkeyed sharing views", () => {
	const other = { ...project, id: "project_2" };
	const grant = (resource: SharingResource) => ({
		kind: "grantRole" as const,
		resource,
		subject: { type: "user", id: "editor" },
		role: "viewer",
	});

	function page(resource: SharingResource, id: string): ClientAuditHistoryResult {
		return {
			ok: true,
			code: "LISTED",
			page: {
				resource,
				events: [
					{
						id,
						tenantId: scope.tenant,
						resourceType: resource.type,
						resourceId: resource.id,
						actor: { type: "user", id: "owner" },
						action: "member.granted",
						occurredAt: new Date(0),
					},
				],
				nextCursor: "older",
				exhausted: false,
			},
		};
	}

	async function mount(client = scriptedClient()) {
		const root = createRoot(document.createElement("div"));
		const intentStore = createMemoryIntentStore();
		const commits: { audit: string; busy: boolean; outcome: string | undefined }[] = [];
		let audit!: ReturnType<typeof useAuditLog>;
		let mutations!: ReturnType<typeof useSharingMutations>;
		function View({ resource }: { resource: SharingResource }) {
			const log = useAuditLog(resource);
			const changes = useSharingMutations(resource);
			useLayoutEffect(() => {
				audit = log;
				mutations = changes;
				const { state } = log;
				commits.push({
					audit:
						state.status === "ready" ? state.events.map((event) => event.id).join() : state.status,
					busy: changes.busy,
					outcome: changes.outcome?.status,
				});
			});
			return null;
		}
		const render = async (
			resource: SharingResource,
			identity: SharingScope = scope,
			provider = client,
		) => {
			commits.length = 0;
			await act(async () =>
				root.render(
					<SharingProvider client={provider} scope={identity} intentStore={intentStore}>
						<View resource={resource} />
					</SharingProvider>,
				),
			);
		};
		await render(project);
		return {
			commits,
			render,
			audit: () => audit,
			mutations: () => mutations,
			unmount: () => act(async () => root.unmount()),
		};
	}

	for (const part of ["actor", "tenant", "policy", "context", "resource", "client"] as const) {
		test(`a different ${part} starts with no events or mutation outcome on its first commit`, async () => {
			const client = scriptedClient();
			client.auditHistory = async ({ resource }) => page(resource, "first");
			const view = await mount(client);
			try {
				await act(async () => {
					await view.mutations().submit(grant(project));
				});
				expect(view.commits.at(-1)).toEqual({ audit: "first", busy: false, outcome: "applied" });
				const old = view.mutations();
				if (part === "resource") await view.render(other);
				else if (part === "client") await view.render(project, scope, scriptedClient());
				else await view.render(project, { ...scope, [part]: "changed" });
				expect(view.commits[0]).toEqual({ audit: "loading", busy: false, outcome: undefined });
				await act(async () => {
					expect(await old.submit(grant(project))).toEqual({
						status: "blocked",
						reason: "RESOURCE_UNAVAILABLE",
					});
				});
				expect(client.sent).toHaveLength(1);
				expect(view.mutations().outcome).toBeUndefined();
			} finally {
				await view.unmount();
			}
		});
	}

	for (const request of [
		"reload",
		"loadMore",
		"superseded",
		"retired",
		"newer reload",
		"hidden again",
	] as const) {
		test(`an audit request from a child layout effect on Suspense reveal (${request})`, async () => {
			const root = createRoot(document.createElement("div"));
			const client = scriptedClient();
			const intents = createMemoryIntentStore();
			const wait = deferred<undefined>();
			const cursors: (string | undefined)[] = [];
			client.auditHistory = async ({ resource, cursor }) => {
				cursors.push(cursor);
				return page(resource, cursors.length === 1 ? "before" : "after");
			};
			type Log = ReturnType<typeof useAuditLog>;
			let latest!: Log;
			let before!: Log;
			let revealed = false;
			function Child({ log }: { log: Log }) {
				useLayoutEffect(() => {
					if (!revealed) return;
					if (request === "reload") log.reload();
					else if (request === "retired") {
						before.reload();
						before.loadMore();
					} else {
						log.loadMore();
						if (request === "superseded") log.reload();
					}
				}, []);
				return null;
			}
			const View = memo(({ resource }: { resource: SharingResource }) => {
				const log = useAuditLog(resource);
				useLayoutEffect(() => {
					latest = log;
				});
				return <Child log={log} />;
			});
			function Sibling({ hidden }: { hidden: boolean }) {
				if (hidden) throw wait.promise;
				return null;
			}
			const render = (hidden: boolean, resource: SharingResource = project) =>
				root.render(
					<SharingProvider client={client} scope={scope} intentStore={intents}>
						<Suspense fallback="waiting">
							<View resource={resource} />
							<Sibling hidden={hidden} />
						</Suspense>
					</SharingProvider>,
				);
			try {
				await act(async () => render(false));
				before = latest;
				expect(before.state).toMatchObject({ status: "ready", events: [{ id: "before" }] });
				await act(async () => render(true));
				await act(async () => {
					before.reload();
					before.loadMore();
					revealed = true;
					flushSync(() => render(false, request === "retired" ? other : project));
					if (request === "newer reload") latest.reload();
					if (request === "hidden again") flushSync(() => render(true));
				});
				if (request === "hidden again") {
					expect(cursors).toEqual([undefined]);
					expect(latest.state).toMatchObject({ status: "ready", events: [{ id: "before" }] });
					return;
				}
				expect(cursors).toHaveLength(2);
				expect(cursors).toEqual([undefined, request === "loadMore" ? "older" : undefined]);
				expect(latest.state).toMatchObject({
					status: "ready",
					events: request === "loadMore" ? [{ id: "before" }, { id: "after" }] : [{ id: "after" }],
				});
			} finally {
				await act(async () => root.unmount());
			}
		});
	}

	test("a late page and retained reload and loadMore cannot read or replace the next view", async () => {
		const client = scriptedClient();
		const older = deferred<ClientAuditHistoryResult>();
		const reads: string[] = [];
		client.auditHistory = async ({ resource, cursor }) => {
			reads.push(resource.id);
			return cursor === undefined ? page(resource, resource.id) : older.promise;
		};
		const view = await mount(client);
		try {
			const old = view.audit();
			await act(async () => old.loadMore());
			await view.render(other);
			expect(view.commits[0]?.audit).toBe("loading");
			expect(view.commits.at(-1)?.audit).toBe(other.id);
			const before = view.commits.length;
			await act(async () => older.resolve(page(project, "late")));
			await act(async () => old.loadMore());
			await act(async () => old.reload());
			expect(reads).toEqual([project.id, project.id, other.id]);
			// An independent intent-store update can also commit while the old read settles.
			expect(view.commits.slice(before).every((commit) => commit.audit === other.id)).toBe(true);
			expect(view.commits.at(-1)?.audit).toBe(other.id);
			await view.render(project);
			await act(async () => old.reload());
			expect(reads).toEqual([project.id, project.id, other.id, project.id]);
		} finally {
			await view.unmount();
		}
	});

	test("a reload supersedes pending reads and the previous page's loadMore", async () => {
		const client = scriptedClient();
		const pending = deferred<ClientAuditHistoryResult>();
		let reads = 0;
		client.auditHistory = async ({ resource }) => {
			reads += 1;
			return reads === 2 ? pending.promise : page(resource, String(reads));
		};
		const view = await mount(client);
		try {
			const first = view.audit();
			await act(async () => first.reload());
			await act(async () => view.audit().reload());
			await act(async () => pending.resolve(page(project, "late")));
			await act(async () => first.loadMore());
			expect(reads).toBe(3);
			expect(view.commits.at(-1)?.audit).toBe("3");
			await act(async () => view.audit().loadMore());
			expect(view.commits.at(-1)?.audit).toBe("3,4");
		} finally {
			await view.unmount();
		}
	});

	test("a child layout effect can submit for a newly committed resource and cannot use its predecessor", async () => {
		const client = scriptedClient();
		const root = createRoot(document.createElement("div"));
		const intents = createMemoryIntentStore();
		type Changes = ReturnType<typeof useSharingMutations>;
		let first!: Changes;
		let current!: Changes;
		let previous!: ReturnType<Changes["submit"]>;
		let submitted!: ReturnType<Changes["submit"]>;
		function Child({ resource, changes }: { resource: SharingResource; changes: Changes }) {
			useLayoutEffect(() => {
				if (resource === project) first = changes;
				else {
					previous = first.submit(grant(project));
					submitted = changes.submit(grant(resource));
				}
			}, [resource]);
			return null;
		}
		function View({ resource }: { resource: SharingResource }) {
			const changes = useSharingMutations(resource);
			useLayoutEffect(() => {
				current = changes;
			});
			return <Child resource={resource} changes={changes} />;
		}
		const render = (resource: SharingResource) =>
			act(async () =>
				root.render(
					<SharingProvider client={client} scope={scope} intentStore={intents}>
						<View resource={resource} />
					</SharingProvider>,
				),
			);
		try {
			await render(project);
			await render(other);
			await act(async () => {
				expect(await previous).toEqual({ status: "blocked", reason: "RESOURCE_UNAVAILABLE" });
				expect((await submitted).status).toBe("applied");
			});
			expect(client.sent).toHaveLength(1);
			expect(client.sent[0]).toMatchObject(grant(other));
			expect(current.outcome?.status).toBe("applied");
			expect(current.busy).toBe(false);
		} finally {
			await act(async () => root.unmount());
		}
		expect(await current.submit(grant(other))).toEqual({
			status: "blocked",
			reason: "RESOURCE_UNAVAILABLE",
		});
		expect(client.sent).toHaveLength(1);
	});

	test("a suspended transition cannot submit for a draft view or retire the committed one", async () => {
		const client = scriptedClient();
		const root = createRoot(document.createElement("div"));
		const intents = createMemoryIntentStore();
		const wait = deferred<undefined>();
		let committed!: ReturnType<typeof useSharingMutations>;
		let draft!: ReturnType<typeof useSharingMutations>;
		function View({ resource }: { resource: SharingResource }) {
			const changes = useSharingMutations(resource);
			if (resource === other) {
				draft = changes;
				throw wait.promise;
			}
			committed = changes;
			return null;
		}
		const tree = (resource: SharingResource) => (
			<SharingProvider client={client} scope={scope} intentStore={intents}>
				<Suspense fallback="waiting">
					<View resource={resource} />
				</Suspense>
			</SharingProvider>
		);
		try {
			await act(async () => root.render(tree(project)));
			const original = committed;
			await act(async () => startTransition(() => root.render(tree(other))));
			expect(await draft.submit(grant(other))).toEqual({
				status: "blocked",
				reason: "RESOURCE_UNAVAILABLE",
			});
			await act(async () => {
				expect((await original.submit(grant(project))).status).toBe("applied");
			});
			expect(client.sent).toHaveLength(1);
			expect(client.sent[0]).toMatchObject(grant(project));
		} finally {
			await act(async () => root.unmount());
		}
	});

	for (const next of [project, other]) {
		test(`a child layout effect can submit on reveal of ${next.id} after hiding a view`, async () => {
			const root = createRoot(document.createElement("div"));
			const client = scriptedClient();
			const intents = createMemoryIntentStore();
			const wait = deferred<undefined>();
			let first!: ReturnType<typeof useSharingMutations>;
			let submitted!: Promise<mutations.SharingMutationOutcome>;
			let invalid!: Promise<mutations.SharingMutationOutcome>;
			let mounted = false;
			function Child({
				changes,
				resource,
			}: {
				changes: ReturnType<typeof useSharingMutations>;
				resource: SharingResource;
			}) {
				useLayoutEffect(() => {
					if (!mounted) {
						first = changes;
						mounted = true;
						return;
					}
					const malformed = { ...grant(resource), role: "" };
					invalid = changes.submit(malformed);
					malformed.role = "changed";
					const command = { ...grant(resource), expectedSharingRevision: "original" };
					submitted = changes.submit(command);
					command.role = "changed";
					command.expectedSharingRevision = "later";
				}, [resource]);
				return null;
			}
			function View({ resource }: { resource: SharingResource }) {
				return <Child changes={useSharingMutations(resource)} resource={resource} />;
			}
			function Sibling({ hidden }: { hidden: boolean }) {
				if (hidden) throw wait.promise;
				return null;
			}
			const render = (resource: SharingResource, hidden: boolean) =>
				act(async () =>
					root.render(
						<SharingProvider client={client} scope={scope} intentStore={intents}>
							<Suspense fallback="waiting">
								<View resource={resource} />
								<Sibling hidden={hidden} />
							</Suspense>
						</SharingProvider>,
					),
				);
			try {
				await render(project, false);
				await render(project, true);
				expect(await first.submit(grant(project))).toEqual({
					status: "blocked",
					reason: "RESOURCE_UNAVAILABLE",
				});
				expect(client.sent).toHaveLength(0);
				await render(next, false);
				await act(async () => {
					expect(await invalid).toEqual({ status: "invalid", code: "COMMAND_INVALID" });
					expect((await submitted).status).toBe("applied");
				});
				if (next !== project) expect((await first.submit(grant(project))).status).toBe("blocked");
				expect(client.sent).toHaveLength(1);
				expect(client.sent[0]).toMatchObject({
					...grant(next),
					expectedSharingRevision: "original",
				});
			} finally {
				await act(async () => root.unmount());
			}
		});
	}

	for (const consumer of ["ordinary", "memo", "stable element", "same turn"]) {
		test(`a hidden submit cannot join a synchronous reveal (${consumer})`, async () => {
			const container = document.createElement("div");
			const root = createRoot(container);
			const client = scriptedClient();
			const refreshed = deferred<undefined>();
			const store = createMemoryIntentStore();
			const intents = {
				...store,
				async entries() {
					const entries = await store.entries();
					refreshed.resolve(undefined);
					return entries;
				},
			};
			const wait = deferred<undefined>();
			let first!: ReturnType<typeof useSharingMutations>;
			let hiddenResult!: Promise<mutations.SharingMutationOutcome>;
			let revealResult!: Promise<mutations.SharingMutationOutcome>;
			let connected = false;
			function Child({ changes }: { changes: ReturnType<typeof useSharingMutations> }) {
				useLayoutEffect(() => {
					connected = true;
					if (!first) first = changes;
					else revealResult = changes.submit({ ...grant(project), role: "editor" });
					return () => {
						connected = false;
					};
				}, []);
				return null;
			}
			function View() {
				return <Child changes={useSharingMutations(project)} />;
			}
			const Consumer = consumer === "ordinary" ? View : memo(View);
			const stable = <Consumer />;
			function Sibling({ hidden }: { hidden: boolean }) {
				if (hidden) throw wait.promise;
				return null;
			}
			const render = (hidden: boolean) =>
				root.render(
					<SharingProvider client={client} scope={scope} intentStore={intents}>
						<Suspense fallback="waiting">
							{consumer === "stable element" ? stable : <Consumer />}
							<Sibling hidden={hidden} />
						</Suspense>
					</SharingProvider>,
				);
			try {
				await act(async () => render(false));
				// Let the initial intent listing settle so it cannot force an unrelated render on reveal.
				await act(async () => {
					await refreshed.promise;
				});
				if (consumer !== "same turn") await act(async () => render(true));
				await act(async () => {
					if (consumer === "same turn") flushSync(() => render(true));
					expect(container.textContent).toBe("waiting");
					expect(connected).toBe(false);
					const submitHidden = () => {
						hiddenResult = first.submit(grant(project));
					};
					if (consumer === "stable element") startTransition(submitHidden);
					else submitHidden();
					flushSync(() => render(false));
					expect(connected).toBe(true);
					expect(await hiddenResult).toEqual({ status: "blocked", reason: "RESOURCE_UNAVAILABLE" });
					expect((await revealResult).status).toBe("applied");
				});
				expect(client.sent).toHaveLength(1);
				expect(client.sent[0]).toMatchObject({ ...grant(project), role: "editor" });
			} finally {
				await act(async () => root.unmount());
			}
		});
	}

	for (const timing of ["later", "observer"]) {
		test.if(Activity !== undefined)(
			`a hidden Activity cannot submit into a synchronous reveal (${timing})`,
			async () => {
				const container = document.createElement("div");
				const root = createRoot(container);
				const client = scriptedClient();
				const intents = createMemoryIntentStore();
				let hidden!: Promise<mutations.SharingMutationOutcome>;
				let revealed!: Promise<mutations.SharingMutationOutcome>;
				const View = memo(() => {
					const changes = useSharingMutations(project);
					useLayoutEffect(() => {
						revealed = changes.submit({ ...grant(project), role: "editor" });
					}, []);
					return (
						<button
							type="button"
							onClick={() => {
								startTransition(() => {
									hidden = changes.submit(grant(project));
								});
							}}
						>
							Submit
						</button>
					);
				});
				const render = (mode: "hidden" | "visible") =>
					root.render(
						<SharingProvider client={client} scope={scope} intentStore={intents}>
							<Activity mode={mode}>
								<View />
							</Activity>
						</SharingProvider>,
					);
				const observer = new MutationObserver(() => {
					if (!container.querySelector("button")) return;
					observer.disconnect();
					reveal();
				});
				function reveal() {
					container.querySelector("button")?.click();
					flushSync(() => render("visible"));
				}
				try {
					if (timing === "observer") observer.observe(container, { childList: true });
					await act(async () => render("hidden"));
					await act(async () => {
						if (timing === "later") reveal();
						expect(await hidden).toEqual({ status: "blocked", reason: "RESOURCE_UNAVAILABLE" });
						expect((await revealed).status).toBe("applied");
					});
					expect(client.sent).toHaveLength(1);
					expect(client.sent[0]).toMatchObject({ ...grant(project), role: "editor" });
				} finally {
					observer.disconnect();
					await act(async () => root.unmount());
				}
			},
		);
	}

	test("StrictMode replay can submit from a child layout effect", async () => {
		const client = scriptedClient();
		const root = createRoot(document.createElement("div"));
		let mounts = 0;
		let result!: Promise<mutations.SharingMutationOutcome>;
		function Child({ changes }: { changes: ReturnType<typeof useSharingMutations> }) {
			useLayoutEffect(() => {
				if (++mounts === 2) result = changes.submit(grant(project));
			}, []);
			return null;
		}
		function View() {
			return <Child changes={useSharingMutations(project)} />;
		}
		try {
			await act(async () => root.render(<StrictMode>{provided(<View />, client)}</StrictMode>));
			await act(async () => {
				expect((await result).status).toBe("applied");
			});
			expect(client.sent).toHaveLength(1);
		} finally {
			await act(async () => root.unmount());
		}
	});

	for (const order of ["transition before normal starts", "transition first", "normal first"]) {
		test(`busy follows pending requests during a suspended transition (${order})`, async () => {
			const a = deferred<WireMutationResult>();
			const b = deferred<WireMutationResult>();
			const client = scriptedClient([a.promise, b.promise]);
			const started = [deferred<undefined>(), deferred<undefined>()] as const;
			const execute = client.execute.bind(client);
			spyOn(client, "execute").mockImplementation((command) => {
				const answer = execute(command);
				started[client.sent.length - 1]?.resolve(undefined);
				return answer;
			});
			const root = createRoot(document.createElement("div"));
			const wait = deferred<undefined>();
			let resume = false;
			let visible!: ReturnType<typeof useSharingMutations>;
			let suspend!: () => void;
			function View() {
				const changes = useSharingMutations(project);
				const [stalled, setStalled] = useState(false);
				useLayoutEffect(() => {
					visible = changes;
					suspend = () => setStalled(true);
				});
				if (stalled && !resume) throw wait.promise;
				return null;
			}
			try {
				await act(async () =>
					root.render(
						provided(
							<Suspense fallback="waiting">
								<View />
							</Suspense>,
							client,
						),
					),
				);
				let first!: Promise<mutations.SharingMutationOutcome>;
				let second!: Promise<mutations.SharingMutationOutcome>;
				await act(async () => {
					startTransition(() => {
						first = visible.submit(grant(project));
						suspend();
					});
					await started[0].promise;
				});
				expect(visible.busy).toBe(true);
				const settleA = () =>
					act(async () => {
						a.resolve(APPLIED);
						expect((await first).status).toBe("applied");
					});
				const settleB = () =>
					act(async () => {
						b.resolve(APPLIED);
						expect((await second).status).toBe("applied");
					});
				if (order === "transition before normal starts") {
					await settleA();
					expect(visible.busy).toBe(false);
				}
				await act(async () => {
					second = visible.submit({ ...grant(project), role: "editor" });
					await started[1].promise;
				});
				if (order === "transition first") await settleA();
				if (order === "normal first") await settleB();
				expect(visible.busy).toBe(true);
				await act(async () => {
					resume = true;
					wait.resolve(undefined);
				});
				expect(visible.busy).toBe(true);
				if (order === "normal first") await settleA();
				else await settleB();
				expect(visible.busy).toBe(false);
			} finally {
				await act(async () => root.unmount());
			}
		});
	}

	test("a command targeting another resource is refused before admission", async () => {
		const client = scriptedClient();
		const view = await mount(client);
		try {
			for (const resource of [other, { ...project, type: "folder" }]) {
				await act(async () => {
					expect(await view.mutations().submit(grant(resource))).toEqual({
						status: "invalid",
						code: "COMMAND_INVALID",
					});
				});
			}
			expect(client.sent).toHaveLength(0);
			expect(view.mutations().unresolved).toHaveLength(0);
		} finally {
			await view.unmount();
		}
	});

	test("an audit page and a mutation can settle while Suspense hides the same view", async () => {
		const pending = deferred<WireMutationResult>();
		const read = deferred<ClientAuditHistoryResult>();
		const client = scriptedClient([pending.promise]);
		client.auditHistory = () => read.promise;
		const root = createRoot(document.createElement("div"));
		const intents = createMemoryIntentStore();
		const wait = deferred<undefined>();
		let audit!: ReturnType<typeof useAuditLog>;
		let mutations!: ReturnType<typeof useSharingMutations>;
		function View() {
			audit = useAuditLog(project);
			mutations = useSharingMutations(project);
			return null;
		}
		function Sibling({ hidden }: { hidden: boolean }) {
			if (hidden) throw wait.promise;
			return null;
		}
		const render = (hidden: boolean) =>
			act(async () =>
				root.render(
					<SharingProvider scope={scope} client={client} intentStore={intents}>
						<Suspense fallback="waiting">
							<View />
							<Sibling hidden={hidden} />
						</Suspense>
					</SharingProvider>,
				),
			);
		try {
			await render(false);
			let result!: Promise<unknown>;
			await act(async () => {
				result = mutations.submit(grant(project));
				while (client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
			});
			await render(true);
			expect(await mutations.submit(grant(project))).toEqual({
				status: "blocked",
				reason: "RESOURCE_UNAVAILABLE",
			});
			expect(client.sent).toHaveLength(1);
			await act(async () => {
				read.resolve(page(project, "first"));
				pending.resolve(APPLIED);
				await result;
			});
			await render(false);
			expect(audit.state).toMatchObject({ status: "ready", events: [{ id: "first" }] });
			expect(mutations.busy).toBe(false);
			expect(mutations.outcome?.status).toBe("applied");
		} finally {
			await act(async () => root.unmount());
		}
	});

	test("a pending mutation belongs to its original view through settlement", async () => {
		const pending = deferred<WireMutationResult>();
		const client = scriptedClient([pending.promise]);
		const view = await mount(client);
		try {
			const old = view.mutations();
			let request!: ReturnType<typeof old.submit>;
			await act(async () => {
				request = old.submit(grant(project));
				while (client.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
			});
			expect(view.mutations().busy).toBe(true);
			await view.render(other);
			expect(view.commits[0]?.busy).toBe(false);
			await act(async () => {
				pending.resolve(APPLIED);
				expect((await request).status).toBe("applied");
			});
			expect(view.mutations().outcome).toBeUndefined();
			await act(async () => {
				await view.mutations().submit(grant(other));
				old.clearOutcome();
			});
			expect(view.mutations().outcome?.status).toBe("applied");
		} finally {
			await view.unmount();
		}
	});
});

test("useSharingMessages formats with the provider's messages", async () => {
	const hook = await mounted(useSharingMessages);
	expect(hook.current()("access.retry")).toBe(DEFAULT_MESSAGES["access.retry"]);
	await hook.unmount();
});

test("a complete catalog written before blocked.SCOPE_CHANGED still compiles and falls back", () => {
	const { "blocked.SCOPE_CHANGED": added, ...earlier } = DEFAULT_MESSAGES;
	const catalog: SharingMessages = { ...earlier, "access.retry": "Neu laden" };
	const { "access.retry": _required, ...incomplete } = earlier;
	// @ts-expect-error Every earlier key stays required.
	const refused: SharingMessages = incomplete;
	expect(refused["access.retry"]).toBeUndefined();
	function Host() {
		const t = useSharingMessages();
		return `${t("access.retry")}|${t("blocked.SCOPE_CHANGED")}`;
	}
	expect(
		renderToString(
			<SharingProvider client={scriptedClient()} scope={scope} messages={catalog}>
				<Host />
			</SharingProvider>,
		),
	).toBe(`Neu laden|${added}`);
});

test("useOffered: allowed always, not_allowed never, no_hint only when the provider says so", () => {
	function Host() {
		return (["allowed", "not_allowed", "no_hint"] as const).map(useOffered).join();
	}
	const html = (offerWithoutHint: boolean) =>
		renderToString(
			<SharingProvider client={scriptedClient()} scope={scope} offerWithoutHint={offerWithoutHint}>
				<Host />
			</SharingProvider>,
		);
	expect(html(false)).toBe("true,false,false");
	expect(html(true)).toBe("true,false,true");
});

describe("useSharingMutations", () => {
	test("each operation reaches the runner with this scope and resource, and shows its outcome", async () => {
		const calls: unknown[][] = [];
		const create = mutations.createSharingMutationRunner;
		const created = spyOn(mutations, "createSharingMutationRunner").mockImplementation(
			(options) => {
				const answer =
					(operation: string) =>
					async (...input: unknown[]) => {
						calls.push([operation, ...input]);
						return { status: operation } as never;
					};
				return {
					...create(options),
					submit: answer("submit"),
					retry: answer("retry"),
					reconcile: answer("reconcile"),
					abandon: answer("abandon"),
					release: answer("release"),
				};
			},
		);
		try {
			const hook = await mounted(() => useSharingMutations(project));
			const command = {
				kind: "revokeRole",
				resource: project,
				subject: { type: "user", id: "editor" },
			} as never;
			const shown: unknown[] = [];
			for (const operation of [
				() => hook.current().submit(command),
				() => hook.current().retry("i1"),
				() => hook.current().retry("i1", command),
				() => hook.current().reconcile("i1"),
				() => hook.current().abandon("i1"),
				() => hook.current().release("i1"),
			]) {
				await act(async () => {
					await operation();
				});
				shown.push(hook.current().outcome?.status);
				expect(hook.current().busy).toBe(false);
			}
			expect(calls).toEqual([
				["submit", scope, command, project],
				["retry", scope, project, "i1", {}],
				["retry", scope, project, "i1", { command }],
				["reconcile", scope, project, "i1"],
				["abandon", scope, project, "i1"],
				["release", scope, project, "i1"],
			]);
			expect(shown).toEqual(calls.map(([operation]) => operation));
			await act(async () => hook.current().clearOutcome());
			expect(hook.current().outcome).toBeUndefined();
			await hook.unmount();
		} finally {
			created.mockRestore();
		}
	});
});

describe("a hook starts empty in the very render that switches its view", () => {
	const project2 = { type: "project", id: "project_2" };
	const switches = [
		{ name: "actor", scope: { ...scope, actor: "user:other" }, resource: project },
		{ name: "tenant", scope: { ...scope, tenant: "tenant_b" }, resource: project },
		{ name: "policy", scope: { ...scope, policy: "p2" }, resource: project },
		{ name: "context", scope: { ...scope, context: "mfa" }, resource: project },
		{ name: "resource", scope, resource: project2 },
	];
	const store = createMemoryIntentStore();

	interface Shown {
		readonly scope: typeof scope;
		readonly resource: SharingResource;
		readonly client: SharingKitClient;
		readonly pageSize?: number;
	}

	/** Render `hook` in one provider; `renders` holds what every render of the consumer returned. */
	async function consumer<T>(hook: (shown: Shown) => T, first: Shown) {
		const renders: T[] = [];
		function Host(props: { readonly shown: Shown }) {
			renders.push(hook(props.shown));
			return null;
		}
		const root = createRoot(document.createElement("div"));
		const show = (shown: Shown) =>
			act(async () =>
				root.render(
					<SharingProvider
						client={shown.client}
						scope={shown.scope}
						intentStore={store}
						onInvitationIssued={() => ({ copyLink: () => undefined })}
					>
						<Host shown={shown} />
					</SharingProvider>,
				),
			);
		await show(first);
		return {
			renders,
			current: () => renders.at(-1) as T,
			show,
			unmount: () => act(async () => root.unmount()),
		};
	}

	const invitation = {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "email", email: "a@example.test" },
		role: "viewer",
		expiresAt: new Date("2030-01-01T00:00:00.000Z"),
	} as const;
	const issued = {
		...APPLIED,
		invitation: { id: "inv_1", token: "tok_1" },
	} as typeof APPLIED;

	const fenced = { status: "blocked", reason: "RESOURCE_UNAVAILABLE" } as const;
	const grant = {
		kind: "grantRole",
		resource: project,
		subject: { type: "user", id: "editor" },
		role: "viewer",
	} as const;

	for (const next of [
		...switches,
		{ name: "client", scope, resource: project, other: true },
	] as (Omit<Shown, "client"> & { name: string; other?: true })[]) {
		test(`useSharingMutations: another ${next.name}`, async () => {
			const held = deferred<typeof APPLIED>();
			const client = scriptedClient([issued, held.promise]);
			const permissions = spyOn(client, "permissions");
			const hook = await consumer((shown) => useSharingMutations(shown.resource), {
				scope,
				resource: project,
				client,
			});
			const old = hook.current();
			await act(async () => void (await old.submit(invitation)));
			expect(hook.current().outcome).toMatchObject({ invitation: { delivery: "copy_available" } });
			let pending: Promise<unknown> | undefined;
			await act(async () => {
				pending = old.submit({ ...invitation, role: "editor" });
				// Sent before the switch, or the fence would stop it.
				while (client.sent.length < 2) await new Promise((resolve) => setTimeout(resolve, 1));
			});
			expect(hook.current().busy).toBe(true);

			hook.renders.length = 0;
			await hook.show({ ...next, client: next.other ? scriptedClient() : client });
			expect(hook.renders.length).toBeGreaterThan(0);
			await act(async () => {
				held.resolve(issued);
				await pending;
			});
			// Callbacks a consumer kept from the earlier view change nothing here either.
			permissions.mockClear();
			await act(async () => {
				old.clearOutcome();
				for (const call of [
					old.submit({ ...invitation, role: "owner" }),
					old.retry("i1"),
					old.reconcile("i1"),
					old.abandon("i1"),
					old.release("i1"),
				])
					expect(await call).toEqual(fenced);
			});
			expect(client.sent).toHaveLength(2);
			expect(permissions).not.toHaveBeenCalled();
			expect(hook.renders.map(({ busy, outcome }) => [busy, outcome])).toEqual(
				hook.renders.map(() => [false, undefined]),
			);

			// Back in the first view: its earlier outcome is not shown again.
			hook.renders.length = 0;
			await hook.show({ scope, resource: project, client });
			for (const { busy, outcome } of hook.renders)
				expect([busy, outcome]).toEqual([false, undefined]);

			// Its earlier callbacks stay retired: they neither send nor touch what this view shows.
			await act(async () => void (await hook.current().abandon("missing")));
			const shown = hook.current().outcome;
			expect(shown).toMatchObject({ reason: "NOT_FOUND" });
			await act(async () => {
				old.clearOutcome();
				expect(await old.submit({ ...invitation, role: "owner" })).toEqual(fenced);
			});
			expect(hook.current().outcome).toBe(shown as NonNullable<typeof shown>);
			expect(hook.current().busy).toBe(false);
			expect(client.sent).toHaveLength(2);
			await hook.unmount();
		});
	}

	test("a kept submit sends nothing from the switching render's layout effect", async () => {
		const client = scriptedClient();
		const kept: { submit?: ReturnType<typeof useSharingMutations>["submit"] } = {};
		const answers: Promise<unknown>[] = [];
		const hook = await consumer(
			(shown) => {
				const mutations = useSharingMutations(shown.resource);
				useLayoutEffect(() => {
					if (kept.submit !== undefined) answers.push(kept.submit(invitation));
				}, [shown]);
				return mutations;
			},
			{ scope, resource: project, client },
		);
		kept.submit = hook.current().submit;
		await hook.show({ scope: { ...scope, policy: "p2" }, resource: project, client });
		expect(await Promise.all(answers)).toEqual([fenced]);
		expect(client.sent).toHaveLength(0);
		await hook.unmount();
	});

	test("a mutation started in the new view's layout effect is shown", async () => {
		const client = scriptedClient();
		let started: Promise<unknown> | undefined;
		const hook = await consumer(
			(shown) => {
				const mutations = useSharingMutations(shown.resource);
				useLayoutEffect(() => {
					if (shown.resource === project2) started = mutations.abandon("missing");
				}, [shown]);
				return mutations;
			},
			{ scope, resource: project, client },
		);
		await hook.show({ scope, resource: project2, client });
		await act(async () => void (await started));
		expect(hook.current().outcome).toMatchObject({ reason: "NOT_FOUND" });
		expect(hook.current().busy).toBe(false);
		await hook.unmount();
	});

	test("mounting useSharingMutations renders no extra time", async () => {
		// The provider's listing is the only reason to render again, and it lists nothing new here.
		const never = { ...store, entries: () => new Promise<never>(() => undefined) };
		let renders = 0;
		function Host() {
			useSharingMutations(project);
			renders += 1;
			return null;
		}
		const root = createRoot(document.createElement("div"));
		await act(async () =>
			root.render(
				<SharingProvider client={scriptedClient()} scope={scope} intentStore={never}>
					<Host />
				</SharingProvider>,
			),
		);
		expect(renders).toBe(1);
		await act(async () => root.unmount());
	});

	test("a kept clearOutcome does not clear the next view's outcome", async () => {
		const client = scriptedClient();
		const hook = await consumer((shown) => useSharingMutations(shown.resource), {
			scope,
			resource: project,
			client,
		});
		const old = hook.current();
		await hook.show({ scope, resource: project2, client });
		await act(async () => void (await hook.current().abandon("missing")));
		expect(hook.current().outcome).toMatchObject({ status: "blocked" });
		await act(async () => old.clearOutcome());
		expect(hook.current().outcome).toMatchObject({ status: "blocked" });
		await hook.unmount();
	});

	/** Audit pages named after who asked; reads after `hold()` wait for `release()`. */
	function auditClient(name: string) {
		const reads: { resource: string; cursor: string | undefined; limit: number | undefined }[] = [];
		let gate: ReturnType<typeof deferred<undefined>> | undefined;
		const client: SharingKitClient = {
			...scriptedClient(),
			async auditHistory({ resource, cursor, limit }) {
				reads.push({ resource: resource.id, cursor, limit });
				const id = `${name}-${reads.length}`;
				await gate?.promise;
				return {
					ok: true,
					code: "LISTED",
					page: {
						resource,
						exhausted: false,
						nextCursor: `cursor-${id}`,
						events: [
							{
								id,
								tenantId: "tenant_a",
								resourceType: resource.type,
								resourceId: resource.id,
								actor: { type: "user", id: "owner" },
								action: "member.granted",
								occurredAt: new Date("2025-01-01T00:00:00.000Z"),
							},
						],
					},
				};
			},
		};
		return {
			client,
			reads,
			hold: () => {
				gate = deferred<undefined>();
			},
			release: () => {
				gate?.resolve(undefined);
				gate = undefined;
			},
		};
	}
	type Audit = ReturnType<typeof useAuditLog>;
	const ids = ({ state }: Audit) =>
		state.status === "ready" ? state.events.map((event) => event.id) : state.status;

	for (const next of [
		...switches,
		{ name: "client", scope, resource: project, other: true },
		{ name: "page size", scope, resource: project, pageSize: 5 },
	] as (Omit<Shown, "client"> & { name: string; other?: true })[]) {
		test(`useAuditLog: another ${next.name}`, async () => {
			const audit = auditClient("first");
			const target = next.other ? auditClient("second") : audit;
			const hook = await consumer((shown) => useAuditLog(shown.resource, shown.pageSize), {
				scope,
				resource: project,
				client: audit.client,
			});
			expect(ids(hook.current())).toEqual(["first-1"]);
			const old = hook.current();
			// An older page is still on its way when the view changes.
			audit.hold();
			await act(async () => old.loadMore());
			expect(audit.reads).toHaveLength(2);
			if (target !== audit) target.hold();
			const before = target.reads.length;

			hook.renders.length = 0;
			await hook.show({ ...next, client: target.client });
			// The new read is held, so every render so far belongs to the switch.
			expect(hook.renders.length).toBeGreaterThan(0);
			expect(hook.renders.map(ids)).toEqual(hook.renders.map(() => "loading"));
			expect(target.reads.slice(before)).toEqual([
				{ resource: next.resource.id, cursor: undefined, limit: next.pageSize ?? 20 },
			]);
			// Callbacks kept from the earlier view read nothing and leave the new read running.
			const reads = [audit.reads.length, target.reads.length];
			await act(async () => {
				old.loadMore();
				old.reload();
			});
			expect([audit.reads.length, target.reads.length]).toEqual(reads);
			await act(async () => {
				audit.release();
				target.release();
			});
			const name = target === audit ? "first" : "second";
			expect(ids(hook.current())).toEqual([`${name}-${before + 1}`]);
			await hook.unmount();
		});
	}

	test("useAuditLog: callbacks kept from the earlier view read nothing from a layout effect", async () => {
		const audit = auditClient("log");
		let kept: Audit | undefined;
		const issuedReads: number[] = [];
		const hook = await consumer(
			(shown) => {
				const log = useAuditLog(shown.resource);
				useLayoutEffect(() => {
					if (kept === undefined) return;
					const before = audit.reads.length;
					kept.loadMore();
					kept.reload();
					issuedReads.push(audit.reads.length - before);
				}, [shown]);
				return log;
			},
			{ scope, resource: project, client: audit.client },
		);
		kept = hook.current();
		expect(ids(kept)).toEqual(["log-1"]);
		await hook.show({ scope, resource: project2, client: audit.client });
		expect(issuedReads).toEqual([0]);
		expect(audit.reads.map((read) => read.resource)).toEqual(["project_1", "project_2"]);
		expect(ids(hook.current())).toEqual(["log-2"]);
		await hook.unmount();
	});

	/** Mount `Panel` with the resource as its key, so each switch unmounts one and mounts another. */
	function keyedPanels(
		Panel: (props: { readonly resource: SharingResource }) => null,
		client: SharingKitClient,
		extra: Partial<SharingProviderProps> = {},
	) {
		const root = createRoot(document.createElement("div"));
		const intents = createMemoryIntentStore();
		const show = (resource: SharingResource) =>
			act(async () =>
				root.render(
					<SharingProvider
						client={client}
						scope={scope}
						intentStore={intents}
						retryWindow={{ serverRetentionMs: 86_400_000 }}
						{...extra}
					>
						<Panel key={resource.id} resource={resource} />
					</SharingProvider>,
				),
			);
		return { show, intents, unmount: () => act(async () => root.unmount()) };
	}

	test("useSharingMutations: methods kept from an unmounted panel do nothing, also back on its resource", async () => {
		const client = scriptedClient([new Error("lost")]);
		const asked: string[] = [];
		let latest: ReturnType<typeof useSharingMutations> | undefined;
		let kept: typeof latest;
		const early: Promise<unknown>[] = [];
		const { show, intents, unmount } = keyedPanels(
			({ resource }) => {
				latest = useSharingMutations(resource);
				useLayoutEffect(() => {
					if (kept !== undefined) early.push(kept.submit({ ...grant, role: "editor" }));
				}, []);
				return null;
			},
			client,
			{
				resolveOutcome: () => {
					asked.push("resolve");
					return "applied";
				},
				acknowledgeDuplicateRisk: () => {
					asked.push("acknowledge");
					return true;
				},
			},
		);
		await show(project);
		const old = latest as NonNullable<typeof latest>;
		let sent: unknown;
		await act(async () => {
			sent = await old.submit(grant);
		});
		const id = (sent as { intentId: string }).intentId;
		const before = await intents.read(id);
		expect(before).not.toBeNull();
		kept = old;
		await show(project2);
		await show(project);
		await act(async () => {
			for (const call of [
				...early,
				old.submit({ ...grant, role: "editor" }),
				old.retry(id),
				old.reconcile(id),
				old.abandon(id),
				old.release(id),
			])
				expect(await call).toEqual(fenced);
		});
		expect(early).toHaveLength(2);
		expect(client.sent).toHaveLength(1);
		expect(asked).toEqual([]);
		expect(await intents.read(id)).toBe(before);
		// The panel on screen still acts on the same intent.
		await act(async () => void (await latest?.reconcile(id)));
		expect(latest?.outcome).toMatchObject({ status: "applied" });
		await unmount();
	});

	test("useAuditLog: callbacks kept from an unmounted panel read nothing, also from a layout effect", async () => {
		const audit = auditClient("log");
		let latest: Audit | undefined;
		let kept: Audit | undefined;
		const during: number[] = [];
		const use = (log: Audit) => {
			const before = audit.reads.length;
			log.loadMore();
			log.reload();
			return audit.reads.length - before;
		};
		const { show, unmount } = keyedPanels(({ resource }) => {
			latest = useAuditLog(resource);
			useLayoutEffect(() => {
				if (kept !== undefined) during.push(use(kept));
			}, []);
			return null;
		}, audit.client);
		await show(project);
		kept = latest as Audit;
		expect(ids(kept)).toEqual(["log-1"]);
		await show(project2);
		await show(project);
		expect(during).toEqual([0, 0]);
		await act(async () => {
			expect(use(kept as Audit)).toBe(0);
		});
		expect(audit.reads.map((read) => read.resource)).toEqual([
			"project_1",
			"project_2",
			"project_1",
		]);
		expect(ids(latest as Audit)).toEqual(["log-3"]);
		await unmount();
	});

	test("mounting useAuditLog renders again only for its answer", async () => {
		const audit = auditClient("log");
		audit.hold();
		let renders = 0;
		const { show, unmount } = keyedPanels(({ resource }) => {
			useAuditLog(resource);
			renders += 1;
			return null;
		}, audit.client);
		await show(project);
		expect(audit.reads).toHaveLength(1);
		expect(renders).toBe(1);
		await act(async () => audit.release());
		expect(renders).toBe(2);
		await unmount();
	});

	test("useAuditLog: one page is asked for once, and an older loadMore cannot replace it", async () => {
		const audit = auditClient("log");
		const hook = await consumer((shown) => useAuditLog(shown.resource), {
			scope,
			resource: project,
			client: audit.client,
		});
		const first = hook.current();
		await act(async () => {
			first.loadMore();
			first.loadMore();
		});
		expect(audit.reads).toHaveLength(2);
		expect(ids(hook.current())).toEqual(["log-1", "log-2"]);
		await act(async () => first.loadMore());
		expect(audit.reads).toHaveLength(2);
		await act(async () => hook.current().loadMore());
		expect(ids(hook.current())).toEqual(["log-1", "log-2", "log-3"]);
		await hook.unmount();
	});

	test("useAuditLog and useSharingMutations work under Strict Mode", async () => {
		const audit = auditClient("log");
		let latest: { log: Audit; mutations: ReturnType<typeof useSharingMutations> } | undefined;
		function Host() {
			latest = { log: useAuditLog(project), mutations: useSharingMutations(project) };
			return null;
		}
		const root = createRoot(document.createElement("div"));
		await act(async () =>
			root.render(
				<StrictMode>{provided(<Host />, { ...scriptedClient(), ...audit.client })}</StrictMode>,
			),
		);
		expect(latest?.log.state.status).toBe("ready");
		await act(async () => latest?.log.loadMore());
		expect(latest?.log.state).toMatchObject({ status: "ready", loadingMore: false });
		await act(async () => void (await latest?.mutations.abandon("missing")));
		expect(latest?.mutations.outcome).toMatchObject({ reason: "NOT_FOUND" });
		await act(async () => root.unmount());
	});

	test("useAuditLog: a loadMore kept from before a reload reads nothing", async () => {
		const audit = auditClient("log");
		const hook = await consumer((shown) => useAuditLog(shown.resource), {
			scope,
			resource: project,
			client: audit.client,
		});
		const old = hook.current();
		await act(async () => old.reload());
		expect(ids(hook.current())).toEqual(["log-2"]);
		await act(async () => old.loadMore());
		expect(audit.reads).toHaveLength(2);
		await act(async () => hook.current().loadMore());
		expect(ids(hook.current())).toEqual(["log-2", "log-3"]);
		expect(audit.reads[2]?.cursor).toBe("cursor-log-2");
		await hook.unmount();
	});
});
