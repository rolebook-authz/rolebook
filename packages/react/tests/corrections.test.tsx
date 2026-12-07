import "./setup-dom.js";
import { afterEach, describe, expect, test } from "bun:test";
import { createSharingClient, type WireMutationResult } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import { act, type ReactNode, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createFixture, editor, owner } from "../../client/tests/fixture.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore, type IntentStore } from "../src/core/intent-store.js";
import { scopeKey } from "../src/core/scope.js";
import {
	AuditLog,
	InviteMember,
	MembersList,
	OwnershipTransfer,
	type SharingContextValue,
	SharingProvider,
	type SharingProviderProps,
	useSharingContext,
} from "../src/index.js";
import { deferred, project, scope } from "./helpers.js";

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
