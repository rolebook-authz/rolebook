import "./setup-dom.js";
import { afterEach, describe, expect, test } from "bun:test";
import type { ClientAuditEvent } from "@rolebook/client";
import { createSharingClient } from "@rolebook/client";
import { createSharingHandler } from "@rolebook/server";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createFixture, owner } from "../../client/tests/fixture.js";
import type { SharingKitClient } from "../src/core/client.js";
import { createMemoryIntentStore, type IntentStore } from "../src/core/intent-store.js";
import {
	AuditLog,
	InviteMember,
	MembersList,
	OwnershipTransfer,
	SharingProvider,
	type SharingProviderProps,
	useAnnouncer,
} from "../src/index.js";
import { httpError, project, scope } from "./helpers.js";

// ROLEBOOK-106: live-region announcements, focus after removal, shared unresolved intents and
// role drafts that follow the offered options.

const actions = {
	members: "manage_members",
	invitations: "manage_invitations",
	ownership: "transfer_ownership",
} as const;
const roles = [
	{ value: "viewer", label: "Viewer" },
	{ value: "editor", label: "Editor" },
];

/** The real server and client over one fixture, as the owner. `execute` can be scripted. */
function liveClient(executeAnswers: Error[] = []) {
	const fixture = createFixture();
	const handler = createSharingHandler({
		sharing: fixture.sharing,
		basePath: "/api/sharing",
		getContext: () => fixture.context(owner),
	});
	const real = createSharingClient({
		baseUrl: "http://app.test/api/sharing",
		fetch: (input, init) => handler(new Request(input, init)),
	});
	const sent: unknown[] = [];
	const client: SharingKitClient = {
		describeAccess: (input) => real.describeAccess(input),
		permissions: (input) => real.permissions(input),
		auditHistory: (input) => real.auditHistory(input),
		execute: async (command) => {
			sent.push(command);
			const answer = executeAnswers.shift();
			if (answer !== undefined) throw answer;
			return real.execute(command);
		},
	};
	return { client, sent };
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
			intentStore={store ?? createMemoryIntentStore()}
			{...rest}
		>
			{children}
		</SharingProvider>
	);
}

function button(within: Element, name: string): HTMLButtonElement {
	const found = [...within.querySelectorAll("button")].find(
		(element) => element.textContent === name,
	);
	if (found === undefined) throw new Error(`no button "${name}" in: ${within.textContent}`);
	return found;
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

/** Focus a control and activate it, as a keyboard user does. */
async function press(element: HTMLElement): Promise<void> {
	element.focus();
	await click(element);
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
	});
	await settle();
}

function expectFocusKept(): void {
	expect(document.activeElement).not.toBeNull();
	expect(document.activeElement).not.toBe(document.body);
	expect(document.activeElement?.isConnected).toBe(true);
}

describe("repeated identical announcements", () => {
	function Announcer(): ReactNode {
		const { announce, regions } = useAnnouncer();
		return (
			<div data-probe="">
				<button type="button" onClick={() => announce("status", "Done.")}>
					status
				</button>
				<button type="button" onClick={() => announce("alert", "Failed.")}>
					alert
				</button>
				{regions}
			</div>
		);
	}

	for (const tone of ["status", "alert"] as const) {
		test(`a second identical ${tone} changes the live region again`, async () => {
			const { client } = liveClient();
			const page = await render(view(client, <Announcer />));
			const region = page.querySelector(
				tone === "status" ? "output[data-rolebook-status]" : "[data-rolebook-alert]",
			) as HTMLElement;
			const mutations: MutationRecord[] = [];
			const observer = new MutationObserver((records) => mutations.push(...records));
			observer.observe(region, { childList: true, subtree: true, characterData: true });

			await click(button(page, tone));
			const first = region.firstElementChild;
			expect(region.textContent).toBe(tone === "status" ? "Done." : "Failed.");
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			const afterFirst = mutations.length;
			expect(afterFirst).toBeGreaterThan(0);

			await click(button(page, tone));
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			observer.disconnect();
			expect(region.textContent).toBe(tone === "status" ? "Done." : "Failed.");
			// The text node was replaced: a removal and an insertion the screen reader reports.
			expect(region.firstElementChild).not.toBe(first);
			expect(first?.isConnected).toBe(false);
			const later = mutations.slice(afterFirst);
			expect(later.some((record) => record.addedNodes.length > 0)).toBe(true);
			expect(later.some((record) => record.removedNodes.length > 0)).toBe(true);
		});
	}

	test("saving twice in MembersList announces Done. twice", async () => {
		const { client } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		const region = page.querySelector("output[data-rolebook-status]") as HTMLElement;
		await setValue(labelled(page, "Role for user:viewer") as HTMLSelectElement, "editor");
		await click(button(page, "Save changes for user:viewer"));
		expect(region.textContent).toBe("Done.");
		const first = region.firstElementChild;
		await setValue(labelled(page, "Role for user:viewer") as HTMLSelectElement, "viewer");
		await click(button(page, "Save changes for user:viewer"));
		expect(region.textContent).toBe("Done.");
		expect(region.firstElementChild).not.toBe(first);
	});
});

describe("focus survives the removal of the control that had it", () => {
	test("removing a member moves focus to the next member's Remove, then to the previous", async () => {
		const { client } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		const removes = () =>
			[...page.querySelectorAll<HTMLButtonElement>("[data-rolebook-remove=member]")].map(
				(element) => element.textContent,
			);
		const before = removes();
		expect(before).toEqual(["Remove user:editor", "Remove user:viewer"]);

		await press(button(page, "Remove user:editor"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:editor"));
		expect(removes()).toEqual(["Remove user:viewer"]);
		expectFocusKept();
		expect(document.activeElement).toBe(button(page, "Remove user:viewer"));

		// The last row: nothing after it, nothing before it among members, so the heading.
		await press(button(page, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		expect(removes()).toEqual([]);
		expectFocusKept();
		expect(document.activeElement?.tagName).toBe("H2");
		expect(document.activeElement?.textContent).toBe("People with access");
	});

	test("removing the last member row moves focus to the row before it", async () => {
		const { client } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		await press(button(page, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		expectFocusKept();
		expect(document.activeElement).toBe(button(page, "Remove user:editor"));
	});

	test("revoking a pending invitation moves focus to the next one, then to the heading", async () => {
		const { client } = liveClient();
		const page = await render(
			view(
				client,
				<>
					<MembersList resource={project} roles={roles} />
					<InviteMember resource={project} roles={roles} />
				</>,
				{
					// The fixture server's clock: the default expiry must fall inside its lifetime.
					now: () => Date.parse("2025-01-01T00:00:00.000Z"),
					onInvitationIssued: () => undefined,
				},
			),
		);
		const invite = page.querySelector("section[data-rolebook-invite]") as HTMLElement;
		for (const email of ["a@example.test", "b@example.test"]) {
			await setValue(labelled(invite, "Email address") as HTMLInputElement, email);
			await click(button(invite, "Send invitation"));
		}
		const members = page.querySelector("section[data-rolebook-members]") as HTMLElement;
		const revokes = () =>
			[...members.querySelectorAll<HTMLButtonElement>("[data-rolebook-remove=invitation]")].map(
				(element) => element.textContent,
			);
		expect(revokes()).toHaveLength(2);
		const [first, second] = revokes() as [string, string];
		await press(button(members, first));
		expect(revokes()).toEqual([second]);
		expectFocusKept();
		expect(document.activeElement).toBe(button(members, second));
		await press(button(members, second));
		expect(revokes()).toEqual([]);
		expectFocusKept();
		expect(document.activeElement?.textContent).toBe("People with access");
	});

	test("a refused removal keeps its row and puts focus on the alert", async () => {
		const { client } = liveClient([httpError(400, "INVALID_REQUEST")]);
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		await press(button(page, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		expect(button(page, "Remove user:viewer").isConnected).toBe(true);
		expect(document.activeElement).toBe(page.querySelector("[data-rolebook-alert]"));
	});

	test("focus is not moved when the user is somewhere else", async () => {
		const { client } = liveClient();
		const outside = document.createElement("button");
		outside.textContent = "elsewhere";
		document.body.append(outside);
		try {
			const page = await render(view(client, <MembersList resource={project} roles={roles} />));
			await press(button(page, "Remove user:editor"));
			// The user moves on before the removal lands.
			await act(async () => {
				const dialog = page.querySelector("dialog") as HTMLElement;
				button(dialog, "Remove user:editor").click();
				outside.focus();
			});
			await settle();
			expect(page.textContent).not.toContain("Remove user:editor");
			expect(document.activeElement).toBe(outside);
		} finally {
			outside.remove();
		}
	});

	test("an ownership transfer that removes the form moves focus to its heading", async () => {
		const { client, sent } = liveClient();
		const page = await render(
			view(client, <OwnershipTransfer resource={project} formerOwnerRoles={roles} />),
		);
		const section = page.querySelector("section[data-rolebook-transfer]") as HTMLElement;
		await setValue(labelled(section, "New owner's user ID") as HTMLInputElement, "editor");
		await press(button(section, "Transfer ownership"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Transfer ownership"));
		expect(sent).toHaveLength(1);
		expect(section.querySelector("form")).toBeNull();
		expectFocusKept();
		expect(document.activeElement?.tagName).toBe("H2");
		expect(document.activeElement?.textContent).toBe("Transfer ownership");
	});

	function auditEvent(id: string, minute: number): ClientAuditEvent {
		return {
			id,
			tenantId: "tenant_a",
			resourceType: project.type,
			resourceId: project.id,
			actor: { type: "user", id: "owner" },
			action: "member.granted",
			occurredAt: new Date(Date.UTC(2025, 0, 1, 0, minute)),
		} as ClientAuditEvent;
	}

	function pagedAudit(
		pages: (() => Promise<{ events: ClientAuditEvent[]; more: boolean }>)[],
	): SharingKitClient {
		const { client } = liveClient();
		return {
			...client,
			auditHistory: async ({ resource }) => {
				const next = pages.shift();
				if (next === undefined) throw new Error("no more pages scripted");
				const { events, more } = await next();
				return {
					ok: true,
					code: "LISTED",
					page: {
						resource,
						exhausted: !more,
						...(more ? { nextCursor: `cursor_${events.length}` } : {}),
						events,
					},
				} as Awaited<ReturnType<SharingKitClient["auditHistory"]>>;
			},
		};
	}

	test("a self-removal names the departing member once", async () => {
		const actor = { type: "user", id: "viewer" };
		const client = pagedAudit([
			async () => ({
				events: [{ ...auditEvent("left", 1), action: "member.left", actor, subject: actor }],
				more: false,
			}),
		]);
		const page = await render(view(client, <AuditLog resource={project} />));
		const line = page.querySelector("[data-rolebook-audit] li")?.textContent;
		expect(line).toContain("user:viewer left");
		expect(line?.match(/user:viewer/g)).toHaveLength(1);
	});

	test('"Load older" that adds events focuses the first new one', async () => {
		const client = pagedAudit([
			async () => ({ events: [auditEvent("e1", 3), auditEvent("e2", 2)], more: true }),
			async () => ({ events: [auditEvent("e3", 1)], more: false }),
		]);
		const page = await render(view(client, <AuditLog resource={project} pageSize={2} />));
		await press(button(page, "Load older activity"));
		const items = page.querySelectorAll("li");
		expect(items).toHaveLength(3);
		expect(document.activeElement).toBe(items[2] ?? null);
		// The focused event stays focusable after later renders.
		await rerender(view(client, <AuditLog resource={project} pageSize={2} />));
		expect(items[2]?.getAttribute("tabindex")).toBe("-1");
	});

	test('"Load older" that ends the history with nothing new focuses the list', async () => {
		const client = pagedAudit([
			async () => ({ events: [auditEvent("e1", 3), auditEvent("e2", 2)], more: true }),
			async () => ({ events: [], more: false }),
		]);
		const page = await render(view(client, <AuditLog resource={project} pageSize={2} />));
		await press(button(page, "Load older activity"));
		expect(
			[...page.querySelectorAll("button")].map((element) => element.textContent),
		).not.toContain("Load older activity");
		expectFocusKept();
		expect(document.activeElement).toBe(page.querySelector("[data-rolebook-audit] ol"));
	});

	test('"Load older" that fails focuses the list, not the body', async () => {
		const client = pagedAudit([
			async () => ({ events: [auditEvent("e1", 3)], more: true }),
			async () => {
				throw httpError(503, "UNAVAILABLE");
			},
		]);
		const page = await render(view(client, <AuditLog resource={project} pageSize={1} />));
		await press(button(page, "Load older activity"));
		expect(page.textContent).toContain("Reload access");
		expectFocusKept();
		expect(document.activeElement).toBe(page.querySelector("[data-rolebook-audit] ol"));
	});
});

describe("unresolved intents are shared by every panel on the resource", () => {
	test("an unknown removal in MembersList shows in a sibling InviteMember at once", async () => {
		const { client } = liveClient([httpError(0, "TIMEOUT")]);
		const page = await render(
			view(
				client,
				<>
					<MembersList resource={project} roles={roles} />
					<InviteMember resource={project} roles={roles} />
				</>,
				{ onInvitationIssued: () => undefined },
			),
		);
		const members = page.querySelector("section[data-rolebook-members]") as HTMLElement;
		const invite = page.querySelector("section[data-rolebook-invite]") as HTMLElement;
		expect(invite.querySelector("[data-rolebook-intents]")).toBeNull();
		await click(button(members, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		expect(members.querySelector("[data-rolebook-intents]")).not.toBeNull();
		// No remount: the sibling reads the same shared listing.
		expect(invite.querySelector("[data-rolebook-intents]")?.textContent).toContain("Remove member");

		// Abandoning from the sibling updates the first panel too.
		await click(button(invite, "Stop waiting for Remove member"));
		await click(
			button(page.querySelector("dialog") as HTMLElement, "Stop waiting for Remove member"),
		);
		expect(members.textContent).toContain("stopped waiting, unresolved");
		expect(invite.textContent).toContain("stopped waiting, unresolved");
	});

	test("an intent store that cannot list is reported by every panel, then recovers", async () => {
		const { client } = liveClient();
		const memory = createMemoryIntentStore();
		let broken = true;
		const store: IntentStore = {
			durability: memory.durability,
			update: (id, change) => memory.update(id, change),
			read: (id) => memory.read(id),
			entries: async () => {
				if (broken) throw new Error("storage down");
				return memory.entries();
			},
		};
		const page = await render(
			view(
				client,
				<>
					<MembersList resource={project} roles={roles} />
					<InviteMember resource={project} roles={roles} />
				</>,
				{ store, onInvitationIssued: () => undefined },
			),
		);
		const alerts = () =>
			[...page.querySelectorAll("p[role=alert]")].map((element) => element.textContent);
		expect(alerts()).toHaveLength(2);
		expect(alerts()[0]).toBe(alerts()[1]);
		broken = false;
		await act(async () => window.dispatchEvent(new Event("storage")));
		await settle();
		expect(alerts()).toEqual([]);
	});

	test("panels on another resource do not see the intent", async () => {
		const { client } = liveClient([httpError(0, "TIMEOUT")]);
		const other = { type: "project", id: "project_2" };
		const page = await render(
			view(
				client,
				<>
					<MembersList resource={project} roles={roles} />
					<OwnershipTransfer resource={other} />
				</>,
			),
		);
		await click(button(page, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		const transfer = page.querySelector("section[data-rolebook-transfer]") as HTMLElement;
		expect(page.querySelector("section[data-rolebook-members] [data-rolebook-intents]")).not.toBe(
			null,
		);
		expect(transfer.querySelector("[data-rolebook-intents]")).toBeNull();
	});
});

describe("the directory search status region", () => {
	test("is mounted before any search and announces every count, even an identical one", async () => {
		const { client } = liveClient();
		let answer = [{ subject: { type: "user", id: "invitee" }, label: "Ivy Invitee" }];
		const page = await render(
			view(client, <InviteMember resource={project} roles={roles} />, {
				onInvitationIssued: () => undefined,
				searchDirectory: async () => answer,
			}),
		);
		const region = page.querySelector("output[data-rolebook-search-status]") as HTMLElement;
		expect(region).not.toBeNull();
		expect(region.getAttribute("aria-live")).toBe("polite");
		expect(region.textContent).toBe("");

		await click(button(page, "Search"));
		expect(page.querySelector("output[data-rolebook-search-status]")).toBe(region);
		expect(region.textContent).toBe("1 people found.");
		expect(region.className).toBe("rolebook-visually-hidden");
		const first = region.firstElementChild;

		await click(button(page, "Search"));
		expect(region.textContent).toBe("1 people found.");
		expect(region.firstElementChild).not.toBe(first);

		answer = [];
		await click(button(page, "Search"));
		expect(page.querySelector("output[data-rolebook-search-status]")).toBe(region);
		expect(region.textContent).toBe("No people found.");
		expect(region.className).toBe("");
		expect(page.querySelector("fieldset")).toBeNull();
	});
});

describe("role drafts follow the offered roles", () => {
	test("MembersList resets a drafted role that is no longer offered", async () => {
		const { client, sent } = liveClient();
		const list = (offered: typeof roles) =>
			view(client, <MembersList resource={project} roles={offered} />);
		const page = await render(list(roles));
		const select = () => labelled(page, "Role for user:viewer") as HTMLSelectElement;
		await setValue(select(), "editor");
		expect(button(page, "Save changes for user:viewer").getAttribute("aria-disabled")).toBeNull();

		await rerender(list([{ value: "viewer", label: "Viewer" }]));
		expect(select().value).toBe("viewer");
		const save = button(page, "Save changes for user:viewer");
		expect(save.getAttribute("aria-disabled")).toBe("true");
		await click(save);
		expect(sent).toHaveLength(0);

		// The dropped draft does not come back with the option.
		await rerender(list(roles));
		expect(select().value).toBe("viewer");
		expect(button(page, "Save changes for user:viewer").getAttribute("aria-disabled")).toBe("true");
	});

	test("OwnershipTransfer keeps no role when the chosen one is no longer offered", async () => {
		const { client, sent } = liveClient();
		const form = (offered: typeof roles | undefined) =>
			view(
				client,
				<OwnershipTransfer
					resource={project}
					{...(offered === undefined ? {} : { formerOwnerRoles: offered })}
				/>,
			);
		const page = await render(form(roles));
		const section = page.querySelector("section[data-rolebook-transfer]") as HTMLElement;
		await setValue(
			labelled(section, "Your role after the transfer") as HTMLSelectElement,
			"editor",
		);
		await rerender(form([{ value: "viewer", label: "Viewer" }]));
		expect((labelled(section, "Your role after the transfer") as HTMLSelectElement).value).toBe("");
		await rerender(form(roles));
		expect((labelled(section, "Your role after the transfer") as HTMLSelectElement).value).toBe("");

		// Without a select at all, a choice made earlier is never sent unseen.
		await setValue(
			labelled(section, "Your role after the transfer") as HTMLSelectElement,
			"editor",
		);
		await rerender(form(undefined));
		await setValue(labelled(section, "New owner's user ID") as HTMLInputElement, "editor");
		await click(button(section, "Transfer ownership"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Transfer ownership"));
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			kind: "transferOwnership",
			to: { type: "user", id: "editor" },
		});
		expect(sent[0]).not.toHaveProperty("formerOwnerRole");
	});
});

describe("MembersList: a new access end typed with a role change", () => {
	test("a half-typed end is refused, not dropped while the role is saved", async () => {
		const { client, sent } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		await setValue(labelled(page, "Role for user:viewer") as HTMLSelectElement, "editor");
		const expiry = labelled(page, "Access end for user:viewer") as HTMLInputElement;
		// The browser reports a half-typed date as an empty value with `validity.badInput`.
		Object.defineProperty(expiry, "validity", {
			configurable: true,
			value: { badInput: true, valid: false },
		});
		await click(button(page, "Save changes for user:viewer"));
		expect(sent).toHaveLength(0);
		const alert = page.querySelector("[data-rolebook-alert]") as HTMLElement;
		expect(alert.textContent).toBe(
			"Enter a valid access end for user:viewer, or leave it unchanged.",
		);
		expect(document.activeElement).toBe(alert);
		expect((labelled(page, "Role for user:viewer") as HTMLSelectElement).value).toBe("editor");

		// Once the end is complete, both changes are sent together.
		Object.defineProperty(expiry, "validity", {
			configurable: true,
			value: { badInput: false, valid: true },
		});
		await setValue(expiry, "2030-06-01T12:00");
		await click(button(page, "Save changes for user:viewer"));
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			kind: "changeRole",
			subject: { type: "user", id: "viewer" },
			role: "editor",
		});
		expect((sent[0] as { expiresAt?: unknown }).expiresAt).toBeDefined();
	});

	test("a role change alone still saves, keeping the stored end", async () => {
		const { client, sent } = liveClient();
		const page = await render(view(client, <MembersList resource={project} roles={roles} />));
		await setValue(labelled(page, "Role for user:editor") as HTMLSelectElement, "viewer");
		await click(button(page, "Save changes for user:editor"));
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ kind: "changeRole", role: "viewer" });
		expect(sent[0]).not.toHaveProperty("expiresAt");
	});
});

describe("ROLEBOOK-106 review follow-ups", () => {
	test("OwnershipTransfer closes an open confirmation when its chosen former-owner role is withdrawn", async () => {
		const { client, sent } = liveClient();
		const form = (formerOwnerRoles: typeof roles) =>
			view(
				client,
				<OwnershipTransfer
					resource={project}
					formerOwnerRoles={formerOwnerRoles}
					subjectType="user"
				/>,
			);
		const page = await render(form(roles));
		const section = page.querySelector("section[data-rolebook-transfer]") as HTMLElement;
		await setValue(labelled(section, "New owner's user ID") as HTMLInputElement, "editor");
		await setValue(
			labelled(section, "Your role after the transfer") as HTMLSelectElement,
			"editor",
		);
		await click(button(section, "Transfer ownership"));
		expect(page.querySelector("dialog")).not.toBeNull();
		// Withdraw "editor" while the confirmation dialog is open: dialog closes and nothing sends.
		await rerender(form([{ value: "viewer", label: "Viewer" }]));
		expect(page.querySelector("dialog")).toBeNull();
		expect(sent).toHaveLength(0);
	});

	test("MembersList focuses its heading when the re-read after removal returns denied or unavailable", async () => {
		for (const status of [403, 503] as const) {
			const { client } = liveClient();
			let reads = 0;
			const scripted: SharingKitClient = {
				...client,
				describeAccess: async (input) => {
					reads += 1;
					if (reads > 1) throw httpError(status, status === 403 ? "FORBIDDEN" : "UNAVAILABLE");
					return client.describeAccess(input);
				},
			};
			const page = await render(view(scripted, <MembersList resource={project} roles={roles} />));
			const removeBtn = button(page, "Remove user:viewer");
			removeBtn.focus();
			await click(removeBtn);
			await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
			const heading = page.querySelector("section[data-rolebook-members] h2") as HTMLElement;
			expect(document.activeElement).toBe(heading);
			await act(async () => root?.unmount());
			container?.remove();
			root = undefined;
		}
	});

	test("AuditLog does not steal focus if the user moved elsewhere while older activity loads", async () => {
		const { client } = liveClient();
		let releaseSecondPage!: () => void;
		let pageCalls = 0;
		const makeEvent = (id: string): ClientAuditEvent => ({
			id,
			tenantId: "tenant_a",
			resourceType: project.type,
			resourceId: project.id,
			action: "member.granted",
			actor: { type: "user", id: "owner" },
			subject: { type: "user", id: "viewer" },
			occurredAt: new Date("2025-01-01T00:00:00.000Z"),
		});
		const scripted: SharingKitClient = {
			...client,
			auditHistory: async ({ resource }) => {
				pageCalls += 1;
				if (pageCalls === 1) {
					return {
						ok: true,
						code: "LISTED",
						page: {
							tenantId: "tenant_a",
							resource,
							exhausted: false,
							nextCursor: "c1",
							events: [makeEvent("e1")],
						},
					};
				}
				await new Promise<void>((resolve) => {
					releaseSecondPage = resolve;
				});
				return {
					ok: true,
					code: "LISTED",
					page: {
						tenantId: "tenant_a",
						resource,
						exhausted: true,
						events: [makeEvent("e2")],
					},
				};
			},
		};
		const page = await render(
			view(
				scripted,
				<>
					<button type="button" data-outside="">
						Outside control
					</button>
					<AuditLog resource={project} pageSize={1} />
				</>,
			),
		);
		const outside = page.querySelector("[data-outside]") as HTMLButtonElement;
		const loadMore = button(page, "Load older activity");
		loadMore.focus();
		await act(async () => {
			loadMore.click();
		});
		// User moves focus elsewhere while page 2 is still in flight.
		outside.focus();
		expect(document.activeElement).toBe(outside);
		releaseSecondPage();
		await settle();
		expect(page.textContent).toContain("user:viewer");
		expect(document.activeElement).toBe(outside);
	});

	test("IntentPanel renders a non-landmark group so sibling panels stay landmark-unique", async () => {
		const { client } = liveClient([httpError(503, "UNAVAILABLE")]);
		const page = await render(
			view(
				client,
				<>
					<MembersList resource={project} roles={roles} />
					<InviteMember resource={project} roles={roles} />
				</>,
			),
		);
		await click(button(page, "Remove user:viewer"));
		await click(button(page.querySelector("dialog") as HTMLElement, "Remove user:viewer"));
		const panels = [...page.querySelectorAll("[data-rolebook-intents]")];
		expect(panels).toHaveLength(2);
		for (const panel of panels) {
			expect(panel.tagName).toBe("DIV");
			expect(panel.getAttribute("role")).toBeNull();
		}
	});
});
