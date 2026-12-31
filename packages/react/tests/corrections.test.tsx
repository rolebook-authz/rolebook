import "./setup-dom.js";
import { afterEach, describe, expect, test } from "bun:test";
import { createSharingClient, type WireMutationResult } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import * as React from "react";
import {
	act,
	Fragment,
	type ReactNode,
	startTransition,
	StrictMode,
	useEffect,
	useLayoutEffect,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { createFixture, editor, owner } from "../../client/tests/fixture.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore, type IntentStore } from "../src/core/intent-store.js";
import type { RetryCommandStore, SharingMutationOutcome } from "../src/core/mutations.js";
import { scopeKey } from "../src/core/scope.js";
import {
	AuditLog,
	IntentPanel,
	InviteMember,
	MembersList,
	OwnershipTransfer,
	type SharingContextValue,
	SharingProvider,
	type SharingProviderProps,
	useAnnouncer,
	useAuditLog,
	useSharingAccess,
	useSharingContext,
	useSharingMutations,
} from "../src/index.js";
import { deferred, httpError, project, scope } from "./helpers.js";
import { fallbackShown, suspendable } from "./suspense.js";

const actions = {
	members: "manage_members",
	invitations: "manage_invitations",
	ownership: "transfer_ownership",
} as const;
const roles = [
	{ value: "viewer", label: "Viewer" },
	{ value: "editor", label: "Editor" },
];
const project2 = { type: "project", id: "project_2" };

/**
 * The real server and client over one fixture. `who` is the credential the client sends now
 * (as a session cookie would be); `holdReads()` parks every later `describeAccess` until released;
 * `invitations` toggles the server's invitation permission as seen through `permissions()`;
 * `executeAnswers` scripts `execute` (a promise holds it in flight).
 */
function liveClient() {
	const fixture = createFixture();
	const who = { current: owner as { type: string; id: string } };
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context(who.current),
	});
	const real = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: (input, init) => handler(new Request(input, init)),
	});
	let gate: Promise<void> | undefined;
	let open: (() => void) | undefined;
	const state = {
		who,
		reads: 0,
		sent: [] as unknown[],
		invitations: true,
		executeAnswers: [] as (WireMutationResult | Promise<WireMutationResult>)[],
		holdReads() {
			gate = new Promise((resolve) => {
				open = resolve;
			});
		},
		releaseReads() {
			open?.();
			gate = undefined;
		},
	};
	const client: SharingKitClient = {
		describeAccess: async (input) => {
			state.reads += 1;
			if (gate !== undefined) await gate;
			return real.describeAccess(input);
		},
		permissions: async (input) => {
			const result = await real.permissions(input);
			if (state.invitations || !result.ok) return result;
			return {
				...result,
				permissions: {
					...result.permissions,
					allowed: { ...result.permissions.allowed, manage_invitations: false },
					decisions: { ...result.permissions.decisions, manage_invitations: { allowed: false } },
				},
			};
		},
		auditHistory: (input) => real.auditHistory(input),
		execute: async (command) => {
			state.sent.push(command);
			const answer = state.executeAnswers.shift();
			return answer === undefined ? real.execute(command) : answer;
		},
	};
	return { client, state };
}

let root: Root | undefined;
let container: HTMLElement | undefined;

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	root = undefined;
});

async function settle(): Promise<void> {
	for (let index = 0; index < 6; index += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
		});
	}
}

async function render(node: ReactNode): Promise<HTMLElement> {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () => root?.render(node));
	await settle();
	return container;
}

async function rerender(node: ReactNode): Promise<void> {
	await act(async () => root?.render(node));
	await settle();
}

function button(within: Element, name: string): HTMLButtonElement {
	const found = [...within.querySelectorAll("button")].find(
		(element) => element.textContent === name,
	);
	if (found === undefined) throw new Error(`no button "${name}" in: ${within.textContent}`);
	return found;
}

function hasButton(within: Element, name: string): boolean {
	return [...within.querySelectorAll("button")].some((element) => element.textContent === name);
}

function labelled(within: Element, text: string): HTMLElement {
	const label = [...within.querySelectorAll("label")].find(
		(element) => element.textContent === text,
	);
	const control = label === undefined ? null : within.querySelector(`[id="${label.htmlFor}"]`);
	if (control === null) throw new Error(`no control labelled "${text}"`);
	return control as HTMLElement;
}

async function click(element: HTMLElement): Promise<void> {
	await act(async () => element.click());
	await settle();
}

/** Set a value the way a user does, past React's value tracker. */
async function setValue(input: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
	let prototype: object | null = Object.getPrototypeOf(input);
	let setter: ((this: HTMLElement, value: string) => void) | undefined;
	while (prototype !== null && setter === undefined) {
		setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
		prototype = Object.getPrototypeOf(prototype);
	}
	await act(async () => {
		input.focus();
		setter?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
		input.dispatchEvent(new Event("change", { bubbles: true }));
		input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
	});
	await settle();
}

const captured: { context?: SharingContextValue } = {};
function Capture(): ReactNode {
	captured.context = useSharingContext();
	return null;
}

function view(
	client: SharingKitClient,
	children: ReactNode,
	extra: Partial<SharingProviderProps> & { store?: IntentStore } = {},
): ReactNode {
	const { store, ...rest } = extra;
	return (
		<SharingProvider
			client={client}
			scope={scope}
			actions={actions}
			intentStore={store ?? sharedStore}
			{...rest}
		>
			<Capture />
			{children}
		</SharingProvider>
	);
}
let sharedStore = createMemoryIntentStore();
afterEach(() => {
	sharedStore = createMemoryIntentStore();
});

describe("B1: a re-read keeps controls mounted, focused and disabled", () => {
	test("the focused Save button and other drafts survive the stale re-read after a save", async () => {
		const { client, state } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		const list = page.querySelector("section[data-rolebook-members]") as HTMLElement;
		await setValue(labelled(list, "Role for user:viewer") as HTMLSelectElement, "editor");
		// A draft on another row that must survive the re-read.
		await setValue(labelled(list, "Role for user:editor") as HTMLSelectElement, "viewer");
		const save = button(list, "Save changes for user:viewer");
		save.focus();
		state.holdReads();
		await click(save);
		// The save applied; its re-read is held: the description is stale.
		expect(state.sent).toHaveLength(1);
		expect(list.textContent).toContain("Showing the last known access");
		expect(save.isConnected).toBe(true);
		expect(document.activeElement).toBe(save);
		expect(save.getAttribute("aria-disabled")).toBe("true");
		expect(button(list, "Remove user:editor").getAttribute("aria-disabled")).toBe("true");
		expect((labelled(list, "Role for user:editor") as HTMLSelectElement).value).toBe("viewer");
		// Activating a disabled action sends nothing.
		await click(button(list, "Remove user:editor"));
		expect(page.querySelector("dialog")).toBeNull();
		state.releaseReads();
		await settle();
		expect(list.textContent).not.toContain("Showing the last known access");
		expect(save.isConnected).toBe(true);
		expect(document.activeElement).toBe(save);
		expect((labelled(list, "Role for user:viewer") as HTMLSelectElement).value).toBe("editor");
		expect(button(list, "Remove user:editor").getAttribute("aria-disabled")).toBeNull();
	});

	test("a recipient is a visible person or a typed address, never a hidden earlier choice", async () => {
		const { client, state } = liveClient();
		const directory = async () => [
			{ subject: { type: "user", id: "invitee" }, label: "Ivy Invitee" },
		];
		const page = await render(
			view(client, <InviteMember resource={project} roles={roles} />, {
				searchDirectory: directory,
				onInvitationIssued: () => undefined,
			}),
		);
		const invite = page.querySelector("section[data-rolebook-invite]") as HTMLElement;
		const pick = async () => {
			await click(button(invite, "Search"));
			const radio = labelled(invite, "Ivy Invitee") as HTMLInputElement;
			await click(radio);
			expect(radio.checked).toBe(true);
			return radio;
		};
		// Typing an address replaces a chosen person.
		const radio = await pick();
		await setValue(labelled(invite, "Email address") as HTMLInputElement, "new@example.test");
		expect(radio.checked).toBe(false);
		await click(button(invite, "Send invitation"));
		expect(state.sent).toHaveLength(1);
		expect(state.sent[0]).toMatchObject({
			recipient: { type: "email", email: "new@example.test" },
		});

		// A stale re-read keeps the picker and its visible choice.
		await pick();
		state.holdReads();
		await act(async () => void captured.context?.access.invalidate(scope, project));
		await settle();
		expect((labelled(invite, "Ivy Invitee") as HTMLInputElement).checked).toBe(true);
		expect(button(invite, "Send invitation").getAttribute("aria-disabled")).toBe("true");
		await click(button(invite, "Send invitation"));
		expect(state.sent).toHaveLength(1);
		state.releaseReads();
		await settle();

		// The form disappears (invitations no longer allowed), then returns: the choice is gone.
		state.invitations = false;
		await act(async () => void captured.context?.access.invalidate(scope, project));
		await settle();
		expect(invite.querySelector("form")).toBeNull();
		state.invitations = true;
		await act(async () => void captured.context?.access.invalidate(scope, project));
		await settle();
		expect(invite.querySelector("form")).not.toBeNull();
		await click(button(invite, "Send invitation"));
		expect(invite.querySelector("[role=alert][data-rolebook-alert]")?.textContent).toBe(
			"Choose a person or enter an email address.",
		);
		expect(state.sent).toHaveLength(1);
	});
});

describe("B2: views are fenced by actor, tenant, policy, context and resource", () => {
	test("an applied invitation's copy link and announcement do not survive a scope change", async () => {
		const { client } = liveClient();
		const handoffs: string[] = [];
		const props = {
			// The fixture server's clock: the default expiry must fall inside its invitation lifetime.
			now: () => Date.parse("2025-01-01T00:00:00.000Z"),
			onInvitationIssued: () => ({ copyLink: () => void handoffs.push("copied") }),
		};
		const page = await render(
			view(client, <InviteMember resource={project} roles={roles} />, props),
		);
		const invite = () => page.querySelector("section[data-rolebook-invite]") as HTMLElement;
		await setValue(labelled(invite(), "Email address") as HTMLInputElement, "a@example.test");
		await click(button(invite(), "Send invitation"));
		expect(hasButton(invite(), "Copy invitation link")).toBe(true);
		for (const next of [
			{ ...scope, actor: "user:someone-else" },
			{ ...scope, policy: "p2" },
			{ ...scope, context: "mfa" },
		]) {
			await rerender(
				view(client, <InviteMember resource={project} roles={roles} />, { ...props, scope: next }),
			);
			const section = page.querySelector("section[data-rolebook-invite]");
			if (section !== null) {
				expect(hasButton(section, "Copy invitation link")).toBe(false);
				expect(section.querySelector("output[data-rolebook-status]")?.textContent ?? "").toBe("");
			}
		}
		expect(handoffs).toEqual([]);
	});

	test("an outcome that arrives after the actor changed is neither announced nor offered", async () => {
		const { client, state } = liveClient();
		const held = deferred<WireMutationResult>();
		state.executeAnswers.push(held.promise);
		const props = { onInvitationIssued: () => ({ copyLink: () => undefined }) };
		const page = await render(
			view(client, <InviteMember resource={project} roles={roles} />, props),
		);
		const invite = page.querySelector("section[data-rolebook-invite]") as HTMLElement;
		await setValue(labelled(invite, "Email address") as HTMLInputElement, "a@example.test");
		await click(button(invite, "Send invitation"));
		expect(state.sent).toHaveLength(1);
		await rerender(
			view(client, <InviteMember resource={project} roles={roles} />, {
				...props,
				scope: { ...scope, actor: "user:someone-else" },
			}),
		);
		held.resolve({
			ok: true,
			code: "APPLIED",
			sharingRevision: "9",
			invitation: { id: "inv_late", token: "tok_late" },
		});
		await settle();
		expect(page.textContent).not.toContain("Copy invitation link");
		expect(page.textContent).not.toContain("Invitation created.");
		expect(document.body.innerHTML).not.toContain("tok_late");
	});

	test("a transfer confirmation opened for one resource never transfers another", async () => {
		const { client, state } = liveClient();
		const page = await render(
			view(client, <OwnershipTransfer resource={project} formerOwnerRoles={roles} />),
		);
		const transfer = page.querySelector("section[data-rolebook-transfer]") as HTMLElement;
		await setValue(labelled(transfer, "New owner's user ID") as HTMLInputElement, "editor");
		await click(button(transfer, "Transfer ownership"));
		const dialog = page.querySelector("dialog") as HTMLDialogElement;
		expect(dialog.open).toBe(true);
		const confirm = button(dialog, "Transfer ownership");
		await rerender(
			view(client, <OwnershipTransfer resource={project2} formerOwnerRoles={roles} />),
		);
		expect(page.querySelector("dialog")).toBeNull();
		// Even a stale reference to the old confirm button sends nothing.
		await click(confirm);
		expect(state.sent).toHaveLength(0);
	});

	test("a removal confirmation sends exactly the member and resource it was opened for", async () => {
		const { client, state } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		await click(button(page, "Remove user:viewer"));
		const dialog = page.querySelector("dialog") as HTMLDialogElement;
		await click(button(dialog, "Remove user:viewer"));
		expect(state.sent).toEqual([
			expect.objectContaining({
				kind: "revokeMember",
				resource: project,
				subject: { type: "user", id: "viewer" },
			}),
		]);
	});
});

describe("B3: a late invalidation never refills the old scope under the new credential", () => {
	test("A's mutation settling after a switch to B leaves A's cache empty", async () => {
		const { client, state } = liveClient();
		const held = deferred<WireMutationResult>();
		state.executeAnswers.push(held.promise);
		const a = scope;
		const b = { ...scope, actor: "user:editor" };
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		await click(button(page, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		expect(state.sent).toHaveLength(1);
		// The session changes to the editor, and the application passes the new scope.
		state.who.current = editor;
		await rerender(view(client, <MembersList resource={project} roles={roles} />, { scope: b }));
		const access = captured.context?.access;
		const readsBefore = state.reads;
		held.resolve({ ok: true, code: "APPLIED", sharingRevision: "2" });
		await settle();
		// No read under the editor's credential was stored under the owner's key.
		expect(state.reads).toBe(readsBefore);
		expect(access?.get(scopeKey(a, project)).status).toBe("loading");
	});
});

describe("a replaced actor or tenant never reaches the next one's callbacks", () => {
	const invitation = {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "email", email: "a@example.test" },
		role: "viewer",
		expiresAt: new Date("2025-01-02T00:00:00.000Z"),
	} as const;
	const issued: WireMutationResult = {
		ok: true,
		code: "APPLIED",
		sharingRevision: "9",
		invitation: { id: "inv_late", token: "tok_late" },
	};
	const tenantA = scope;
	const tenantB = { ...scope, tenant: "tenant_b" };

	/** Every application callback of one identity, recording what reaches it. */
	function callbacks(name: string, reached: string[]) {
		let keys = 0;
		const log = (what: string) => void reached.push(`${name}:${what}`);
		return {
			onInvitationIssued: ({ token }: { token: string }) => log(`issued ${token}`),
			resolveOutcome: () => {
				log("resolve");
				return "applied" as const;
			},
			acknowledgeDuplicateRisk: () => {
				log("acknowledge");
				return true;
			},
			newKey: () => {
				log("key");
				return `${name}-key-${++keys}`;
			},
			retryCommands: {
				save: () => log("save"),
				load: () => {
					log("load");
					return undefined;
				},
				delete: () => log("delete"),
			},
		};
	}

	for (const next of [tenantB, { ...scope, actor: "user:someone-else" }]) {
		test(`a late invitation is not handed to ${next.tenant} ${next.actor}`, async () => {
			const { client, state } = liveClient();
			const held = deferred<WireMutationResult>();
			state.executeAnswers.push(held.promise);
			const reached: string[] = [];
			const a = callbacks("a", reached);
			const b = callbacks("b", reached);
			await render(view(client, null, { scope: tenantA, ...a }));
			const old = captured.context as SharingContextValue;
			const outcome = old.runner.submit(tenantA, invitation);
			await settle();
			expect(reached).toEqual(["a:key", "a:save"]);
			reached.length = 0;
			await rerender(view(client, null, { scope: next, ...b }));
			expect(captured.context?.runner).not.toBe(old.runner);
			held.resolve(issued);
			expect(await outcome).toMatchObject({
				status: "applied",
				invitation: { delivery: "failed", invitationId: "inv_late" },
			});
			// The settled command left the store it was saved in; nothing reached the next identity.
			expect(reached).toEqual(["a:delete"]);
		});
	}

	const fenced = { status: "blocked", reason: "SCOPE_CHANGED" } as const;

	test("a replaced runner does nothing more, and reaches no callback of either identity", async () => {
		const { client, state } = liveClient();
		const lost = Promise.reject(new Error("lost"));
		lost.catch(() => undefined);
		state.executeAnswers.push(lost);
		const reached: string[] = [];
		await render(view(client, null, { scope: tenantA, ...callbacks("a", reached) }));
		const old = (captured.context as SharingContextValue).runner;
		const sent = await old.submit(tenantA, invitation);
		expect(sent.status).toBe("unknown");
		const id = (sent as { intentId: string }).intentId;
		await rerender(view(client, null, { scope: tenantB, ...callbacks("b", reached) }));
		reached.length = 0;
		const [before, sends] = [await sharedStore.read(id), state.sent.length];
		for (const call of [
			old.retry(tenantA, project, id),
			old.reconcile(tenantA, project, id),
			old.abandon(tenantA, project, id),
			old.release(tenantA, project, id),
			old.submit(tenantA, { ...invitation, role: "editor" }),
		])
			expect(await call).toEqual(fenced);
		expect(reached).toEqual([]);
		expect(state.sent).toHaveLength(sends);
		expect(await sharedStore.read(id)).toBe(before);
	});

	test("a submission still saving its command when the tenant changes is never sent", async () => {
		const { client, state } = liveClient();
		const reached: string[] = [];
		const saving = deferred<undefined>();
		const a = callbacks("a", reached);
		const retryCommands = { ...a.retryCommands, save: () => saving.promise };
		await render(view(client, null, { scope: tenantA, ...a, retryCommands }));
		const outcome = captured.context?.runner.submit(tenantA, invitation);
		await settle();
		expect(await sharedStore.entries()).toHaveLength(1);
		reached.length = 0;
		await rerender(view(client, null, { scope: tenantB, ...callbacks("b", reached) }));
		saving.resolve(undefined);
		expect(await outcome).toEqual(fenced);
		expect(state.sent).toHaveLength(0);
		expect(await sharedStore.entries()).toEqual([]);
		expect(reached).toEqual(["a:delete"]);
	});

	for (const asked of ["resolveOutcome", "acknowledgeDuplicateRisk"] as const) {
		test(`${asked} answered after the tenant changed clears nothing`, async () => {
			const { client, state } = liveClient();
			const lost = Promise.reject(new Error("lost"));
			lost.catch(() => undefined);
			state.executeAnswers.push(lost);
			const answer = deferred<never>();
			let calls = 0;
			const ask = () => {
				calls += 1;
				return answer.promise;
			};
			await render(view(client, null, { scope: tenantA, ...callbacks("a", []), [asked]: ask }));
			const old = (captured.context as SharingContextValue).runner;
			const { intentId } = (await old.submit(tenantA, invitation)) as { intentId: string };
			if (asked === "acknowledgeDuplicateRisk") await old.abandon(tenantA, project, intentId);
			const before = await sharedStore.read(intentId);
			expect(before).not.toBeNull();
			const outcome =
				asked === "resolveOutcome"
					? old.reconcile(tenantA, project, intentId)
					: old.release(tenantA, project, intentId);
			await settle();
			expect(calls).toBe(1);
			await rerender(view(client, null, { scope: tenantB, ...callbacks("b", []) }));
			answer.resolve((asked === "resolveOutcome" ? "not_applied" : true) as never);
			expect(await outcome).toMatchObject(
				asked === "resolveOutcome"
					? { status: "unknown", code: "UNRESOLVED" }
					: { status: "blocked", reason: "ACKNOWLEDGEMENT_REQUIRED" },
			);
			expect(await sharedStore.read(intentId)).toBe(before);
		});
	}

	for (const later of ["another store", "no store"] as const) {
		test(`a settled command leaves the store that received it, with ${later} configured since`, async () => {
			const { client, state } = liveClient();
			const held = deferred<WireMutationResult>();
			state.executeAnswers.push(held.promise);
			const calls: string[] = [];
			const commandStore = (name: string): RetryCommandStore => ({
				save: (id) => void calls.push(`${name} save ${id}`),
				load: () => undefined,
				delete: (id) => void calls.push(`${name} delete ${id}`),
			});
			const onInvitationIssued = () => undefined;
			await render(
				view(client, null, { onInvitationIssued, retryCommands: commandStore("first") }),
			);
			const outcome = captured.context?.runner.submit(tenantA, invitation);
			await settle();
			const id = calls[0]?.split(" ")[2];
			await rerender(
				view(client, null, {
					onInvitationIssued,
					...(later === "another store" ? { retryCommands: commandStore("second") } : {}),
				}),
			);
			held.resolve(issued);
			expect(await outcome).toMatchObject({ status: "applied" });
			expect(calls).toEqual([`first save ${id}`, `first delete ${id}`]);
		});
	}

	/** Suspends the render it is part of until `gate` resolves. */
	function Suspended(props: {
		readonly gate: { readonly promise: Promise<undefined>; open: boolean };
	}) {
		if (!props.gate.open) throw props.gate.promise;
		return null;
	}

	for (const [name, next] of [
		["new callbacks of the same identity", tenantA],
		["another tenant", tenantB],
		["another actor", { ...tenantA, actor: "user:someone-else" }],
		["another policy", { ...tenantA, policy: "p2" }],
	] as const) {
		test(`a suspended render with ${name} changes nothing until it is committed`, async () => {
			const { client, state } = liveClient();
			const reached: string[] = [];
			const gateState = deferred<undefined>();
			const gate = { promise: gateState.promise, open: false };
			const first = callbacks("first", reached);
			const list = <MembersList resource={project} roles={roles} />;
			await render(view(client, list, { scope: tenantA, ...first }));
			const old = captured.context as SharingContextValue;
			await act(async () =>
				startTransition(() =>
					root?.render(
						view(
							client,
							<>
								{list}
								<Suspended gate={gate} />
							</>,
							{ scope: next, ...callbacks("next", reached) },
						),
					),
				),
			);
			await settle();

			// Still on screen: its runner sends, reaches its own callbacks and refreshes its own cache.
			state.executeAnswers.push(Promise.resolve(issued));
			const reads = state.reads;
			let outcome: unknown;
			await act(async () => {
				outcome = await old.runner.submit(tenantA, invitation);
			});
			await settle();
			expect(outcome).toMatchObject({ invitation: { delivery: "delivered" } });
			expect(reached).toEqual(["first:key", "first:save", "first:delete", "first:issued tok_late"]);
			expect(state.reads).toBeGreaterThan(reads);

			// Once committed, the new callbacks count, or the old identity is replaced.
			reached.length = 0;
			await act(async () => {
				gate.open = true;
				gateState.resolve(undefined);
			});
			await settle();
			state.executeAnswers.push(
				Promise.resolve({ ...issued, invitation: { id: "inv_2", token: "tok_2" } }),
			);
			let after: unknown;
			await act(async () => {
				after = await old.runner.submit(tenantA, { ...invitation, role: "editor" });
			});
			await settle();
			if (next.tenant === tenantA.tenant && next.actor === tenantA.actor) {
				expect(after).toMatchObject({ invitation: { delivery: "delivered" } });
				expect(reached).toContain("next:issued tok_2");
				expect(reached.some((entry) => entry.startsWith("first:"))).toBe(false);
			} else {
				expect(after).toEqual(fenced);
				expect(reached).toEqual([]);
			}
		});
	}

	test("returning to the first tenant does not revive its replaced runner", async () => {
		const { client, state } = liveClient();
		const held = deferred<WireMutationResult>();
		state.executeAnswers.push(held.promise);
		const reached: string[] = [];
		await render(view(client, null, { scope: tenantA, ...callbacks("a", reached) }));
		const outcome = captured.context?.runner.submit(tenantA, invitation);
		await settle();
		await rerender(view(client, null, { scope: tenantB, ...callbacks("b", reached) }));
		await rerender(view(client, null, { scope: tenantA, ...callbacks("again", reached) }));
		held.resolve(issued);
		expect(await outcome).toMatchObject({ invitation: { delivery: "failed" } });
		expect(reached.filter((entry) => !entry.startsWith("a:"))).toEqual([]);
	});

	test("the same identity keeps its runner and uses its newest callbacks, also once unmounted", async () => {
		for (const last of ["rerender", "unmount"] as const) {
			const { client, state } = liveClient();
			const held = deferred<WireMutationResult>();
			state.executeAnswers.push(held.promise);
			const reached: string[] = [];
			await render(view(client, null, { scope: tenantA, ...callbacks("first", reached) }));
			const runner = captured.context?.runner;
			const outcome = runner?.submit(tenantA, invitation);
			await settle();
			await rerender(
				// A policy change is the same actor and tenant.
				view(client, null, {
					scope: { ...tenantA, policy: "p2" },
					...callbacks("newest", reached),
				}),
			);
			expect(captured.context?.runner).toBe(runner as NonNullable<typeof runner>);
			if (last === "unmount") await act(async () => root?.unmount());
			held.resolve(issued);
			expect(await outcome).toMatchObject({ invitation: { delivery: "delivered" } });
			expect(reached).toContain("newest:issued tok_late");
			sharedStore = createMemoryIntentStore();
		}
	});
});

describe("an unmounted provider, and a command store that changes", () => {
	const invitation = {
		kind: "issueInvitation",
		resource: project,
		recipient: { type: "email", email: "a@example.test" },
		role: "viewer",
		expiresAt: new Date("2025-01-02T00:00:00.000Z"),
	} as const;
	const issued: WireMutationResult = {
		ok: true,
		code: "APPLIED",
		sharingRevision: "9",
		invitation: { id: "inv_1", token: "tok_1" },
	};
	/** What a stopped runner answers. */
	const fenced = { status: "blocked", reason: "SCOPE_CHANGED" } as const;
	/** What a method of a hook that is hidden or unmounted answers, before it reaches the runner. */
	const retired = { status: "blocked", reason: "RESOURCE_UNAVAILABLE" } as const;
	const lost = () => {
		const answer = Promise.reject(new Error("lost"));
		answer.catch(() => undefined);
		return answer;
	};
	const keyed = (key: string, node: ReactNode) => <Fragment key={key}>{node}</Fragment>;
	const runnerNow = () => (captured.context as SharingContextValue).runner;
	const idOf = (outcome: SharingMutationOutcome) => (outcome as { intentId: string }).intentId;

	/** An application command store that logs every call. */
	function commandStore(name: string, log: string[]) {
		const saved = new Map<string, unknown>();
		const store: RetryCommandStore = {
			save: (...input) => {
				log.push(`${name} save/${input.length}`);
				saved.set(input[0], input[1]);
			},
			load: (...input) => {
				log.push(`${name} load/${input.length}`);
				return saved.get(input[0]);
			},
			delete: (...input) => {
				log.push(`${name} delete/${input.length}`);
				saved.delete(input[0]);
			},
		};
		return { store, saved };
	}

	/** An intent store whose next read, or next update before or after its commit, can be held. */
	function heldStore() {
		const inner = createMemoryIntentStore();
		const gates: Partial<Record<"read" | "before" | "after", Promise<unknown>>> = {};
		const pass = async (at: keyof typeof gates) => {
			const gate = gates[at];
			delete gates[at];
			await gate;
		};
		const store: IntentStore = {
			...inner,
			read: async (id) => {
				await pass("read");
				return inner.read(id);
			},
			update: async (id, change) => {
				await pass("before");
				const stored = await inner.update(id, change);
				await pass("after");
				return stored;
			},
		};
		return { inner, store, gates };
	}

	const application = {
		retryWindow: { serverRetentionMs: 86_400_000 },
		onInvitationIssued: () => undefined,
		acknowledgeDuplicateRisk: () => true,
	};

	test("methods kept from an unmounted provider do nothing, also for the same user again", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const { store: retryCommands } = commandStore("s", log);
		const asked: string[] = [];
		const props = {
			...application,
			retryCommands,
			resolveOutcome: () => {
				asked.push("resolve");
				return "applied" as const;
			},
		};
		state.executeAnswers.push(lost());
		await render(keyed("u1", view(client, null, props)));
		const old = runnerNow();
		const id = idOf(await old.submit(scope, invitation));
		await rerender(keyed("u2", view(client, null, props)));
		await rerender(keyed("u1", view(client, null, props)));
		expect(runnerNow()).not.toBe(old);
		const before = await sharedStore.read(id);
		expect(before).not.toBeNull();
		log.length = 0;
		for (const call of [
			old.submit(scope, { ...invitation, role: "editor" }),
			old.retry(scope, project, id),
			old.reconcile(scope, project, id),
			old.abandon(scope, project, id),
			old.release(scope, project, id),
		])
			expect(await call).toEqual(fenced);
		expect(state.sent).toHaveLength(1);
		expect([log, asked]).toEqual([[], []]);
		expect(await sharedStore.read(id)).toBe(before);
		// The provider on screen is not affected.
		expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({ status: "applied" });
	});

	for (const waiting of ["the intent store", "its admission's answer", "the command store"]) {
		test(`a submission waiting for ${waiting} when its provider unmounts is never sent`, async () => {
			const { client, state } = liveClient();
			const { inner, store, gates } = heldStore();
			const gate = deferred<undefined>();
			const log: string[] = [];
			const { store: commands, saved } = commandStore("s", log);
			if (waiting === "the intent store") gates.before = gate.promise;
			if (waiting === "its admission's answer") gates.after = gate.promise;
			const retryCommands: RetryCommandStore = {
				...commands,
				save: async (id, command) => {
					commands.save(id, command);
					if (waiting === "the command store") await gate.promise;
				},
			};
			const props = { ...application, store, retryCommands };
			await render(keyed("u1", view(client, null, props)));
			const outcome = runnerNow().submit(scope, invitation);
			await settle();
			await rerender(keyed("u2", view(client, null, props)));
			gate.resolve(undefined);
			expect(await outcome).toEqual(fenced);
			expect(state.sent).toHaveLength(0);
			expect(await inner.entries()).toEqual([]);
			expect(saved.size).toBe(0);
			expect(log).toEqual(waiting === "the command store" ? ["s save/2", "s delete/1"] : []);
		});
	}

	test("a retry waiting for its record when its provider unmounts loads no command", async () => {
		const { client, state } = liveClient();
		const { inner, store, gates } = heldStore();
		const log: string[] = [];
		const props = { ...application, store, retryCommands: commandStore("s", log).store };
		state.executeAnswers.push(lost());
		await render(keyed("u1", view(client, null, props)));
		const id = idOf(await runnerNow().submit(scope, invitation));
		// This provider has no command in memory, so a retry has to load it.
		await rerender(keyed("u2", view(client, null, props)));
		log.length = 0;
		const before = await inner.read(id);
		const gate = deferred<undefined>();
		gates.read = gate.promise;
		const outcome = runnerNow().retry(scope, project, id);
		await settle();
		await rerender(keyed("u3", view(client, null, props)));
		gate.resolve(undefined);
		expect(await outcome).toEqual(fenced);
		expect(log).toEqual([]);
		expect(state.sent).toHaveLength(1);
		expect(await inner.read(id)).toBe(before);
	});

	test("a write already sent settles after a keyed remount, with its own provider's callbacks", async () => {
		const { client, state } = liveClient();
		const held = deferred<WireMutationResult>();
		state.executeAnswers.push(held.promise);
		const log: string[] = [];
		const members = <MembersList resource={project} roles={roles} />;
		const props = (name: string) => ({
			...application,
			retryCommands: commandStore(name, log).store,
			onInvitationIssued: ({ token }: { token: string }) => void log.push(`${name} ${token}`),
		});
		await render(keyed("owner", view(client, members, props("first"))));
		const { access: before } = captured.context as SharingContextValue;
		expect(before.get(scopeKey(scope, project)).status).toBe("fresh");
		const outcome = runnerNow().submit(scope, invitation);
		await settle();
		expect(state.sent).toHaveLength(1);
		// Another user signs in: the client now sends their credential.
		state.who.current = editor;
		const next = { ...scope, actor: "user:editor" };
		await rerender(keyed("editor", view(client, members, { ...props("second"), scope: next })));
		expect(captured.context?.access).not.toBe(before);
		const reads = state.reads;
		held.resolve(issued);
		expect(await outcome).toMatchObject({
			status: "applied",
			invitation: { delivery: "delivered" },
		});
		await settle();
		expect(log).toEqual(["first save/2", "first delete/1", "first tok_1"]);
		expect(await sharedStore.entries()).toEqual([]);
		// Nothing was read under the new credential, or stored under the previous user's key.
		expect(state.reads).toBe(reads);
		expect(before.get(scopeKey(scope, project)).status).toBe("loading");
	});

	test("a retry after the client and the command store changed loads from the store that saved", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const [first, second] = [commandStore("first", log), commandStore("second", log)];
		state.executeAnswers.push(lost());
		await render(view(client, null, { ...application, retryCommands: first.store }));
		const old = runnerNow();
		const id = idOf(await old.submit(scope, invitation));
		await rerender(view({ ...client }, null, { ...application, retryCommands: second.store }));
		expect(runnerNow()).not.toBe(old);
		state.executeAnswers.push(Promise.resolve(issued));
		expect(await runnerNow().retry(scope, project, id)).toMatchObject({ status: "applied" });
		expect(state.sent).toHaveLength(2);
		expect(log).toEqual(["first save/2", "first load/1", "first delete/1"]);
		expect(first.saved.size).toBe(0);
	});

	test("a reconcile after the client changed and the command store was removed cleans it up once", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const first = commandStore("first", log);
		const props = { ...application, resolveOutcome: () => "applied" as const };
		state.executeAnswers.push(lost());
		await render(view(client, null, { ...props, retryCommands: first.store }));
		const id = idOf(await runnerNow().submit(scope, invitation));
		await rerender(view({ ...client }, null, props));
		expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({ status: "applied" });
		expect(log).toEqual(["first save/2", "first delete/1"]);
		expect(first.saved.size).toBe(0);
		// Nothing is remembered of it: settling the same command again asks no store.
		state.executeAnswers.push(Promise.resolve(issued));
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
		expect(log).toHaveLength(2);
	});

	for (const same of [false, true]) {
		test(`a late settlement keeps the next admission's command in ${same ? "the same" : "another"} store`, async () => {
			const { client, state } = liveClient();
			const { store, gates } = heldStore();
			const log: string[] = [];
			const first = commandStore("first", log);
			const second = same ? first : commandStore("second", log);
			const props = { ...application, store, resolveOutcome: () => "applied" as const };
			const answer = deferred<WireMutationResult>();
			state.executeAnswers.push(answer.promise, lost());
			await render(view(client, null, { ...props, retryCommands: first.store }));
			const settling = runnerNow().submit(scope, invitation);
			await settle();
			expect(state.sent).toHaveLength(1);
			// The settlement commits, but its runner hears of it only later.
			const gate = deferred<undefined>();
			gates.after = gate.promise;
			answer.resolve(issued);
			await settle();
			await rerender(view({ ...client }, null, { ...props, retryCommands: second.store }));
			const next = await runnerNow().submit(scope, invitation);
			expect(next.status).toBe("unknown");
			expect(state.sent).toHaveLength(2);
			log.length = 0;
			gate.resolve(undefined);
			expect(await settling).toMatchObject({ status: "applied" });
			expect(log).toEqual(same ? [] : ["first delete/1"]);
			expect(second.saved.size).toBe(1);
			log.length = 0;
			expect(await runnerNow().reconcile(scope, project, idOf(next))).toMatchObject({
				status: "applied",
			});
			expect(log).toEqual([same ? "first delete/1" : "second delete/1"]);
			expect([first.saved.size, second.saved.size]).toEqual([0, 0]);
		});
	}

	for (const then of ["is sent", "is fenced while it waits"] as const) {
		test(`a submission during a slow delete of its intent's earlier command ${then}`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const { store, saved } = commandStore("s", log);
			const gate = deferred<undefined>();
			const secondSave = deferred<undefined>();
			let slow = true;
			let saves = 0;
			const retryCommands: RetryCommandStore = {
				...store,
				save: async (id, command) => {
					saves += 1;
					store.save(id, command);
					if (saves === 2) await secondSave.promise;
				},
				delete: async (id) => {
					if (slow) {
						slow = false;
						log.push("s deleting");
						await gate.promise;
					}
					store.delete(id);
				},
			};
			const props = { ...application, retryCommands, resolveOutcome: () => "applied" as const };
			await render(keyed("u1", view(client, null, props)));
			state.executeAnswers.push(Promise.resolve(issued), lost());
			const first = runnerNow().submit(scope, invitation);
			await settle();
			const second = runnerNow().submit(scope, invitation);
			await settle();
			// The first is settled, and the second admitted. Its save waits for the delete.
			expect(log).toEqual(["s save/2", "s deleting"]);
			expect(await sharedStore.entries()).toHaveLength(1);
			expect(state.sent).toHaveLength(1);
			if (then !== "is sent") await rerender(keyed("u2", view(client, null, props)));
			gate.resolve(undefined);
			expect(await first).toMatchObject({ status: "applied" });
			if (then === "is sent") {
				// The first is over, but the second still saves its command: nothing else may act on it.
				const [intent] = await runnerNow().unresolved(scope, project);
				expect(intent).toMatchObject({ inFlight: true, retryBlocked: "IN_FLIGHT" });
				const { intentId } = intent as NonNullable<typeof intent>;
				for (const method of ["retry", "reconcile", "abandon"] as const)
					expect(await runnerNow()[method](scope, project, intentId)).toMatchObject({
						status: "blocked",
						reason: "IN_FLIGHT",
					});
				expect(state.sent).toHaveLength(1);
			}
			secondSave.resolve(undefined);
			const outcome = await second;
			if (then !== "is sent") {
				expect(outcome).toEqual(fenced);
				expect(log).toEqual(["s save/2", "s deleting", "s delete/1"]);
				expect(state.sent).toHaveLength(1);
				expect([await sharedStore.entries(), saved.size]).toEqual([[], 0]);
				return;
			}
			expect(outcome.status).toBe("unknown");
			expect(log).toEqual(["s save/2", "s deleting", "s delete/1", "s save/2"]);
			expect([...saved.keys()]).toEqual([idOf(outcome)]);
			expect(await runnerNow().unresolved(scope, project)).toMatchObject([{ inFlight: false }]);
			await runnerNow().reconcile(scope, project, idOf(outcome));
			expect(saved.size).toBe(0);
		});
	}

	test("a confirmed retry returns without waiting for a retired provider's hung save", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const { store, saved } = commandStore("s", log);
		const firstSave = deferred<undefined>();
		let saves = 0;
		const retryCommands: RetryCommandStore = {
			...store,
			save: async (id, command) => {
				saves += 1;
				store.save(id, command);
				if (saves === 1) await firstSave.promise;
			},
		};
		const props = { ...application, retryCommands };
		await render(keyed("u1", view(client, null, props)));
		state.executeAnswers.push(Promise.resolve(issued));
		const first = runnerNow().submit(scope, invitation);
		await settle();
		const [pending] = await sharedStore.entries();
		const id = pending?.[0] as string;
		expect(id).toBeDefined();
		expect(log).toEqual(["s save/2"]);
		// Keyed remount retires the first provider while its save is still pending.
		await rerender(keyed("u2", view(client, null, props)));
		const retried = await runnerNow().retry(scope, project, id, { command: invitation });
		expect(retried).toMatchObject({ status: "applied" });
		expect(await sharedStore.entries()).toEqual([]);
		// Cleanup stays ordered behind the retired save and must not overtake it.
		expect(log).toEqual(["s save/2"]);
		firstSave.resolve(undefined);
		expect(await first).toEqual(fenced);
		await settle();
		// Both the retry's queued delete and the retired submission's undo delete run after the save.
		expect(log).toEqual(["s save/2", "s delete/1", "s delete/1"]);
		expect(saved.size).toBe(0);
	});

	for (const failure of ["throws", "rejects"] as const) {
		test(`a save that ${failure} does not hold up what waits for it`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const { store, saved } = commandStore("s", log);
			const gate = deferred<undefined>();
			let broken = true;
			const retryCommands: RetryCommandStore = {
				...store,
				save: (id, command) => {
					if (!broken) return store.save(id, command);
					broken = false;
					log.push("failed save");
					if (failure === "throws") throw new Error("store down");
					return gate.promise.then(() => Promise.reject(new Error("store down")));
				},
			};
			await render(view(client, null, { ...application, retryCommands }));
			state.executeAnswers.push(Promise.resolve(issued), Promise.resolve(issued));
			const first = runnerNow().submit(scope, invitation);
			await settle();
			gate.resolve(undefined);
			expect(await first).toMatchObject({ status: "applied" });
			expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
			expect(log).toEqual(["failed save", "s delete/1", "s save/2", "s delete/1"]);
			expect(saved.size).toBe(0);
		});
	}

	const elsewhere = { ...scope, tenant: "tenant_b" };
	for (const returned of ["a keyed remount", "a switch to another tenant and back"] as const) {
		/** Leave the provider, or its identity, that is on screen for a new one of the same user. */
		const leave = async (client: SharingKitClient, props: Partial<SharingProviderProps>) => {
			if (returned === "a keyed remount") return rerender(keyed("p2", view(client, null, props)));
			await rerender(keyed("p1", view(client, null, { ...props, scope: elsewhere })));
			await rerender(keyed("p1", view(client, null, props)));
		};

		test(`a settlement reported after ${returned} keeps the command saved there since`, async () => {
			const { client, state } = liveClient();
			const { store: intentStore, gates } = heldStore();
			const log: string[] = [];
			const { store: retryCommands, saved } = commandStore("s", log);
			const props = {
				...application,
				intentStore,
				retryCommands,
				resolveOutcome: () => "applied" as const,
			};
			const answer = deferred<WireMutationResult>();
			state.executeAnswers.push(answer.promise, lost());
			await render(keyed("p1", view(client, null, props)));
			const old = runnerNow();
			const settling = old.submit(scope, invitation);
			await settle();
			const gate = deferred<undefined>();
			gates.after = gate.promise;
			answer.resolve(issued);
			await settle();
			await leave(client, props);
			expect(runnerNow()).not.toBe(old);
			const next = await runnerNow().submit(scope, invitation);
			expect(next.status).toBe("unknown");
			expect(log).toEqual(["s save/2", "s save/2"]);
			gate.resolve(undefined);
			expect(await settling).toMatchObject({ status: "applied" });
			expect(log).toEqual(["s save/2", "s save/2"]);
			expect(saved.size).toBe(1);
			expect(await runnerNow().reconcile(scope, project, idOf(next))).toMatchObject({
				status: "applied",
			});
			expect(log).toEqual(["s save/2", "s save/2", "s delete/1"]);
			expect(saved.size).toBe(0);
		});

		test(`an intent left unresolved before ${returned} is cleaned up by the one that settles it`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const { store: retryCommands, saved } = commandStore("s", log);
			const props = { ...application, retryCommands, resolveOutcome: () => "applied" as const };
			state.executeAnswers.push(lost());
			await render(keyed("p1", view(client, null, props)));
			const id = idOf(await runnerNow().submit(scope, invitation));
			await leave(client, props);
			expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({ status: "applied" });
			expect(log).toEqual(["s save/2", "s delete/1"]);
			expect(saved.size).toBe(0);
		});
	}

	test("a command whose intent another tab settled does not outlive the next admission", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const { store: retryCommands, saved } = commandStore("s", log);
		const props = { ...application, retryCommands };
		state.executeAnswers.push(lost(), Promise.resolve(issued));
		await render(keyed("p1", view(client, null, props)));
		const id = idOf(await runnerNow().submit(scope, invitation));
		// Settled in another tab: no provider here ever settles the first admission.
		await sharedStore.update(id, () => null);
		await rerender(keyed("p2", view(client, null, props)));
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
		expect(log).toEqual(["s save/2", "s save/2", "s delete/1"]);
		expect(saved.size).toBe(0);
	});

	for (const shared of [false, true]) {
		for (const remounted of [false, true]) {
			for (const sameKey of [false, true]) {
				test(`settling in one intent store keeps the command of another, ${
					shared ? "with one command store" : "each with its command store"
				}${remounted ? ", after a keyed remount" : ""}${sameKey ? ", with equal idempotency keys" : ""}`, async () => {
					const { client, state } = liveClient();
					const log: string[] = [];
					const first = commandStore("first", log);
					const second = shared ? first : commandStore("second", log);
					const [r1, r2] = [createMemoryIntentStore(), createMemoryIntentStore()];
					const props = {
						...application,
						resolveOutcome: () => "applied" as const,
						...(sameKey ? { newKey: () => "same-key" } : {}),
					};
					const one = { ...props, intentStore: r1, retryCommands: first.store };
					const two = { ...props, intentStore: r2, retryCommands: second.store };
					const key = (name: string) => (remounted ? name : "same");
					state.executeAnswers.push(lost(), Promise.resolve(issued), Promise.resolve(issued));
					await render(keyed(key("one"), view(client, null, one)));
					const id = idOf(await runnerNow().submit(scope, invitation));
					await rerender(keyed(key("two"), view(client, null, two)));
					expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
					const sentKeys = state.sent.map(
						(command) => (command as { idempotencyKey: string }).idempotencyKey,
					);
					expect(new Set(sentKeys).size).toBe(sameKey ? 1 : 2);
					expect(await r2.entries()).toEqual([]);
					expect(await r1.read(id)).not.toBeNull();
					// The first intent is unresolved, and its command is still there for a retry.
					expect([...first.saved.keys()]).toEqual([id]);
					expect(log).toEqual(
						shared
							? ["first save/2", "first save/2"]
							: ["first save/2", "second save/2", "second delete/1"],
					);
					log.length = 0;
					await rerender(keyed(key("three"), view(client, null, one)));
					// This runner has no command in memory: a retry loads it.
					const settling = sameKey
						? runnerNow().retry(scope, project, id)
						: runnerNow().reconcile(scope, project, id);
					expect(await settling).toMatchObject({ status: "applied" });
					expect(log).toEqual([...(sameKey ? ["first load/1"] : []), "first delete/1"]);
					expect(first.saved.size).toBe(0);
				});
			}
		}
	}

	for (const failure of ["throws", "rejects"] as const) {
		test(`a command store whose delete ${failure} changes no outcome and is asked again next time`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const { store, saved } = commandStore("s", log);
			let broken = true;
			const retryCommands: RetryCommandStore = {
				...store,
				delete: (id) => {
					if (!broken) return store.delete(id);
					log.push("failed delete");
					if (failure === "rejects") return Promise.reject(new Error("store down"));
					throw new Error("store down");
				},
			};
			await render(view(client, null, { ...application, retryCommands }));
			state.executeAnswers.push(Promise.resolve(issued), Promise.resolve(issued));
			expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
			expect(saved.size).toBe(1);
			broken = false;
			expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
			expect(log).toEqual(["s save/2", "failed delete", "s save/2", "s delete/1"]);
			expect(saved.size).toBe(0);
		});
	}

	/** A client whose audit reads can be held, and a panel that keeps what its hooks returned. */
	function hideablePanel() {
		const { client, state } = liveClient();
		const audit: { reads: number; hold?: Promise<unknown> } = { reads: 0 };
		const counted: SharingKitClient = {
			...client,
			auditHistory: async ({ resource }) => {
				audit.reads += 1;
				await audit.hold;
				return { ok: true, code: "LISTED", page: { resource, exhausted: true, events: [] } };
			},
		};
		const latest = {} as {
			access: ReturnType<typeof useSharingAccess>;
			mutations: ReturnType<typeof useSharingMutations>;
			log: ReturnType<typeof useAuditLog>;
		};
		function Panel(): ReactNode {
			latest.access = useSharingAccess(project);
			latest.mutations = useSharingMutations(project);
			latest.log = useAuditLog(project);
			return null;
		}
		return { client: counted, state, audit, latest, Panel };
	}

	for (const waiting of ["the intent store", "its admission's answer", "the command store"]) {
		test(`a submission waiting for ${waiting} behind a Suspense fallback is never sent, also once unmounted`, async () => {
			const { client, state, audit, latest, Panel } = hideablePanel();
			const { inner, store, gates } = heldStore();
			const gate = deferred<undefined>();
			const log: string[] = [];
			const { store: commands, saved } = commandStore("s", log);
			if (waiting === "the intent store") gates.before = gate.promise;
			if (waiting === "its admission's answer") gates.after = gate.promise;
			const retryCommands: RetryCommandStore = {
				...commands,
				save: async (id, command) => {
					commands.save(id, command);
					if (waiting === "the command store") await gate.promise;
				},
			};
			const { boundary, suspend } = suspendable();
			const provider = view(client, <Panel />, { ...application, store, retryCommands });
			const page = await render(boundary(provider));
			const kept = { ...latest, runner: runnerNow() };
			let outcome: Promise<unknown> | undefined;
			await act(async () => {
				outcome = kept.mutations.submit(invitation);
			});
			await settle();
			const before = { reads: state.reads, audits: audit.reads };
			const nothingStarts = async () => {
				await act(async () => {
					for (const call of [
						kept.mutations.submit({ ...invitation, role: "editor" }),
						kept.mutations.retry("intent"),
						kept.mutations.reconcile("intent"),
						kept.mutations.abandon("intent"),
						kept.mutations.release("intent"),
					])
						expect(await call).toEqual(retired);
					expect(await kept.runner.submit(scope, { ...invitation, role: "editor" })).toEqual(
						fenced,
					);
					kept.access.reload();
					kept.log.reload();
					kept.log.loadMore();
				});
				expect(state.sent).toHaveLength(0);
				expect({ reads: state.reads, audits: audit.reads }).toEqual(before);
			};
			suspend();
			await rerender(boundary(provider, true));
			expect(fallbackShown(page)).toBe(true);
			await nothingStarts();
			await rerender(null);
			gate.resolve(undefined);
			expect(await outcome).toEqual(fenced);
			await settle();
			await nothingStarts();
			expect(await inner.entries()).toEqual([]);
			expect(saved.size).toBe(0);
			expect(log).toEqual(waiting === "the command store" ? ["s save/2", "s delete/1"] : []);
		});
	}

	for (const shown of ["the same actor", "another actor"]) {
		test(`what ends behind a Suspense fallback is shown afterwards, to ${shown}`, async () => {
			const { client, state, audit, latest, Panel } = hideablePanel();
			const answer = deferred<WireMutationResult>();
			const page = deferred<undefined>();
			state.executeAnswers.push(answer.promise);
			const { boundary, suspend, resume } = suspendable();
			const provider = (extra: Partial<SharingProviderProps> = {}) =>
				view(client, <Panel />, { ...application, ...extra });
			const container = await render(boundary(provider()));
			const { access } = captured.context as SharingContextValue;
			expect(access.get(scopeKey(scope, project)).status).toBe("fresh");
			let outcome: Promise<unknown> | undefined;
			audit.hold = page.promise;
			await act(async () => {
				outcome = latest.mutations.submit(invitation);
				latest.log.reload();
			});
			await settle();
			expect(state.sent).toHaveLength(1);
			expect(latest.mutations.busy).toBe(true);
			expect(latest.log.state.status).toBe("loading");
			suspend();
			await rerender(boundary(provider(), true));
			expect(fallbackShown(container)).toBe(true);
			const reads = state.reads;
			await act(async () => {
				answer.resolve(issued);
				page.resolve(undefined);
				expect(await outcome).toMatchObject({
					status: "applied",
					invitation: { delivery: "delivered" },
				});
			});
			await settle();
			expect(state.reads).toBe(reads);
			if (shown === "another actor") {
				// Nothing is read again for the actor who left: the only read is the new actor's own.
				const next = { ...scope, actor: "user:editor" };
				state.who.current = editor;
				await rerender(boundary(provider({ scope: next })));
				expect(fallbackShown(container)).toBe(false);
				expect(state.reads).toBe(reads + 1);
				expect(access.get(scopeKey(scope, project)).status).toBe("loading");
				expect(latest.mutations.outcome).toBeUndefined();
				return;
			}
			resume();
			await settle();
			expect(fallbackShown(container)).toBe(false);
			expect(latest.mutations.busy).toBe(false);
			expect(latest.mutations.outcome).toMatchObject({ status: "applied" });
			expect(latest.log.state.status).toBe("ready");
			// The refresh put off while hidden, once.
			expect(state.reads).toBe(reads + 1);
			expect(access.get(scopeKey(scope, project)).status).toBe("fresh");
			// The panel works again.
			await act(async () => void (await latest.mutations.abandon("missing")));
			expect(latest.mutations.outcome).toMatchObject({ reason: "NOT_FOUND" });
		});
	}

	/** The ways React hides a tree and later shows it again with its state. React 18 has no `Activity`. */
	const hiding: (readonly [string, () => (node: ReactNode, hidden: boolean) => ReactNode])[] = [
		[
			"a Suspense fallback",
			() => {
				const { boundary, suspend } = suspendable();
				return (node, hidden) => {
					if (hidden) suspend();
					return boundary(node, hidden);
				};
			},
		],
	];
	if ("Activity" in React) {
		const { Activity } = React;
		hiding.push([
			"an Activity",
			() => (node, hidden) => <Activity mode={hidden ? "hidden" : "visible"}>{node}</Activity>,
		]);

		test("a provider mounted in a hidden Activity starts nothing until it is first shown", async () => {
			const { client, state, audit, latest, Panel } = hideablePanel();
			const provider = view(client, <Panel />, application);
			await render(<Activity mode="hidden">{provider}</Activity>);
			const kept = { ...latest, runner: runnerNow() };
			await act(async () => {
				for (const call of [
					kept.mutations.submit(invitation),
					kept.mutations.retry("intent"),
					kept.mutations.reconcile("intent"),
					kept.mutations.abandon("intent"),
					kept.mutations.release("intent"),
				])
					expect(await call).toEqual(retired);
				expect(await kept.runner.submit(scope, invitation)).toEqual(fenced);
				kept.access.reload();
				kept.log.reload();
				kept.log.loadMore();
			});
			await settle();
			expect(state.sent).toHaveLength(0);
			expect([state.reads, audit.reads]).toEqual([0, 0]);
			await rerender(<Activity mode="visible">{provider}</Activity>);
			expect([state.reads, audit.reads]).toEqual([1, 1]);
			expect(latest.access.state.status).toBe("fresh");
			expect(latest.log.state.status).toBe("ready");
			state.executeAnswers.push(Promise.resolve(issued));
			await act(async () => {
				expect(await kept.mutations.submit(invitation)).toMatchObject({ status: "applied" });
			});
			expect(latest.mutations.outcome).toMatchObject({ status: "applied" });
			expect(state.sent).toHaveLength(1);
			const reads = state.reads;
			await act(async () => kept.access.reload());
			await settle();
			expect(state.reads).toBe(reads + 1);
		});
	}

	if ("Activity" in React) {
		const { Activity } = React;
		for (const arrives of ["shown", "hidden"] as const) {
			test(`an alert that arrives while its Activity is ${arrives} takes focus once, not on every reveal`, async () => {
				const { client } = liveClient();
				let announcer: ReturnType<typeof useAnnouncer> | undefined;
				function Alerting(): ReactNode {
					announcer = useAnnouncer();
					return announcer.regions;
				}
				const tree = (hidden: boolean) =>
					view(
						client,
						<>
							<button type="button">Elsewhere</button>
							<Activity mode={hidden ? "hidden" : "visible"}>
								<Alerting />
							</Activity>
						</>,
					);
				const page = await render(tree(false));
				const alert = page.querySelector("[data-rolebook-alert]");
				const elsewhere = button(page, "Elsewhere");
				elsewhere.focus();
				if (arrives === "hidden") await rerender(tree(true));
				await act(async () => announcer?.announce("alert", "Refused."));
				await settle();
				if (arrives === "hidden") {
					expect(document.activeElement).toBe(elsewhere);
					await rerender(tree(false));
				}
				expect(document.activeElement).toBe(alert);
				elsewhere.focus();
				await rerender(tree(true));
				await rerender(tree(false));
				expect(alert?.textContent).toBe("Refused.");
				expect(document.activeElement).toBe(elsewhere);
				// The same text again is a new alert.
				await act(async () => announcer?.announce("alert", "Refused."));
				expect(document.activeElement).toBe(alert);
			});
		}
	}

	for (const [hider, hideable] of hiding) {
		for (const waiting of [
			"its admission's answer",
			"the command store",
			"permissions",
			"its claim's answer",
		] as const) {
			const retries = waiting === "permissions" || waiting === "its claim's answer";
			test(`a ${retries ? "retry" : "submission"} waiting for ${waiting} while ${hider} hides and shows the provider is never sent`, async () => {
				const { client, state, latest, Panel } = hideablePanel();
				const { inner, store, gates } = heldStore();
				const gate = deferred<undefined>();
				const { store: commands, saved } = commandStore("s", []);
				let hold: "save" | "permissions" | undefined;
				const reached = deferred<undefined>();
				const pass = async (at: typeof hold) => {
					if (hold !== at) return;
					hold = undefined;
					reached.resolve(undefined);
					await gate.promise;
				};
				const held: SharingKitClient = {
					...client,
					permissions: async (input) => {
						await pass("permissions");
						return client.permissions(input);
					},
				};
				const retryCommands: RetryCommandStore = {
					...commands,
					save: async (id, command) => {
						commands.save(id, command);
						await pass("save");
					},
				};
				const shownOrHidden = hideable();
				const provider = view(held, <Panel />, { ...application, store, retryCommands });
				await render(shownOrHidden(provider, false));
				const { mutations } = latest;
				let id = "";
				if (retries) {
					state.executeAnswers.push(lost());
					await act(async () => {
						id = idOf(await mutations.submit(invitation));
					});
				}
				const sent = state.sent.length;
				const before = await inner.entries();
				const start = () => (retries ? mutations.retry(id) : mutations.submit(invitation));
				if (waiting === "the command store") hold = "save";
				else if (waiting === "permissions") hold = "permissions";
				else gates.after = gate.promise;
				let outcome: Promise<SharingMutationOutcome> | undefined;
				await act(async () => {
					outcome = start();
				});
				if (hold !== undefined) await act(async () => void (await reached.promise));
				await settle();
				await rerender(shownOrHidden(provider, true));
				expect(await runnerNow().submit(scope, invitation)).toEqual(fenced);
				await rerender(shownOrHidden(provider, false));
				gate.resolve(undefined);
				await act(async () => {
					expect(await outcome).toMatchObject(fenced);
				});
				expect(state.sent).toHaveLength(sent);
				expect(await inner.entries()).toHaveLength(before.length);
				expect(saved.size).toBe(before.length);
				// Shown again, the same call works.
				state.executeAnswers.push(Promise.resolve(issued));
				await act(async () => {
					expect(await start()).toMatchObject({ status: "applied" });
				});
				expect(state.sent).toHaveLength(sent + 1);
				expect(await inner.entries()).toEqual([]);
			});
		}
	}

	test("hiding only the component stops its methods, not the write it already started", async () => {
		const { client, state, latest, Panel } = hideablePanel();
		const { store: commands } = commandStore("s", []);
		const gate = deferred<undefined>();
		const retryCommands: RetryCommandStore = { ...commands, save: () => gate.promise };
		const { boundary, suspend, resume } = suspendable();
		const tree = (hidden: boolean) =>
			view(client, boundary(<Panel />, hidden), {
				...application,
				store: sharedStore,
				retryCommands,
			});
		const page = await render(tree(false));
		state.executeAnswers.push(Promise.resolve(issued));
		const { mutations, access } = latest;
		let outcome: Promise<SharingMutationOutcome> | undefined;
		await act(async () => {
			outcome = mutations.submit(invitation);
		});
		await settle();
		suspend();
		await rerender(tree(true));
		expect(fallbackShown(page)).toBe(true);
		const reads = state.reads;
		await act(async () => {
			expect(await mutations.abandon("missing")).toEqual(retired);
			access.reload();
		});
		expect([state.sent.length, state.reads]).toEqual([0, reads]);
		gate.resolve(undefined);
		await act(async () => {
			expect(await outcome).toMatchObject({ status: "applied" });
		});
		await settle();
		// The provider is on screen, so it reads what the write changed at once.
		expect([state.sent.length, state.reads]).toEqual([1, reads + 1]);
		await act(async () => resume());
		await settle();
		expect(latest.mutations.outcome).toMatchObject({ status: "applied" });
	});

	/** Calls `call` from a layout effect below the provider, and keeps every answer. */
	function layoutCaller(call: (mutations: ReturnType<typeof useSharingMutations>) => unknown) {
		const answers: unknown[] = [];
		function Caller(): ReactNode {
			const mutations = useSharingMutations(project);
			useLayoutEffect(() => {
				answers.push(call(mutations));
			}, []);
			return null;
		}
		return { answers, Caller };
	}

	test("a child's layout effect may use the provider on mount, in Strict Mode and on reveal", async () => {
		for (const strict of [false, true]) {
			const { client, state } = liveClient();
			const { answers, Caller } = layoutCaller((mutations) => [
				mutations.abandon("missing"),
				runnerNow().abandon(scope, project, "missing"),
			]);
			const { boundary, suspend } = suspendable();
			const tree = (hidden: boolean) => {
				const node = boundary(view(client, <Caller />, application), hidden);
				return strict ? <StrictMode>{node}</StrictMode> : node;
			};
			const answered = async () =>
				Promise.all(answers.splice(0).map((pair) => Promise.all(pair as Promise<unknown>[])));
			const missing = { status: "blocked", reason: "NOT_FOUND" };
			await render(tree(false));
			expect(await answered()).toEqual(Array(strict ? 2 : 1).fill([missing, missing]));
			suspend();
			await rerender(tree(true));
			expect(await answered()).toEqual([]);
			await rerender(tree(false));
			// Strict Mode runs a revealed effect twice in React 19 and once in React 18.
			const revealed = await answered();
			expect(revealed.length).toBeGreaterThan(0);
			for (const pair of revealed) expect(pair).toEqual([missing, missing]);
			expect(state.sent).toHaveLength(0);
			await act(async () => root?.unmount());
			container?.remove();
		}
	});

	test("a child's layout effect that submits in Strict Mode sends once", async () => {
		const { client, state } = liveClient();
		state.executeAnswers.push(Promise.resolve(issued));
		const { answers, Caller } = layoutCaller((mutations) => mutations.submit(invitation));
		await render(<StrictMode>{view(client, <Caller />, application)}</StrictMode>);
		// Strict Mode hides and shows the component after its first run, which ends what that run started.
		expect(await Promise.all(answers)).toMatchObject([fenced, { status: "applied" }]);
		expect(state.sent).toHaveLength(1);
	});

	for (const replaced of ["client", "freshForMs"] as const) {
		for (const hidden of [false, true]) {
			test(`a write that settles ${hidden ? "while hidden, " : ""}after ${replaced} replaced the cache reads neither cache again`, async () => {
				const first = hideablePanel();
				const second = replaced === "client" ? liveClient() : first;
				const answer = deferred<WireMutationResult>();
				first.state.executeAnswers.push(answer.promise);
				const { boundary, suspend, resume } = suspendable();
				const before = view(first.client, <first.Panel />, application);
				const after = view(second.client, <first.Panel />, {
					...application,
					...(replaced === "freshForMs" ? { freshForMs: 60_000 } : {}),
				});
				const page = await render(boundary(before));
				const { access } = captured.context as SharingContextValue;
				let outcome: Promise<unknown> | undefined;
				await act(async () => {
					outcome = first.latest.mutations.submit(invitation);
				});
				await settle();
				expect(first.state.sent).toHaveLength(1);
				await rerender(boundary(after));
				expect(captured.context?.access).not.toBe(access);
				expect(first.latest.access.state.status).toBe("fresh");
				if (hidden) {
					suspend();
					await rerender(boundary(after, true));
					expect(fallbackShown(page)).toBe(true);
				}
				const reads = () => [first.state.reads, second.state.reads];
				const settledReads = reads();
				await act(async () => {
					answer.resolve(issued);
					expect(await outcome).toMatchObject({ status: "applied" });
				});
				await settle();
				expect(reads()).toEqual(settledReads);
				if (hidden) {
					resume();
					await settle();
					expect(fallbackShown(page)).toBe(false);
					expect(reads()).toEqual(settledReads);
				}
				expect(first.latest.access.state.status).toBe("fresh");
			});
		}
	}

	for (const then of ["shown again", "unmounted"] as const) {
		test(`access that expires behind a Suspense fallback is not read until the provider is ${then}`, async () => {
			// The automatic re-read follows no sooner than a second after the answer.
			const freshForMs = 1_200;
			const { client, state, latest, Panel } = hideablePanel();
			const { boundary, suspend, resume } = suspendable();
			const provider = view(client, <Panel />, { ...application, freshForMs });
			const page = await render(boundary(provider));
			const { reload } = latest.access;
			const { access } = captured.context as SharingContextValue;
			expect(latest.access.state.status).toBe("fresh");
			suspend();
			await rerender(boundary(provider, true));
			expect(fallbackShown(page)).toBe(true);
			const reads = state.reads;
			const expired = () =>
				act(async () => {
					await new Promise((resolve) => setTimeout(resolve, freshForMs + 200));
				});
			await expired();
			await act(async () => reload());
			expect(access.get(scopeKey(scope, project)).status).toBe("stale");
			expect(state.reads).toBe(reads);
			if (then === "unmounted") {
				await rerender(null);
				await act(async () => reload());
				await expired();
				expect(state.reads).toBe(reads);
				return;
			}
			await act(async () => resume());
			await settle();
			expect(fallbackShown(page)).toBe(false);
			expect(state.reads).toBe(reads + 1);
			expect(latest.access.state.status).toBe("fresh");
			await act(async () => reload());
			await settle();
			expect(state.reads).toBe(reads + 2);
		});
	}

	for (const later of ["the same client", "another client", "a reload"] as const) {
		const deletes = later === "a reload";
		test(`a command submitted without a store, retried with one after ${later}, asks for ${deletes ? "a" : "no"} delete`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const props = { ...application, retryCommands: commandStore("given", log).store };
			state.executeAnswers.push(lost());
			await render(keyed("u1", view(client, null, application)));
			const old = runnerNow();
			const id = idOf(await old.submit(scope, invitation));
			const next = view(later === "another client" ? { ...client } : client, null, props);
			// Only a reload, here a new provider, no longer knows that the command was never saved.
			await rerender(keyed(deletes ? "u2" : "u1", next));
			expect(runnerNow() === old).toBe(later === "the same client");
			state.executeAnswers.push(Promise.resolve(issued));
			expect(await runnerNow().retry(scope, project, id, { command: invitation })).toMatchObject({
				status: "applied",
			});
			expect(await sharedStore.entries()).toEqual([]);
			expect(log).toEqual(deletes ? ["given delete/1"] : []);
		});
	}

	for (const settled of ["the submission", "the retry"] as const) {
		test(`a command never saved is not deleted from a later store by two runners, when ${settled} settles first`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const [sent, retried] = [deferred<WireMutationResult>(), deferred<WireMutationResult>()];
			state.executeAnswers.push(sent.promise, retried.promise);
			await render(view(client, null, application));
			const old = runnerNow();
			const original = old.submit(scope, invitation);
			await settle();
			expect(state.sent).toHaveLength(1);
			const id = (await sharedStore.entries())[0]?.[0] as string;
			const retryCommands = commandStore("given", log).store;
			await rerender(view({ ...client }, null, { ...application, retryCommands }));
			expect(runnerNow()).not.toBe(old);
			const again = runnerNow().retry(scope, project, id, { command: invitation });
			await settle();
			expect(state.sent).toHaveLength(2);
			const answers = [
				() => sent.resolve(issued),
				() => retried.resolve({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "9" }),
			];
			for (const answer of settled === "the submission" ? answers : answers.reverse()) {
				answer();
				await settle();
			}
			expect(await original).toMatchObject({ status: "applied", code: "APPLIED" });
			expect(await again).toMatchObject({ status: "applied", code: "ALREADY_APPLIED" });
			expect(await sharedStore.entries()).toEqual([]);
			expect(log).toEqual([]);
		});
	}

	for (const settled of ["the submission", "the retry"] as const) {
		test(`a saved command is deleted once, from the store that saved it, by two runners when ${settled} settles first`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const [first, second] = [commandStore("first", log), commandStore("second", log)];
			const [sent, retried] = [deferred<WireMutationResult>(), deferred<WireMutationResult>()];
			state.executeAnswers.push(sent.promise, retried.promise);
			await render(view(client, null, { ...application, retryCommands: first.store }));
			const old = runnerNow();
			const original = old.submit(scope, invitation);
			await settle();
			const id = (await sharedStore.entries())[0]?.[0] as string;
			await rerender(view({ ...client }, null, { ...application, retryCommands: second.store }));
			expect(runnerNow()).not.toBe(old);
			const again = runnerNow().retry(scope, project, id);
			await settle();
			expect(state.sent).toHaveLength(2);
			const answers = [
				() => sent.resolve(issued),
				() => retried.resolve({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "9" }),
			];
			for (const answer of settled === "the submission" ? answers : answers.reverse()) {
				answer();
				await settle();
			}
			expect(await original).toMatchObject({ status: "applied", code: "APPLIED" });
			expect(await again).toMatchObject({ status: "applied", code: "ALREADY_APPLIED" });
			expect(await sharedStore.entries()).toEqual([]);
			expect(log).toEqual(["first save/2", "first load/1", "first delete/1"]);
		});
	}

	test("a retry that still reads an intent another client settled asks no store given since", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const [first, second] = [commandStore("first", log), commandStore("second", log)];
		const inner = createMemoryIntentStore();
		// A read finds the record, and its caller hears of it only once it is settled.
		const [read, hear] = [deferred<undefined>(), deferred<undefined>()];
		const store: IntentStore = {
			...inner,
			read: async (id) => {
				const found = await inner.read(id);
				read.resolve(undefined);
				await hear.promise;
				return found;
			},
		};
		const intents = { ...application, store };
		const sent = deferred<WireMutationResult>();
		state.executeAnswers.push(sent.promise);
		await render(view(client, null, { ...intents, retryCommands: first.store }));
		const old = runnerNow();
		const original = old.submit(scope, invitation);
		await settle();
		const id = (await inner.entries())[0]?.[0] as string;
		await rerender(view({ ...client }, null, { ...intents, retryCommands: second.store }));
		expect(runnerNow()).not.toBe(old);
		const again = runnerNow().retry(scope, project, id);
		await read.promise;
		sent.resolve(issued);
		expect(await original).toMatchObject({ status: "applied" });
		hear.resolve(undefined);
		expect(await again).toMatchObject({
			status: "blocked",
			reason: "RETRY_COMMAND_UNAVAILABLE",
		});
		expect(state.sent).toHaveLength(1);
		expect(log).toEqual(["first save/2", "first delete/1"]);
	});

	test("an admission that is stored but never confirmed is not deleted from a later store", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const inner = createMemoryIntentStore();
		let failing = true;
		const store: IntentStore = {
			...inner,
			update: async (id, change) => {
				const stored = await inner.update(id, change);
				if (failing) throw new Error("store down");
				return stored;
			},
		};
		const props = { ...application, store, resolveOutcome: () => "not_applied" as const };
		await render(view(client, null, props));
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "unavailable" });
		failing = false;
		const id = (await inner.entries())[0]?.[0] as string;
		const retryCommands = commandStore("given", log).store;
		await rerender(view({ ...client }, null, { ...props, retryCommands }));
		expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({
			status: "not_applied",
		});
		expect(await inner.entries()).toEqual([]);
		expect(state.sent).toHaveLength(0);
		expect(log).toEqual([]);
	});

	test("an admission settled by another client before its own store call fails asks no store given since", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const inner = createMemoryIntentStore();
		const [stored, answer] = [deferred<undefined>(), deferred<undefined>()];
		let first = true;
		const store: IntentStore = {
			...inner,
			update: async (id, change) => {
				const holding = first;
				first = false;
				const now = await inner.update(id, change);
				if (holding) {
					stored.resolve(undefined);
					await answer.promise;
				}
				return now;
			},
		};
		const props = { ...application, store, resolveOutcome: () => "not_applied" as const };
		await render(view(client, null, props));
		const old = runnerNow();
		const submitted = old.submit(scope, invitation);
		await stored.promise;
		const id = (await inner.entries())[0]?.[0] as string;
		const retryCommands = commandStore("given", log).store;
		await rerender(view({ ...client }, null, { ...props, retryCommands }));
		expect(runnerNow()).not.toBe(old);
		expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({
			status: "not_applied",
		});
		expect(await inner.entries()).toEqual([]);
		expect(log).toEqual([]);
		answer.reject(new Error("store down"));
		expect(await submitted).toMatchObject({ status: "unavailable" });
		expect(log).toEqual([]);
		expect(state.sent).toHaveLength(0);
		// The next admission is saved in that store, and deleted from it.
		state.executeAnswers.push(Promise.resolve(issued));
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
		expect(log).toEqual(["given save/2", "given delete/1"]);
	});

	test("one key for two intents: a saved command does not make the other one count as saved", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const props = { ...application, newKey: () => "one-key" };
		await render(view(client, null, props));
		state.executeAnswers.push(lost(), lost());
		const unsaved = idOf(await runnerNow().submit(scope, invitation));
		const retryCommands = commandStore("given", log).store;
		await rerender(view(client, null, { ...props, retryCommands }));
		const recipient = { type: "email", email: "b@example.test" } as const;
		const saved = idOf(await runnerNow().submit(scope, { ...invitation, recipient }));
		// Another client's runner knows only what the provider remembers.
		await rerender(view({ ...client }, null, { ...props, retryCommands }));
		state.executeAnswers.push(Promise.resolve(issued), Promise.resolve(issued));
		expect(await runnerNow().retry(scope, project, unsaved, { command: invitation })).toMatchObject(
			{ status: "applied" },
		);
		expect(log).toEqual(["given save/2"]);
		expect(await runnerNow().retry(scope, project, saved)).toMatchObject({ status: "applied" });
		expect(log).toEqual(["given save/2", "given load/1", "given delete/1"]);
	});

	test("an admission that lost to a peer with the same key leaves the peer's command to be deleted", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const inner = createMemoryIntentStore();
		let conflict: (() => Promise<unknown>) | undefined;
		const store: IntentStore = {
			...inner,
			update: async (id, change) => {
				const peer = conflict;
				conflict = undefined;
				if (peer !== undefined) {
					// An optimistic store: this run finds nothing, and its write then loses to the peer's.
					change(null);
					await peer();
				}
				return inner.update(id, change);
			},
		};
		const props = {
			...application,
			store,
			newKey: () => "one-key",
			resolveOutcome: () => "applied" as const,
			retryCommands: commandStore("given", log).store,
		};
		await render(view(client, null, props));
		const peer = runnerNow();
		await rerender(view({ ...client }, null, props));
		expect(runnerNow()).not.toBe(peer);
		state.executeAnswers.push(lost());
		conflict = () => peer.submit(scope, invitation);
		const outcome = await runnerNow().submit(scope, invitation);
		expect(outcome).toMatchObject({ status: "blocked", reason: "UNRESOLVED_INTENT" });
		expect(log).toEqual(["given save/2"]);
		expect(await runnerNow().reconcile(scope, project, idOf(outcome))).toMatchObject({
			status: "applied",
		});
		expect(await inner.entries()).toEqual([]);
		expect(log).toEqual(["given save/2", "given delete/1"]);
	});

	test("an unresolved command that was never saved is remembered however many follow it", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		await render(view(client, null, application));
		state.executeAnswers.push(lost());
		const id = idOf(await runnerNow().submit(scope, invitation));
		for (let index = 0; index < 260; index += 1) {
			state.executeAnswers.push(Promise.resolve(issued));
			const recipient = { type: "email", email: `p${index}@example.test` } as const;
			expect(await runnerNow().submit(scope, { ...invitation, recipient })).toMatchObject({
				status: "applied",
			});
		}
		const retryCommands = commandStore("later", log).store;
		await rerender(view({ ...client }, null, { ...application, retryCommands }));
		state.executeAnswers.push(Promise.resolve(issued));
		expect(await runnerNow().retry(scope, project, id, { command: invitation })).toMatchObject({
			status: "applied",
		});
		expect(await sharedStore.entries()).toEqual([]);
		expect(log).toEqual([]);
	});

	test("a key that is used again and saved this time has its command deleted", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const props = { ...application, newKey: () => "one-key" };
		state.executeAnswers.push(Promise.resolve(issued), Promise.resolve(issued));
		await render(view(client, null, props));
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
		const retryCommands = commandStore("given", log).store;
		await rerender(view(client, null, { ...props, retryCommands }));
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
		expect(log).toEqual(["given save/2", "given delete/1"]);
	});

	for (const ending of ["resolved", "retried"] as const) {
		test(`a saved command is deleted once it is ${ending}, although another client repeated its key without saving`, async () => {
			const { client, state } = liveClient();
			const log: string[] = [];
			const { inner, store, gates } = heldStore();
			const props = {
				...application,
				store,
				newKey: () => "one-key",
				resolveOutcome: () => "not_applied" as const,
			};
			const retryCommands = commandStore("given", log).store;
			const answer = deferred<WireMutationResult>();
			state.executeAnswers.push(answer.promise);
			await render(view(client, null, { ...props, retryCommands }));
			const old = runnerNow();
			const original = old.submit(scope, invitation);
			await settle();
			expect(state.sent).toHaveLength(1);
			const id = (await inner.entries())[0]?.[0] as string;
			await inner.update(id, () => null);
			// The next client has no command store when the same command is admitted again.
			await rerender(view({ ...client }, null, props));
			expect(runnerNow()).not.toBe(old);
			const admission = deferred<undefined>();
			gates.after = admission.promise;
			const repeated = runnerNow().submit(scope, invitation);
			await settle();
			expect(await inner.entries()).toHaveLength(1);
			answer.reject(new Error("lost"));
			expect(await original).toMatchObject({ status: "unknown" });
			admission.reject(new Error("store down"));
			expect(await repeated).toMatchObject({ status: "unavailable" });
			expect(await inner.entries()).toHaveLength(1);
			const resolved = ending === "resolved";
			expect(
				await (resolved
					? runnerNow().reconcile(scope, project, id)
					: runnerNow().retry(scope, project, id)),
			).toMatchObject({ status: resolved ? "not_applied" : "applied" });
			expect(await inner.entries()).toEqual([]);
			expect(state.sent).toHaveLength(resolved ? 1 : 2);
			expect(log).toEqual([
				"given save/2",
				...(resolved ? [] : ["given load/1"]),
				"given delete/1",
			]);
		});
	}

	for (const provider of ["the same provider", "a remounted provider"] as const) {
		for (const same of [true, false]) {
			test(`a late settlement keeps what a later client saved for a repeated key in ${same ? "the same" : "another"} store, in ${provider}`, async () => {
				const { client, state } = liveClient();
				const { inner, store, gates } = heldStore();
				const log: string[] = [];
				const first = commandStore("first", log);
				const second = same ? first : commandStore("second", log);
				const props = {
					...application,
					store,
					newKey: () => "one-key",
					resolveOutcome: () => "applied" as const,
				};
				const shown = (name: string, node: ReactNode) =>
					provider === "the same provider" ? node : keyed(name, node);
				const answer = deferred<WireMutationResult>();
				state.executeAnswers.push(answer.promise, lost());
				await render(shown("u1", view(client, null, { ...props, retryCommands: first.store })));
				const settling = runnerNow().submit(scope, invitation);
				await settle();
				expect(state.sent).toHaveLength(1);
				const gate = deferred<undefined>();
				gates.after = gate.promise;
				answer.resolve(issued);
				await settle();
				expect(await inner.entries()).toEqual([]);
				await rerender(
					shown("u2", view({ ...client }, null, { ...props, retryCommands: second.store })),
				);
				const next = await runnerNow().submit(scope, invitation);
				expect(next.status).toBe("unknown");
				expect(state.sent).toHaveLength(2);
				log.length = 0;
				gate.resolve(undefined);
				expect(await settling).toMatchObject({ status: "applied" });
				expect(log).toEqual(same ? [] : ["first delete/1"]);
				expect(second.saved.size).toBe(1);
				log.length = 0;
				expect(await runnerNow().reconcile(scope, project, idOf(next))).toMatchObject({
					status: "applied",
				});
				expect(log).toEqual([same ? "first delete/1" : "second delete/1"]);
				expect([first.saved.size, second.saved.size]).toEqual([0, 0]);
			});
		}
	}

	for (const ending of ["refused", "applied"] as const) {
		test(`a command never saved for a repeated key is not deleted from a store given since, once another write with the key is ${ending}`, async () => {
			const { client, state } = liveClient();
			const { inner, store, gates } = heldStore();
			const log: string[] = [];
			const props = {
				...application,
				store,
				newKey: () => "one-key",
				resolveOutcome: () => "applied" as const,
			};
			const answers = [deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;
			state.executeAnswers.push(...answers.map(({ promise }) => promise));
			await render(view(client, null, props));
			const first = runnerNow().submit(scope, invitation);
			await settle();
			const [[id]] = (await inner.entries()) as [[string, string]];
			if (ending === "refused") {
				// The first one cannot be recorded, and a second one is refused.
				await inner.update(id, () => null);
				const second = runnerNow().submit(scope, invitation);
				await settle();
				gates.before = lost();
				answers[0].reject(new Error("lost"));
				expect(await first).toMatchObject({ status: "storage_fault" });
				answers[1].resolve({ ok: false, code: "FORBIDDEN" });
				expect(await second).toMatchObject({ status: "not_applied" });
			} else {
				// The first one is settled while a second one is stored, which is then never confirmed.
				const [settled, admitted] = [deferred<undefined>(), deferred<undefined>()];
				gates.after = settled.promise;
				answers[0].resolve(issued);
				await settle();
				gates.after = admitted.promise;
				const second = runnerNow().submit(scope, invitation);
				await settle();
				settled.resolve(undefined);
				expect(await first).toMatchObject({ status: "applied" });
				admitted.reject(new Error("store down"));
				expect(await second).toMatchObject({ status: "unavailable" });
			}
			const given = commandStore("given", log);
			await rerender(view(client, null, { ...props, retryCommands: given.store }));
			expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({ status: "applied" });
			expect(await inner.entries()).toEqual([]);
			expect(log).toEqual([]);
		});
	}

	test("a late success on an earlier client keeps what a later one saved for its key while in flight", async () => {
		const { client, state } = liveClient();
		const { inner, store } = heldStore();
		const log: string[] = [];
		const { store: retryCommands, saved } = commandStore("given", log);
		const props = {
			...application,
			store,
			retryCommands,
			newKey: () => "one-key",
			resolveOutcome: () => "applied" as const,
		};
		const answers = [deferred<WireMutationResult>(), deferred<WireMutationResult>()] as const;
		state.executeAnswers.push(...answers.map(({ promise }) => promise));
		await render(view(client, null, props));
		const first = runnerNow().submit(scope, invitation);
		await settle();
		const [[id]] = (await inner.entries()) as [[string, string]];
		await rerender(view({ ...client }, null, props));
		await inner.update(id, () => null);
		const second = runnerNow().submit(scope, invitation);
		await settle();
		expect(state.sent).toHaveLength(2);
		await inner.update(id, () => null);
		answers[0].resolve(issued);
		expect(await first).toMatchObject({ status: "applied" });
		expect(log).toEqual(["given save/2", "given save/2"]);
		expect(saved.size).toBe(1);
		answers[1].reject(new Error("lost"));
		expect(await second).toMatchObject({ status: "unknown" });
		expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({ status: "applied" });
		expect(log).toEqual(["given save/2", "given save/2", "given delete/1"]);
		expect(saved.size).toBe(0);
	});

	test("a command saved in two stores under one key is deleted from both", async () => {
		const { client, state } = liveClient();
		const log: string[] = [];
		const [first, second] = [commandStore("first", log), commandStore("second", log)];
		const props = {
			...application,
			newKey: () => "one-key",
			resolveOutcome: () => "applied" as const,
		};
		state.executeAnswers.push(lost(), lost());
		await render(view(client, null, { ...props, retryCommands: first.store }));
		const id = idOf(await runnerNow().submit(scope, invitation));
		await sharedStore.update(id, () => null);
		await rerender(view(client, null, { ...props, retryCommands: second.store }));
		expect(idOf(await runnerNow().submit(scope, invitation))).toBe(id);
		expect([first.saved.size, second.saved.size]).toEqual([1, 1]);
		expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({ status: "applied" });
		expect(log.filter((call) => call.endsWith("delete/1")).sort()).toEqual([
			"first delete/1",
			"second delete/1",
		]);
		expect([first.saved.size, second.saved.size]).toEqual([0, 0]);
	});

	/** A command store whose first delete waits for `gate`, and an intent store that can be `down`. */
	function slowDelete() {
		const log: string[] = [];
		const { store } = commandStore("s", log);
		const gate = deferred<undefined>();
		const retryCommands: RetryCommandStore = {
			...store,
			delete: async (id) => {
				if (!log.includes("s deleting")) {
					log.push("s deleting");
					await gate.promise;
				}
				store.delete(id);
			},
		};
		const inner = createMemoryIntentStore();
		const intents = { down: false };
		const up = () => {
			if (intents.down) throw new Error("store down");
		};
		const intentStore: IntentStore = {
			...inner,
			read: async (id) => {
				up();
				return inner.read(id);
			},
			update: async (id, change) => {
				up();
				return inner.update(id, change);
			},
		};
		return { log, gate, retryCommands, inner, intents, intentStore };
	}

	for (const [hider, hideable] of hiding) {
		for (const undone of ["at once", "later", "later, by another client's runner"] as const) {
			test(`a save still queued while ${hider} hides and shows the provider is never made, when it is undone ${undone}`, async () => {
				const { client, state } = liveClient();
				const { log, gate, retryCommands, inner, intents, intentStore } = slowDelete();
				const props = {
					...application,
					intentStore,
					retryCommands,
					resolveOutcome: () => "applied" as const,
				};
				const shownOrHidden = hideable();
				const provider = view(client, null, props);
				await render(shownOrHidden(provider, false));
				state.executeAnswers.push(Promise.resolve(issued));
				const first = runnerNow().submit(scope, invitation);
				await settle();
				const second = runnerNow().submit(scope, invitation);
				await settle();
				expect(log).toEqual(["s save/2", "s deleting"]);
				await rerender(shownOrHidden(provider, true));
				await rerender(shownOrHidden(provider, false));
				intents.down = undone !== "at once";
				gate.resolve(undefined);
				expect(await first).toMatchObject({ status: "applied" });
				const outcome = await second;
				expect(outcome).toMatchObject(fenced);
				if (undone !== "at once") {
					const id = idOf(outcome);
					expect(await inner.entries()).toHaveLength(1);
					// Resolved without storage: the record is still there once storage is back.
					expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({
						status: "applied",
						recordRetained: true,
					});
					intents.down = false;
					if (undone !== "later")
						await rerender(shownOrHidden(view({ ...client }, null, props), false));
					expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({
						status: "applied",
					});
				}
				expect(await inner.entries()).toEqual([]);
				expect(state.sent).toHaveLength(1);
				// Only the first submission was saved and deleted.
				expect(log).toEqual(["s save/2", "s deleting", "s delete/1"]);
			});
		}

		for (const settled of ["retried", "resolved"] as const) {
			test(`a save skipped because ${hider} hid the provider keeps what its key had saved before, until that is ${settled}`, async () => {
				const { client, state } = liveClient();
				const log: string[] = [];
				const { store, saved } = commandStore("s", log);
				const gate = deferred<undefined>();
				let slow = false;
				const retryCommands: RetryCommandStore = {
					...store,
					save: async (id, command) => {
						store.save(id, command);
						if (slow) await gate.promise;
					},
				};
				const [inner, another] = [createMemoryIntentStore(), createMemoryIntentStore()];
				const props = {
					...application,
					intentStore: inner,
					retryCommands,
					newKey: () => "one-key",
					resolveOutcome: () => "applied" as const,
				};
				const shownOrHidden = hideable();
				const provider = view(client, null, props);
				await render(shownOrHidden(provider, false));
				state.executeAnswers.push(lost());
				const id = idOf(await runnerNow().submit(scope, invitation));
				const unresolved = await inner.read(id);
				// The save of the same intent in another intent store holds up those after it.
				slow = true;
				await rerender(
					shownOrHidden(view(client, null, { ...props, intentStore: another }), false),
				);
				const holding = runnerNow().submit(scope, invitation);
				await settle();
				await rerender(shownOrHidden(provider, false));
				await inner.update(id, () => null);
				const skipped = runnerNow().submit(scope, invitation);
				await settle();
				expect(log).toEqual(["s save/2", "s save/2"]);
				await rerender(shownOrHidden(provider, true));
				await rerender(shownOrHidden(provider, false));
				gate.resolve(undefined);
				expect(await skipped).toMatchObject(fenced);
				expect(await holding).toMatchObject(fenced);
				// Another tab restores the first one. Its command is still in the store, and known to be.
				expect(await inner.read(id)).toBeNull();
				await inner.update(id, () => unresolved);
				expect([...saved.keys()]).toEqual([id]);
				log.length = 0;
				state.executeAnswers.push(Promise.resolve(issued));
				expect(
					await (settled === "retried"
						? runnerNow().retry(scope, project, id)
						: runnerNow().reconcile(scope, project, id)),
				).toMatchObject({ status: "applied" });
				expect(log).toEqual([...(settled === "retried" ? ["s load/1"] : []), "s delete/1"]);
				expect(saved.size).toBe(0);
			});
		}

		for (const queued of [1, 3]) {
			for (const settled of ["after", "before"] as const) {
				test(`${queued} saves skipped in another store because ${hider} hid the provider leave what the first store holds to be deleted, when it is settled ${settled} they are`, async () => {
					const { client, state } = liveClient();
					const log: string[] = [];
					const first = commandStore("first", log);
					const second = commandStore("second", log);
					const gate = deferred<undefined>();
					let slow = true;
					const slowSecond: RetryCommandStore = {
						...second.store,
						save: async (id, command) => {
							second.store.save(id, command);
							if (slow) await gate.promise;
						},
					};
					const [inner, another] = [createMemoryIntentStore(), createMemoryIntentStore()];
					const props = {
						...application,
						intentStore: inner,
						newKey: () => "one-key",
						resolveOutcome: () => "applied" as const,
					};
					const shownOrHidden = hideable();
					const now = (extra: Partial<SharingProviderProps>, by = client) =>
						shownOrHidden(view(by, null, { ...props, ...extra }), false);
					await render(now({ retryCommands: first.store }));
					state.executeAnswers.push(lost());
					const id = idOf(await runnerNow().submit(scope, invitation));
					const unresolved = await inner.read(id);
					// The save of the same intent in another intent store holds up those after it.
					await rerender(now({ retryCommands: slowSecond, intentStore: another }));
					const holding = runnerNow().submit(scope, invitation);
					await settle();
					await rerender(now({ retryCommands: slowSecond }));
					const skipped: Promise<SharingMutationOutcome>[] = [];
					for (let index = 0; index < queued; index += 1) {
						await inner.update(id, () => null);
						skipped.push(runnerNow().submit(scope, invitation));
						await settle();
					}
					await inner.update(id, () => unresolved);
					let reconciled: Promise<SharingMutationOutcome> | undefined;
					if (settled === "before") {
						await rerender(now({ retryCommands: slowSecond }, { ...client }));
						reconciled = runnerNow().reconcile(scope, project, id);
						await settle();
					}
					const provider = view(client, null, { ...props, retryCommands: slowSecond });
					await rerender(shownOrHidden(provider, true));
					await rerender(shownOrHidden(provider, false));
					gate.resolve(undefined);
					slow = false;
					for (const outcome of [holding, ...skipped])
						expect(await outcome).toMatchObject({ reason: "SCOPE_CHANGED" });
					// The undo of the skipped ones leaves the record another tab restored.
					if (settled === "after") expect(await inner.read(id)).toBe(unresolved);
					reconciled ??= runnerNow().reconcile(scope, project, id);
					expect(await reconciled).toMatchObject({ status: "applied" });
					expect(await inner.entries()).toEqual([]);
					expect(first.saved.size).toBe(0);
					expect(log.filter((call) => call === "first delete/1")).toHaveLength(1);
					expect(log.filter((call) => call === "second save/2")).toHaveLength(1);
					// Nothing is left that would keep a store from being asked for the next one.
					log.length = 0;
					state.executeAnswers.push(Promise.resolve(issued));
					expect(await runnerNow().submit(scope, invitation)).toMatchObject({ status: "applied" });
					expect(log).toEqual(["second save/2", "second delete/1"]);
					expect([first.saved.size, second.saved.size]).toEqual([0, 0]);
				});
			}
		}

		test(`a save skipped because ${hider} hid the provider, once another client settled it, is not loaded from a store given since`, async () => {
			const { client, state } = liveClient();
			const { log, gate, retryCommands, inner, intents, intentStore } = slowDelete();
			const props = {
				...application,
				intentStore,
				retryCommands,
				resolveOutcome: () => "not_applied" as const,
			};
			const shownOrHidden = hideable();
			await render(shownOrHidden(view(client, null, props), false));
			state.executeAnswers.push(Promise.resolve(issued));
			const first = runnerNow().submit(scope, invitation);
			await settle();
			const second = runnerNow().submit(scope, invitation);
			await settle();
			expect(log).toEqual(["s save/2", "s deleting"]);
			const [[id, record]] = (await inner.entries()) as [[string, string]];
			// Another client settles the second one while its save is queued.
			const provider = view({ ...client }, null, props);
			await rerender(shownOrHidden(provider, false));
			const settling = runnerNow().reconcile(scope, project, id);
			await settle();
			expect(await inner.entries()).toEqual([]);
			await rerender(shownOrHidden(provider, true));
			await rerender(shownOrHidden(provider, false));
			// The skipped one cannot be undone, so nothing confirms afterwards that it is gone.
			intents.down = true;
			gate.resolve(undefined);
			expect(await first).toMatchObject({ status: "applied" });
			expect(await second).toMatchObject(fenced);
			expect(await settling).toMatchObject({ status: "not_applied" });
			intents.down = false;
			// Another tab restores it. The store given since never received its command.
			await inner.update(id, () => record);
			log.length = 0;
			const given = { ...props, retryCommands: commandStore("given", log).store };
			await rerender(shownOrHidden(view({ ...client }, null, given), false));
			expect(await runnerNow().retry(scope, project, id)).toMatchObject({
				status: "blocked",
				reason: "RETRY_COMMAND_UNAVAILABLE",
			});
			expect(await runnerNow().reconcile(scope, project, id)).toMatchObject({
				status: "not_applied",
			});
			expect(log).toEqual([]);
			expect(state.sent).toHaveLength(1);
		});

		for (const later of ["removed", "replaced", "unchanged"] as const) {
			test(`a save skipped because ${hider} hid the provider is not loaded once its store is ${later}`, async () => {
				const { client, state } = liveClient();
				const { log, gate, retryCommands, inner, intents, intentStore } = slowDelete();
				const props = { ...application, intentStore };
				const shownOrHidden = hideable();
				const provider = view(client, null, { ...props, retryCommands });
				await render(shownOrHidden(provider, false));
				state.executeAnswers.push(Promise.resolve(issued));
				const first = runnerNow().submit(scope, invitation);
				await settle();
				const second = runnerNow().submit(scope, invitation);
				await settle();
				await rerender(shownOrHidden(provider, true));
				await rerender(shownOrHidden(provider, false));
				// The queued save is skipped, and what the submission had written cannot be undone.
				intents.down = true;
				gate.resolve(undefined);
				expect(await first).toMatchObject({ status: "applied" });
				const id = idOf(await second);
				intents.down = false;
				expect(await inner.entries()).toHaveLength(1);
				const before = [...log];
				const other =
					later === "replaced"
						? commandStore("other", log).store
						: later === "unchanged"
							? retryCommands
							: undefined;
				await rerender(
					shownOrHidden(
						view(
							{ ...client },
							null,
							other === undefined ? props : { ...props, retryCommands: other },
						),
						false,
					),
				);
				expect(await runnerNow().retry(scope, project, id)).toMatchObject({
					status: "blocked",
					reason: "RETRY_COMMAND_UNAVAILABLE",
				});
				expect(log).toEqual(later === "replaced" ? [...before, "other load/1"] : before);
				expect(state.sent).toHaveLength(1);
			});
		}

		for (const ending of ["an unknown operation", "a revision mismatch"] as const) {
			for (const then of ["shown again", "unmounted"] as const) {
				test(`an access load that ends with ${ending} while ${hider} hides the provider reads nothing more until ${then}`, async () => {
					const { client, latest, Panel } = hideablePanel();
					const calls: string[] = [];
					const details = deferred<never>();
					const counted: SharingKitClient = {
						...client,
						describeAccessDetails: () => {
							calls.push("details");
							if (calls.length === 1) return details.promise;
							return Promise.reject(httpError(404, "UNKNOWN_OPERATION"));
						},
						describeInheritedAccess: () => {
							calls.push("inherited");
							return Promise.reject(httpError(404, "UNKNOWN_OPERATION"));
						},
						describeAccess: (input) => {
							calls.push("describe");
							return client.describeAccess(input);
						},
						permissions: (input) => {
							calls.push("permissions");
							return client.permissions(input);
						},
					};
					const shownOrHidden = hideable();
					const provider = view(counted, <Panel />, application);
					await render(shownOrHidden(provider, false));
					expect(calls).toEqual(["details", "permissions"]);
					await rerender(shownOrHidden(provider, true));
					await act(async () => {
						if (ending === "an unknown operation")
							details.reject(httpError(404, "UNKNOWN_OPERATION"));
						else
							details.resolve({
								ok: true,
								code: "DESCRIBED",
								access: {
									direct: { resource: project, sharingRevision: "other", members: [] },
									inherited: [],
								},
							} as never);
					});
					await settle();
					expect(calls).toEqual(["details", "permissions"]);
					if (then === "unmounted") {
						await rerender(null);
						expect(calls).toHaveLength(2);
						return;
					}
					await rerender(shownOrHidden(provider, false));
					expect(latest.access.state.status).toBe("fresh");
					// One load, with every read it needs.
					expect(calls.filter((call) => call === "describe")).toHaveLength(1);
					expect(calls.filter((call) => call === "permissions")).toHaveLength(2);
				});
			}
		}

		const copyLabel = "Copy invitation link";
		const invitee = <InviteMember resource={project} roles={roles} />;

		for (const hides of ["the component", "the provider"] as const) {
			test(`an invitation link that arrives while ${hider} hides ${hides} is offered once on reveal`, async () => {
				const { client, state } = liveClient();
				const answer = deferred<WireMutationResult>();
				state.executeAnswers.push(answer.promise);
				const copied: string[] = [];
				const props = {
					...application,
					onInvitationIssued: () => ({ copyLink: () => void copied.push("copied") }),
				};
				const shownOrHidden = hideable();
				const tree = (hidden: boolean) =>
					hides === "the component"
						? view(client, shownOrHidden(invitee, hidden), props)
						: shownOrHidden(view(client, invitee, props), hidden);
				const page = await render(tree(false));
				await setValue(labelled(page, "Email address") as HTMLInputElement, "a@example.test");
				await click(button(page, "Send invitation"));
				expect(state.sent).toHaveLength(1);
				await rerender(tree(true));
				answer.resolve(issued);
				await settle();
				await rerender(tree(false));
				await click(button(page, copyLabel));
				expect(copied).toEqual(["copied"]);
				expect(hasButton(page, copyLabel)).toBe(false);
			});
		}

		for (const arrives of ["before", "around", "after"] as const) {
			test(`an invitation handed over ${arrives} a switch of actor while ${hider} hides it offers the next actor no link`, async () => {
				const { client, state } = liveClient();
				const answer = deferred<WireMutationResult>();
				state.executeAnswers.push(answer.promise);
				const handoff = deferred<undefined>();
				const reached: string[] = [];
				const props = {
					...application,
					onInvitationIssued: async () => {
						reached.push("issued");
						if (arrives === "around") await handoff.promise;
						return { copyLink: () => void reached.push("copied") };
					},
				};
				const shownOrHidden = hideable();
				const tree = (hidden: boolean, actor = scope.actor) =>
					view(client, shownOrHidden(invitee, hidden), { ...props, scope: { ...scope, actor } });
				const page = await render(tree(false));
				await setValue(labelled(page, "Email address") as HTMLInputElement, "a@example.test");
				await click(button(page, "Send invitation"));
				await rerender(tree(true));
				if (arrives !== "after") answer.resolve(issued);
				await settle();
				await rerender(tree(true, "user:someone-else"));
				answer.resolve(issued);
				handoff.resolve(undefined);
				await settle();
				await rerender(tree(false, "user:someone-else"));
				// Once replaced, the previous actor's callback is not reached at all.
				expect(reached).toEqual(arrives === "after" ? [] : ["issued"]);
				const section = page.querySelector("section[data-rolebook-invite]") as HTMLElement;
				expect(hasButton(section, copyLabel)).toBe(false);
				for (const region of ["output[data-rolebook-status]", "[data-rolebook-alert]"])
					expect(section.querySelector(region)?.textContent ?? "").toBe("");
			});
		}
	}

	for (const ending of ["an unknown operation", "a revision mismatch"] as const) {
		test(`an access load that ends with ${ending} between the commit of a new scope and its effects reads nothing more`, async () => {
			const { client, latest, Panel } = hideablePanel();
			const calls: string[] = [];
			const details = deferred<never>();
			const mismatch = {
				ok: true,
				code: "DESCRIBED",
				access: {
					direct: { resource: project, sharingRevision: "other", members: [] },
					inherited: [],
				},
			} as never;
			const counted: SharingKitClient = {
				...client,
				describeAccessDetails: () => {
					calls.push("details");
					if (calls.length === 1) return details.promise;
					return Promise.reject(httpError(404, "UNKNOWN_OPERATION"));
				},
				describeInheritedAccess: () => {
					calls.push("inherited");
					return Promise.reject(httpError(404, "UNKNOWN_OPERATION"));
				},
				describeAccess: (input) => {
					calls.push("describe");
					return client.describeAccess(input);
				},
				permissions: (input) => {
					calls.push("permissions");
					return client.permissions(input);
				},
			};
			let inWindow: string[] | undefined;
			let effectsRan = false;
			/** Ends the first scope's load in the commit of the next one, before any passive effect. */
			function Ender(): ReactNode {
				const { policy } = useSharingContext().scope;
				useLayoutEffect(() => {
					if (policy !== "p2") return;
					if (ending === "an unknown operation")
						details.reject(httpError(404, "UNKNOWN_OPERATION"));
					else details.resolve(mismatch);
					void (async () => {
						for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
						if (!effectsRan) inWindow = [...calls];
					})();
				}, [policy]);
				useEffect(() => {
					if (policy === "p2") effectsRan = true;
				}, [policy]);
				return null;
			}
			const tree = (policy: string) =>
				view(
					counted,
					<>
						<Ender />
						<Panel />
					</>,
					{ ...application, scope: { ...scope, policy } },
				);
			await render(tree(scope.policy));
			expect(calls).toEqual(["details", "permissions"]);
			// Outside `act()`, which would run the passive effects in the same turn as the commit.
			const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
			environment.IS_REACT_ACT_ENVIRONMENT = false;
			try {
				root?.render(tree("p2"));
				while (!effectsRan) await new Promise((resolve) => setTimeout(resolve, 1));
			} finally {
				environment.IS_REACT_ACT_ENVIRONMENT = true;
			}
			await settle();
			// React 18 runs the passive effects before the first scope's load can go on.
			if ("Activity" in React) expect(inWindow).toEqual(["details", "permissions"]);
			// Otherwise only the new scope's own load, once.
			const count = (name: string) => calls.filter((call) => call === name).length;
			expect(["permissions", "inherited", "describe"].map(count)).toEqual([2, 1, 1]);
			expect(latest.access.state.status).toBe("fresh");
		});
	}

	/** An `IntentPanel` rendered without a key, over the unresolved invitations of two resources. */
	async function standalonePanel() {
		const { client, state } = liveClient();
		const outcomes: SharingMutationOutcome[] = [];
		function Standalone({ resource }: { readonly resource: typeof project2 }): ReactNode {
			const mutations = useSharingMutations(resource);
			return <IntentPanel mutations={mutations} onOutcome={(outcome) => outcomes.push(outcome)} />;
		}
		const page = await render(view(client, null, application));
		for (const resource of [project, project2]) {
			state.executeAnswers.push(lost());
			expect(await runnerNow().submit(scope, { ...invitation, resource })).toMatchObject({
				status: "unknown",
			});
		}
		const answer = deferred<WireMutationResult>();
		state.executeAnswers.push(answer.promise);
		const press = async (name: string) => {
			const found = [...page.querySelectorAll("[data-rolebook-intents] li button")].find(
				(element) => element.textContent?.startsWith(name),
			);
			await click(found as HTMLElement);
		};
		return { client, state, outcomes, Standalone, page, answer, press };
	}

	test("an IntentPanel unmounted behind a Suspense fallback reports no late outcome", async () => {
		const { client, state, outcomes, Standalone, page, answer, press } = await standalonePanel();
		const { boundary, suspend } = suspendable();
		const tree = (hidden: boolean) =>
			view(client, boundary(<Standalone resource={project} />, hidden), application);
		await rerender(tree(false));
		await press("Retry");
		expect(state.sent).toHaveLength(3);
		suspend();
		await rerender(tree(true));
		expect(fallbackShown(page)).toBe(true);
		await rerender(null);
		answer.resolve(issued);
		await settle();
		expect(await sharedStore.entries()).toHaveLength(1);
		expect(outcomes).toEqual([]);
	});

	test("an IntentPanel shown again after a Suspense fallback still reports its outcome", async () => {
		const { client, outcomes, Standalone, answer, press } = await standalonePanel();
		const { boundary, suspend, resume } = suspendable();
		const tree = (hidden: boolean) =>
			view(client, boundary(<Standalone resource={project} />, hidden), application);
		await rerender(tree(false));
		await press("Retry");
		suspend();
		await rerender(tree(true));
		resume();
		await settle();
		answer.resolve(issued);
		await settle();
		expect(outcomes).toMatchObject([{ status: "applied" }]);
	});

	test("an IntentPanel unmounted while hidden reports nothing before its passive effects end either", async () => {
		const { client, outcomes, Standalone, page, answer, press } = await standalonePanel();
		const { boundary, suspend } = suspendable();
		const tree = (hidden: boolean) =>
			view(client, boundary(<Standalone resource={project} />, hidden), application);
		await rerender(tree(false));
		await press("Retry");
		suspend();
		await rerender(tree(true));
		expect(fallbackShown(page)).toBe(true);
		let effectsRan = false;
		let settledInWindow = false;
		/** The answer arrives in the commit that unmounts the panel, before any passive effect. */
		function Replacement(): ReactNode {
			useLayoutEffect(() => {
				answer.resolve(issued);
				// A slow commit: React's scheduler goes on to the passive effects in the same task until its
				// time slice of 5 ms is used up.
				const start = performance.now();
				while (performance.now() - start < 20);
				void (async () => {
					for (let turn = 0; turn < 200; turn += 1) await Promise.resolve();
					settledInWindow = !effectsRan && (await sharedStore.entries()).length === 1;
				})();
			}, []);
			useEffect(() => {
				effectsRan = true;
			}, []);
			return null;
		}
		// Outside `act()`, which would run the passive effects in the same turn as the commit.
		const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
		environment.IS_REACT_ACT_ENVIRONMENT = false;
		try {
			root?.render(<Replacement />);
			while (!effectsRan) await new Promise((resolve) => setTimeout(resolve, 1));
		} finally {
			environment.IS_REACT_ACT_ENVIRONMENT = true;
		}
		await settle();
		expect(settledInWindow).toBe(true);
		expect(await sharedStore.entries()).toHaveLength(1);
		expect(outcomes).toEqual([]);
	});

	for (const [hider, hideable] of hiding) {
		for (const strict of [false, true]) {
			test(`an outcome that arrives while ${hider} hides an IntentPanel is reported once on reveal${strict ? ", in Strict Mode" : ""}`, async () => {
				const { client, outcomes, Standalone, answer, press } = await standalonePanel();
				const shownOrHidden = hideable();
				const tree = (hidden: boolean) => {
					const node = view(
						client,
						shownOrHidden(<Standalone resource={project} />, hidden),
						application,
					);
					return strict ? <StrictMode>{node}</StrictMode> : node;
				};
				await rerender(tree(false));
				// Strict Mode mounted another provider, which does not have the command yet.
				await runnerNow().submit(scope, invitation);
				await press("Retry");
				await rerender(tree(true));
				answer.resolve(issued);
				await settle();
				expect(await sharedStore.entries()).toHaveLength(1);
				expect(outcomes).toEqual([]);
				await rerender(tree(false));
				expect(outcomes).toMatchObject([{ status: "applied" }]);
				await rerender(tree(true));
				await rerender(tree(false));
				expect(outcomes).toHaveLength(1);
			});
		}

		test(`two outcomes that arrive while ${hider} hides an IntentPanel are each reported once, in order, in Strict Mode`, async () => {
			const { client, state, outcomes, Standalone, page, answer } = await standalonePanel();
			const second = {
				...invitation,
				recipient: { type: "email", email: "b@example.test" },
			} as const;
			const late = deferred<WireMutationResult>();
			// The first answer belongs to the submission here, the other two to the retries below.
			state.executeAnswers.unshift(lost());
			state.executeAnswers.push(late.promise);
			expect(await runnerNow().submit(scope, second)).toMatchObject({ status: "unknown" });
			const shownOrHidden = hideable();
			const tree = (hidden: boolean) => (
				<StrictMode>
					{view(client, shownOrHidden(<Standalone resource={project} />, hidden), application)}
				</StrictMode>
			);
			await rerender(tree(false));
			// Strict Mode mounted another provider, which does not have the commands yet.
			for (const command of [invitation, second]) await runnerNow().submit(scope, command);
			const retries = [...page.querySelectorAll("[data-rolebook-intents] li button")].filter(
				(element) => element.textContent?.startsWith("Retry"),
			);
			expect(retries).toHaveLength(2);
			for (const retry of retries) await click(retry as HTMLElement);
			await rerender(tree(true));
			late.resolve({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "9" });
			await settle();
			answer.resolve(issued);
			await settle();
			expect(outcomes).toEqual([]);
			await rerender(tree(false));
			const reported = [{ code: "ALREADY_APPLIED" }, { code: "APPLIED" }];
			expect(outcomes).toMatchObject(reported);
			await rerender(tree(true));
			await rerender(tree(false));
			expect(outcomes).toHaveLength(2);
		});

		test(`an outcome that arrives while React reveals an IntentPanel ${hider} hid is reported after the earlier one`, async () => {
			const { client, state, outcomes, Standalone, page, answer } = await standalonePanel();
			const other = {
				...invitation,
				recipient: { type: "email", email: "b@example.test" },
			} as const;
			const late = deferred<WireMutationResult>();
			// The first answer belongs to the submission here, the other two to the retries below.
			state.executeAnswers.unshift(lost());
			state.executeAnswers.push(late.promise);
			expect(await runnerNow().submit(scope, other)).toMatchObject({ status: "unknown" });
			let revealing = false;
			/** Rendered after the panel: the answer arrives before the commit, while the render yields. */
			function Slow({ last }: { readonly last: boolean }): ReactNode {
				if (revealing) {
					late.resolve({ ok: true, code: "ALREADY_APPLIED", sharingRevision: "9" });
					const start = performance.now();
					while (performance.now() - start < 20);
					if (last) revealing = false;
				}
				return null;
			}
			const shownOrHidden = hideable();
			const tree = (hidden: boolean) =>
				view(
					client,
					<>
						{shownOrHidden(<Standalone resource={project} />, hidden)}
						<Slow last={false} />
						<Slow last={false} />
						<Slow last />
					</>,
					application,
				);
			await rerender(tree(false));
			const retries = [...page.querySelectorAll("[data-rolebook-intents] li button")].filter(
				(element) => element.textContent?.startsWith("Retry"),
			);
			expect(retries).toHaveLength(2);
			for (const retry of retries) await click(retry as HTMLElement);
			expect(state.sent).toHaveLength(5);
			await rerender(tree(true));
			answer.resolve(issued);
			await settle();
			expect(outcomes).toEqual([]);
			// Outside `act()`, which would render without yielding.
			const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
			environment.IS_REACT_ACT_ENVIRONMENT = false;
			revealing = true;
			try {
				startTransition(() => root?.render(tree(false)));
				for (let wait = 0; outcomes.length === 0; wait += 1) {
					if (wait > 1000) throw new Error("never revealed");
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
			} finally {
				environment.IS_REACT_ACT_ENVIRONMENT = true;
			}
			await settle();
			expect(outcomes).toMatchObject([
				{ status: "applied", code: "APPLIED" },
				{ status: "applied", code: "ALREADY_APPLIED" },
			]);
			await rerender(tree(true));
			await rerender(tree(false));
			expect(outcomes).toHaveLength(2);
		});

		test(`an outcome that arrives while ${hider} hides an IntentPanel is dropped when another view is revealed`, async () => {
			const { client, outcomes, Standalone, answer, press } = await standalonePanel();
			const shownOrHidden = hideable();
			const tree = (hidden: boolean, resource: typeof project2) =>
				view(client, shownOrHidden(<Standalone resource={resource} />, hidden), application);
			await rerender(tree(false, project));
			await press("Retry");
			await rerender(tree(true, project));
			answer.resolve(issued);
			await settle();
			await rerender(tree(false, project2));
			await rerender(tree(false, project));
			expect(outcomes).toEqual([]);
		});
	}

	test("an IntentPanel given a copy of its mutations still follows a new scope", async () => {
		const { client, outcomes, page, answer, press } = await standalonePanel();
		function Copied(): ReactNode {
			const mutations = { ...useSharingMutations(project) };
			return <IntentPanel mutations={mutations} onOutcome={(outcome) => outcomes.push(outcome)} />;
		}
		await rerender(view(client, <Copied />, application));
		await press("Retry");
		await press("Stop waiting");
		expect(page.querySelector("dialog")).not.toBeNull();
		const next = { ...application, scope: { ...scope, policy: "p2" } };
		await rerender(view(client, <Copied />, next));
		expect(page.querySelector("[data-rolebook-intents] li")).not.toBeNull();
		expect(page.querySelector("dialog")).toBeNull();
		answer.resolve(issued);
		await settle();
		expect(outcomes).toEqual([]);
	});

	for (const changed of ["resource", "scope", "client"] as const) {
		test(`an IntentPanel whose ${changed} changes in place drops its confirmation and the late outcome`, async () => {
			const { client, state, outcomes, Standalone, page, answer, press } = await standalonePanel();
			await rerender(view(client, <Standalone resource={project} />, application));
			await press("Retry");
			expect(state.sent).toHaveLength(3);
			await press("Stop waiting");
			expect(page.querySelector("dialog")).not.toBeNull();
			await rerender(
				view(
					changed === "client" ? { ...client } : client,
					<Standalone resource={changed === "resource" ? project2 : project} />,
					changed === "scope" ? { ...application, scope: { ...scope, policy: "p2" } } : application,
				),
			);
			// The new view has an unresolved intent too, so the panel is on screen.
			expect(page.querySelector("[data-rolebook-intents] li")).not.toBeNull();
			expect(page.querySelector("dialog")).toBeNull();
			answer.resolve(issued);
			await settle();
			expect(outcomes).toEqual([]);
			if (changed !== "resource") return;
			// The panel works in the new view.
			await press("Stop waiting");
			const dialog = page.querySelector("dialog") as HTMLElement;
			await click([...dialog.querySelectorAll("button")].at(-1) as HTMLElement);
			expect(outcomes).toMatchObject([{ status: "abandoned" }]);
		});
	}

	for (const changed of ["scope", "resource", "client"] as const) {
		test(`a reload kept from before the ${changed} changed in place reads nothing`, async () => {
			const [before, after] = [liveClient(), liveClient()];
			let latest: ReturnType<typeof useSharingAccess> | undefined;
			function Reader({
				resource,
			}: {
				readonly resource: Parameters<typeof useSharingAccess>[0];
			}): ReactNode {
				latest = useSharingAccess(resource);
				return null;
			}
			await render(view(before.client, <Reader resource={project} />));
			const kept = latest?.reload;
			await rerender(
				view(
					changed === "client" ? after.client : before.client,
					<Reader resource={changed === "resource" ? project2 : project} />,
					changed === "scope" ? { scope: { ...scope, policy: "p2" } } : {},
				),
			);
			const reads = () => before.state.reads + after.state.reads;
			expect(reads()).toBe(2);
			await act(async () => kept?.());
			await settle();
			expect(reads()).toBe(2);
			await act(async () => latest?.reload());
			await settle();
			expect(reads()).toBe(3);
		});
	}

	test("an intentStore of null is the default store", async () => {
		const { client, state } = liveClient();
		await render(view(client, null, { ...application, intentStore: null as never }));
		// The default store needs Web Locks, which this window does not have.
		expect(await runnerNow().submit(scope, invitation)).toMatchObject({
			status: "unavailable",
			code: "ATOMICITY_UNAVAILABLE",
		});
		expect(state.sent).toHaveLength(0);
	});

	test("a component mounted in the render that changes `now` reads the new clock", async () => {
		const { client } = liveClient();
		const read: number[] = [];
		function Clock(): ReactNode {
			const { now } = useSharingContext();
			read.push(now());
			return null;
		}
		await render(view(client, null, { now: () => 1_000 }));
		const runner = runnerNow();
		await rerender(view(client, <Clock />, { now: () => 2_000 }));
		expect(new Set(read)).toEqual(new Set([2_000]));
		expect(runnerNow()).toBe(runner);
	});
});

describe("modal dialog and callback containment", () => {
	test("the confirmation opens modally and Escape cancels exactly once", async () => {
		const { client, state } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		const opener = button(page, "Remove user:viewer");
		opener.focus();
		await click(opener);
		const dialog = page.querySelector("dialog") as HTMLDialogElement;
		expect(dialog.open).toBe(true);
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		await act(async () => {
			dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
		});
		await settle();
		expect(page.querySelector("dialog")).toBeNull();
		expect(document.activeElement).toBe(opener);
		expect(state.sent).toHaveLength(0);
	});

	test("throwing formatMessage and describeSubject fall back to defaults", async () => {
		const { client } = liveClient();
		const page = await render(
			view(client, <MembersList resource={project} roles={roles} />, {
				formatMessage: () => {
					throw new Error("broken translation");
				},
				describeSubject: () => {
					throw new Error("broken directory");
				},
			}),
		);
		expect(page.textContent).toContain("People with access");
		expect(page.textContent).toContain("user:viewer");
	});
});

describe("F1: a failed directory search drops the choice it hid", () => {
	for (const failure of ["rejects", "throws synchronously"] as const) {
		test(`a search that ${failure} leaves nothing to send`, async () => {
			const { client, state } = liveClient();
			let calls = 0;
			const directory = (() => {
				calls += 1;
				if (calls === 1) {
					return Promise.resolve([
						{ subject: { type: "user", id: "invitee" }, label: "Ivy Invitee" },
					]);
				}
				if (failure === "throws synchronously") throw new Error("directory down");
				return Promise.reject(new Error("directory down"));
			}) as NonNullable<SharingProviderProps["searchDirectory"]>;
			const page = await render(
				view(client, <InviteMember resource={project} roles={roles} />, {
					searchDirectory: directory,
					onInvitationIssued: () => undefined,
				}),
			);
			const invite = page.querySelector("section[data-rolebook-invite]") as HTMLElement;
			await click(button(invite, "Search"));
			await click(labelled(invite, "Ivy Invitee"));
			await click(button(invite, "Search"));
			expect(invite.querySelector("input[type=radio]")).toBeNull();
			await click(button(invite, "Send invitation"));
			expect(invite.querySelector("[role=alert][data-rolebook-alert]")?.textContent).toBe(
				"Choose a person or enter an email address.",
			);
			expect(state.sent).toHaveLength(0);
		});
	}
});

describe("F2: the audit log never commits another view's events", () => {
	const views = [
		{ name: "actor", scope: { ...scope, actor: "user:someone-else" }, resource: project },
		{ name: "tenant", scope: { ...scope, tenant: "tenant_b" }, resource: project },
		{ name: "policy", scope: { ...scope, policy: "p2" }, resource: project },
		{ name: "context", scope: { ...scope, context: "mfa" }, resource: project },
		{ name: "resource", scope, resource: project2 },
	];
	for (const next of views) {
		test(`switching ${next.name} shows no earlier event, even for one commit`, async () => {
			const { client } = liveClient();
			let auditCalls = 0;
			const audited: SharingKitClient = {
				...client,
				auditHistory: async ({ resource }) => {
					auditCalls += 1;
					if (auditCalls > 1) await new Promise(() => undefined); // the new view's read is held
					return {
						ok: true,
						code: "LISTED",
						page: {
							resource,
							exhausted: true,
							events: [
								{
									id: "event_old",
									tenantId: "tenant_a",
									resourceType: resource.type,
									resourceId: resource.id,
									actor: { type: "user", id: "previous-viewer-secret" },
									action: "member.granted",
									occurredAt: new Date("2025-01-01T00:00:00.000Z"),
								},
							],
						},
					};
				},
			};
			const commits: string[] = [];
			function Probe(): ReactNode {
				useLayoutEffect(() => {
					commits.push(document.querySelector("[data-rolebook-audit]")?.textContent ?? "");
				});
				return null;
			}
			const page = await render(
				view(
					audited,
					<>
						<AuditLog resource={project} />
						<Probe />
					</>,
				),
			);
			expect(page.textContent).toContain("previous-viewer-secret");
			commits.length = 0;
			await rerender(
				view(
					audited,
					<>
						<AuditLog resource={next.resource} />
						<Probe />
					</>,
					{ scope: next.scope },
				),
			);
			expect(commits.length).toBeGreaterThan(0);
			for (const text of commits) expect(text).not.toContain("previous-viewer-secret");
			expect(page.textContent).not.toContain("previous-viewer-secret");
		});
	}
});
